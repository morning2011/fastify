# Fastify 插件作用域与扩展可见性指南

> 面向插件作者：何时用 `register` 建立封装作用域，何时用 `fastify-plugin`
> （`Symbol.for('skip-override')`）让扩展对父层/同层可见。
>
> 结论基于本仓库实际实现（`fastify` `6.0.0-alpha.6`，含内置 `avvio@9.3.1`）
> 逐行核对，并用 `scope-analysis/verify.js` 对全部关键语义做了运行时实测
> （结果见文末附录）。文中引用均为仓库内 `文件:行号`。

---

## 0. 一句话结论

**“路由先注册、扩展后定义”能否成立，不取决于代码书写顺序，而取决于后定义的
扩展是否在 `preReady` 固化之前，落到了该路由 `Context` 实际捕获的同一组
可变对象上。**

- 路由插入路由器是**同步**的（`lib/route.js:368`），但每条路由的钩子数组、
  `Request`/`Reply` 构造器、错误处理器、校验/序列化编译器都是在 avvio
  `preReady` 事件里**延迟固化**的（`lib/route.js:383-452`）。因此在
  `ready()`/`listen()`/`inject()` 触发启动之前的注册阶段，同一作用域内
  “先 `get` 后 `decorate/addHook/addSchema`”**一律有效**。
- 普通 `register` 会用 `Object.create(old)` 造出**独立子作用域**，并复制/
  新建自己的 `kHooks`、`kRequest`、`kReply`、`kSchemaController` 等槽位
  （`lib/plugin-override.js:38-61`）。在路由之后再 `register` 一个**普通
  封装插件**去定义扩展，扩展只存在于新子作用域，**不可能反向影响已注册
  路由**——封装方向只有“父 → 子”，没有“子 → 父”。
- `fastify-plugin` 给插件打上 `skip-override` 标记后，封装覆盖函数直接
  返回**同一个实例**（`lib/plugin-override.js:32-36`，标记由
  `node_modules/fastify-plugin/index.js:6` 写入）。所以在同一作用域内用
  `fp()` 插件“后补”的装饰、钩子、schema，与路由同属一个捕获域，**可以被
  先注册的路由看到**（实测场景 B）。
- 必须把两个层面分开：
  1. **注册完成时（`preReady`/`ready` 边界）的可见性**——决定路由
     `Context` 捕获了什么；这是“能不能赶上固化”的时序问题。
  2. **请求运行时的继承**——每个请求用 `Context` 里固化的构造器/钩子/
     编译器实例化 `Request`/`Reply`；实例装饰器走作用域实例的原型链
     （动态），`Request`/`Reply` 装饰器走构造器原型链 + `props` 快照
     （函数动态、值在子作用域构建时快照），钩子与 schema 走 `Context`
     内已固化的数组和编译函数。**只画实例父子树不足以解释这一层。**

### 写法判定速查表

| # | 写法（路由在前，扩展在后） | 支持？ | 关键原因 |
|---|---|---|---|
| 1 | 同一实例同步补 `decorate` / `decorateRequest/Reply` / 生命周期 `addHook` / `addSchema` | ✅ | 变更命中路由捕获的同一对象；固化在 `preReady` 才发生（`lib/route.js:397-451`） |
| 2 | 路由所在作用域内，随后 `register(fp(ext))`（skip-override，复用同一实例） | ✅ | override 对 skip 插件返回旧实例（`lib/plugin-override.js:32-36`） |
| 3 | 用 `app.after(cb)` 在回调里定义扩展 | ✅ | `after` 是 avvio 队列项，整树加载完才发 `preReady`；回调在其之前执行 |
| 4 | 根/父路由先注册，随后 `register(普通封装插件)` 并在其中定义扩展 | ❌ | 新子作用域拥有独立槽位，路由 `Context` 不引用它（`lib/plugin-override.js:43-50`） |
| 5 | 先注册路由，之后 `addHook('onRoute', ...)` 想追溯影响该路由 | ❌ | `onRoute` 在 `route()` 内**同步**触发（`lib/route.js:302-306`），不是 `preReady` 捕获 |
| 6 | `onReady` 钩子里或 `await app.ready()` 之后再定义管道扩展 | ❌/不保证 | `ready` 后 `kState.started=true`，装饰 API 抛 `FST_ERR_DEC_AFTER_START`（`lib/decorate.js:145-149`）；且 `preReady` 已固化 |
| 7 | `await app.register(p)` 之后再跨这个 await 边界补定义 | ⚠️ 避免 | await 经 avvio thenify 立即加载该子树并“定稿封装”（`docs/Reference/Plugins.md:140-142`），不要把声明顺序当加载顺序依赖 |
| 8 | 用 `register(p, parent => parent.xxx)` 选项函数读取前序 `fp` 插件注入的共享装饰 | ✅（用于插件间传值） | 选项函数在插件加载时以 override 后的实例调用（`node_modules/avvio/lib/plugin.js:92`），按注册顺序可见前序注入 |

---

## 1. 加载次序的实际实现：三个时间点

### 1.1 同步声明阶段：`register` 只是入队，路由却已入路由器

`fastify()` 构造时以 `autostart: false` 安装 avvio（`fastify.js:394-400`），
并把 avvio 的 `use` 暴露为 `register`（`node_modules/avvio/index.js:213-230`）。
调用 `app.register(p)` 时，avvio 只做一件事：把一个 `Plugin` 推入**当前
加载上下文**的 fastq 队列（`node_modules/avvio/index.js:153-156, 177-211`，
`node_modules/avvio/lib/plugin.js:211-216`）。此时插件函数体**尚未执行**，
插件里的 `decorate` 也尚未发生。官方文档明确说明：插件在 `.listen()`、
`.inject()` 或 `.ready()` 调用之后才开始加载，因此装饰变量在这之前不可
访问（`docs/Guides/Plugins-Guide.md:393-398`）。

路由不同。`app.get(...)` 等快捷方法直接进入 `router.prepareRoute` →
`route()`（`fastify.js:206-241`，`lib/route.js:146-174`），在 `addNewRoute`
中**同步**完成：

1. 计算前缀、日志级别、`onRoute` 钩子（`lib/route.js:253, 289, 302-306`）；
2. 创建 `Context`，其中 `this.Request = server[kRequest]`、
   `this.Reply = server[kReply]`、`this.contentTypeParser =
   server[kContentTypeParser]`、`this.server = server`
   （`lib/context.js:45-47, 82`），处理器被绑定到声明实例
   `handler: opts.handler.bind(this)`（`lib/route.js:345`）；
3. `router.on(method, url, constraints, routeHandler, context)` 立即把路由
   插入 find-my-way（`lib/route.js:368`）；
4. 同时登记一个 `this.after(...)` 回调，真正的收尾工作放在
   `avvio.once('preReady', ...)` 里（`lib/route.js:383-455`）。

也就是说，路由对“作用域对象”的引用在声明瞬间就建立了，但对这些对象的
**最终读取和编译被推迟到启动收尾**。这正是“先路由后扩展”在机制上可行的
根本原因。

### 1.2 启动阶段：avvio 深度优先加载，`override` 决定作用域形态

用户调用 `app.ready()`（或 `inject`/`listen` 间接触发）后，Fastify 自己的
`ready` 包装器在下一个 tick 调用 avvio 的 ready 引导（`fastify.js:546-582`）。
avvio 按队列 FIFO 加载插件；每个插件加载前调用
`server = instance.override(server, plugin.func, plugin.options)`
（`node_modules/avvio/index.js:435-445`），而 Fastify 在构造 avvio 之后把
`avvio.override` 替换为 `lib/plugin-override.js` 的封装函数
（`fastify.js:402`）。

`override(old, fn, opts)`（`lib/plugin-override.js:28-74`）的两条分支：

- **skip-override（共享扩展）**：`pluginUtils.registerPlugin` 返回
  `shouldSkipOverride(fn)`，即 `fn[Symbol.for('skip-override')]` 为真
  （`lib/plugin-utils.js:61-63, 147-154`）。此时把插件名压入
  `old[kPluginNameChain]` 并**直接返回 `old`**（`lib/plugin-override.js:32-36`）。
  插件函数收到的就是当前作用域实例本身，所有变更落在同一组槽位上。
- **普通封装（隔离扩展）**：`const instance = Object.create(old)`
  （`lib/plugin-override.js:38`），随后为子作用域重建一整套槽位：

  ```js
  instance[kReply] = Reply.buildReply(instance[kReply])        // :43
  instance[kRequest] = Request.buildRequest(instance[kRequest])// :44
  instance[kContentTypeParser] =
    ContentTypeParser.helpers.buildContentTypeParser(...)     // :46
  instance[kHooks] = buildHooks(instance[kHooks])              // :47
  instance[kRoutePrefix] = buildRoutePrefix(...)              // :48
  instance[kSchemaController] =
    SchemaController.buildSchemaController(old[kSchemaController]) // :50
  instance[pluginUtils.kRegisteredPlugins] = Object.create(...) // :56
  instance[kPluginNameChain] = [fnName]                        // :60
  instance[kErrorHandlerAlreadySet] = false                     // :61
  ```

  子实例通过原型链读到父实例的自有属性，但它自己的钩子数组、请求/回复构造器、
  schema 桶都是**独立副本/子类**；子实例还被推入 `old[kChildren]`
  （`lib/plugin-override.js:39`），供父级钩子/schema 向下传播和应用级
  钩子遍历使用（`lib/hooks.js:126-147`）。

每个插件自身的队列会等其所有嵌套注册项排空后才标记 loaded
（`node_modules/avvio/lib/plugin.js:253-286`），所以整棵插件树按
“声明顺序、深度优先”加载完毕后，avvio 根加载回调才 `emit('preReady')`
（`node_modules/avvio/index.js:100-118`）。

### 1.3 `preReady`：路由 `Context` 的固化点

路由登记的 `preReady` 监听器（`lib/route.js:397-452`）按如下顺序固化
每条路由：

```js
for (const hook of lifecycleHooks) {
  const toSet = this[kHooks][hook]
    .concat(opts[hook] || [])
    .map(h => h.bind(this))          // 作用域钩子 + 路由级钩子，绑定声明实例
  context[hook] = toSet.length ? toSet : null
}

// 未做过 Request/Reply 装饰的作用域，沿 parent 链归并到祖先构造器
while (!context.Request[kHasBeenDecorated] && context.Request.parent) {
  context.Request = context.Request.parent
}
while (!context.Reply[kHasBeenDecorated] && context.Reply.parent) {
  context.Reply = context.Reply.parent
}

fourOhFour.setContext(this, context)

if (opts.schema) {
  context.schema = normalizeSchema(context.schema, this.initialConfig)
  schemaController.setupValidator(this[kOptions])   // 用本作用域桶构建 Ajv
  compileSchemasForValidation(context, ...)         // 编译结果写入 context 符号
  schemaController.setupSerializer(this[kOptions])
  compileSchemasForSerialization(context, ...)
}
```

要点：

- 钩子数组在这一刻从**当前作用域的 `kHooks`** 读取并 `concat` 成新数组，
  之后运行时只认 `context[hook]`（请求链路见 `lib/route.js:598-620`、
  `lib/handle-request.js:91-146`）。
- schema 编译使用 `this[kSchemaController]`——路由声明作用域自己的控制器；
  编译出的校验/序列化函数直接挂到 `context` 的符号字段
  （`lib/validation.js:273-352`），请求期 `validate()` 只调用这些函数
  （`lib/validation.js:398-462`）。
- 紧随其后，`fastify.js:409-415` 的 `preReady` 监听会在
  `routerOptions.compile === true` 时让 find-my-way 预编译路由树。

### 1.4 `started` 边界：固化之后关闭注册期 API

avvio 的 `_readyQ` 排空时发出 `'start'`，Fastify 据此置
`fastify[kState].started = true`（`fastify.js:403`，
`node_modules/avvio/index.js:74-80`）。所有注册期变更 API 都有闸门：

- `decorate`/`decorateRequest`/`decorateReply` → `assertNotStarted`
  抛 `FST_ERR_DEC_AFTER_START`（`lib/decorate.js:145-149`）；
- `route`/`addHook`/`addSchema`/`setErrorHandler` 等 →
  `throwIfAlreadyStarted('Cannot ...!')`（`fastify.js:500-502`、
  `fastify.js:610, 668, 763, 810`）。

实测（附录场景 H）：`onReady` 钩子执行时 `kState.started` 仍为 `false`
（此时调 `decorate` 不抛错），但 `await app.ready()` 返回后为 `true`，
此后 `decorate` 立即抛 `FST_ERR_DEC_AFTER_START`。注意 `onReady` 发生在
`preReady` **之后**，路由 Context 已固化，所以即便在 `onReady` 里绕过
闸门加上实例装饰，也不属于路由管道的捕获内容——不应作为扩展手段。

---

## 2. 问题一：装饰、钩子、schema 如何决定“先路由后扩展”

### 2.1 三类扩展被路由捕获的方式不同

| 扩展类型 | 路由在何处取得它 | 取得时机 | 持有形式 | 路由之后（preReady 前）在**同一作用域**补定义是否生效 |
|---|---|---|---|---|
| 实例装饰 `app.decorate` | 不进 `Context`；处理器 `handler.bind(声明实例)`（`lib/route.js:345`），钩子也 `bind(this)`（`lib/route.js:401`）；运行时经 `this`/`request.server`（`lib/request.js:166-170`）查找 | 每次请求动态查找 | 作用域实例上的自有属性 + `Object.create` 原型链 | ✅ 生效（只要在 started 前）；属性查找是动态的 |
| 请求装饰 `decorateRequest` | `Context.Request = server[kRequest]`（`lib/context.js:46`），preReady 可能沿 `.parent` 归并（`lib/route.js:406-408`）；请求期 `new context.Request(...)`（`lib/route.js:534`） | 构造器引用在声明时取得；归并在 preReady；实例化在请求期 | 函数→构造器原型方法；值→`ctor.props` 并在构造时拷成实例自有属性（`lib/decorate.js:63-67`、`lib/request.js:74-97`） | ✅ 同一构造器上的增补生效（标记位使归并停止，`props` 数组为同一引用） |
| 回复装饰 `decorateReply` | 同上，`Context.Reply`（`lib/context.js:45`、`lib/route.js:409-411`、`lib/reply.js:1024-1052`） | 同上 | 同上（`lib/reply.js:1024-1052`） | ✅ 同上 |
| 生命周期钩子 `addHook('onRequest', ...)` 等 | preReady 读 `this[kHooks][hook]` 与路由 `opts[hook]` 拼接、绑定 | **preReady 一次性快照成新数组** | `context[hook]` 函数数组（`lib/route.js:398-403`） | ✅ 同一 `kHooks` 数组在 preReady 前的 push 都会被读到（`addHook` 本身还经 `after` 队列延迟执行，见 2.2） |
| `onRoute` 钩子 | `route()` 内同步遍历 `this[kHooks].onRoute` 并 `hook.call(this, opts)`（`lib/route.js:302-306`） | **路由声明的当下** | 对当时的 `opts` 做同步改写 | ❌ 之后注册的 `onRoute` 看不到已声明路由（实测场景 G：只记录到后续 `GET /g2` 及自动生成的 `HEAD /g2`） |
| `onRegister` 钩子 | 新作用域 override 末尾遍历 `instance[kHooks].onRegister` 执行（`lib/plugin-override.js:71`） | 子作用域创建（插件加载）当下 | 即时回调 | ❌ 对已创建的作用域不会补跑 |
| 共享 schema `addSchema` | 路由 schema 在 preReady 经 `this[kSchemaController]` 编译，`$ref` 由该作用域桶解析 | **preReady 编译时**读取桶内容 | 编译产物固化进 `context` 符号字段（`lib/validation.js`） | ✅ 同控制器桶在编译前加入的 `$id` 均可解析（实测场景 A/B）；编译后再加不影响已编译路由 |
| 内容类型解析器 `addContentTypeParser` | `Context.contentTypeParser = server[kContentTypeParser]`（`lib/context.js:47`），override 时每作用域复制一份（`lib/plugin-override.js:46`、`lib/content-type-parser.js:368-375`） | 引用在声明时取得，对象为作用域专属 | 同一解析器对象的 Map/List 可变状态 | ✅ 同一作用域在启动前增补解析器会被该 Context 使用 |
| 错误处理器 `setErrorHandler` | Context 初值取 `server[kErrorHandler]`（`lib/context.js:57`），preReady 的 after 回调再按 `this[kErrorHandler]` 重取并包裹路由级处理器（`lib/route.js:385-387`、`lib/error-handler.js`） | after 回调执行时（加载期） | `context.errorHandler` 引用 | ✅ 插件体内同步设置的作用域错误处理器会被捕获；子作用域 `kErrorHandlerAlreadySet` 复位使每个封装可独立包裹父级处理器（`lib/plugin-override.js:61`、`fastify.js:809-823`） |

### 2.2 `addHook` 的延迟执行与父子传播

`fastify.addHook` 对不同钩子有三条路径（`fastify.js:609-664`）：

- `onRoute`、`onReady`、`onListen`、`preClose` 直接写入当前实例的
  `kHooks`（`fastify.js:646-647`）；`onClose` 则转调 avvio 的
  `this.onClose(...)` 进入关闭队列（`fastify.js:644-645`）；
- 其余请求生命周期钩子（`onRequest` … `onError` 等）包进
  `this.after((err, done) => { _addHook(...) })`（`fastify.js:649-657`），
  而 `_addHook` 除了写入当前实例，还**递归向所有已存在的子作用域传播**：

  ```js
  function _addHook (name, fn) {
    this[kHooks].add(name, fn)
    this[kChildren].forEach(child => _addHook.call(child, name, fn))
  }
  ```

  （`fastify.js:660-663`）

再加上子作用域创建时 `buildHooks` 会**切片复制**父级当时的钩子数组
（`lib/hooks.js:74-92`），父级钩子到子路由有两条互补通道：

1. 父级 `addHook` 的 after 回调执行时，已加载的子作用域通过递归传播直接拿到；
2. 之后才创建的子作用域在 override 中通过数组切片继承。

实测场景 D 两种代码顺序都成立：先 `register(child)` 后 `addHook`，以及先
`addHook` 后 `register(child)`，子路由与根路由的 `onRequest` 均执行。这也是
为什么**根级全局钩子不需要关心与 `register` 的书写先后**——但这一保证只适用于
“父 → 子”方向，且钩子最终仍在各路由 `preReady` 快照时进入 `Context`。

### 2.3 可行写法的代码范式

**范式一：同一作用域内“路由先行、扩展紧随”（最简单，实测 A 通过）**

```js
const fastify = require('fastify')()

fastify.get('/users/:id', (req, reply) => {
  reply.send({ id: req.params.id, trace: req.traceId })
})

// 以下调用都发生在 ready/listen/inject 之前的同步注册阶段：
fastify.decorate('version', '1.0.0')

fastify.decorateRequest('traceId', {
  getter () {
    return this.headers['x-trace-id'] ?? 'none'
  }
})

fastify.addHook('onRequest', async (req) => {
  req.startedAt = Date.now()
})

fastify.addSchema({
  $id: 'https://example.com/schemas/user.json',
  type: 'object',
  properties: { id: { type: 'integer' } },
  required: ['id']
})

fastify.post('/users', {
  schema: { body: { $ref: 'https://example.com/schemas/user.json' } }
}, async (req) => ({ ok: true, id: req.body.id }))
```

实测中 `/a` 路由读到了后加的实例装饰、请求方法装饰、值装饰与 `onRequest`
标记；后加 schema 的 `$ref` 校验对非法载荷返回 `400`、合法载荷 `200`；
`await fastify.ready()` 后再 `decorate` 抛 `FST_ERR_DEC_AFTER_START`。

**范式二：把“后补扩展”做成 `fp` 插件，注册在路由所在作用域（实测 B 通过）**

```js
const fp = require('fastify-plugin')

fastify.register(async function appScope (app) {
  // 路由先声明
  app.get('/thing', (req, reply) => {
    reply.send({ hasDb: app.db != null, trace: req.fpTrace })
  })

  app.post('/thing-create', {
    schema: { body: { $ref: 'https://example.com/fp-shared.json' } }
  }, async () => ({ ok: true }))

  // 扩展以 skip-override 插件后注册：它复用 app 这个同一作用域实例
  app.register(fp(async function sharedExtension (scope) {
    const db = await createDbConnection()   // 异步初始化也合法：avvio 会等
    scope.decorate('db', db)
    scope.decorateRequest('fpTrace', 'fp-value')
    scope.addHook('onRequest', (req, reply, done) => {
      req.fpHook = true
      done()
    })
    scope.addSchema({
      $id: 'https://example.com/fp-shared.json',
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok']
    })
  }))
})
```

实测场景 B：`/b` 返回 `fpMarker/fpReqVal/fpReqMethod/fpHook` 全部命中；
`/bref` 的 `$ref` 校验对 `{ ok: 'yes' }` 返回 `400`、对 `{ ok: true }`
返回 `200`。注意 `fp` 插件本身仍出现在插件名链与加载树中，但 override 不
造新实例，所以它的扩展与 `appScope` 的路由共享同一个 `kHooks`/
`kRequest`/`kSchemaController`。

**范式三：用 `after` 把定义排到当前插件加载之后**

```js
fastify.register(function scope (app, opts, done) {
  app.get('/late', handler)
  app.after((err, done) => {
    if (err) return done(err)
    app.decorate('laterUtil', () => 42)   // 仍在 preReady 之前
    app.decorateRequest('laterVal', 'v')
    done()
  })
  done()
})
```

`after` 注册的是 avvio 的 `isAfter` 队列项（`node_modules/avvio/index.js:289-301`），
跳过 override（`node_modules/avvio/index.js:437-445`），在当前作用域队列中
按序执行；整树排空后才发 `preReady`。

**反例：后注册的普通封装插件救不了前面的路由（实测 C/F 通过）**

```js
const fastify = require('fastify')()

fastify.get('/root', (req) => ({
  isoMarker: this.isoMarker ?? null,     // 永远 null
  isoHook: req.isoHook === true           // 永远 false
}))

fastify.register(function isolated (app) {
  app.decorate('isoMarker', 'iso-only')   // 只挂在子实例上
  app.decorateRequest('isoReqVal', 'x')  // 只进子 Request 构造器
  app.addHook('onRequest', (req, reply, done) => {
    req.isoHook = true
    done()
  })
  app.get('/iso', handler)                // 子作用域自己的路由一切正常
})
```

实测场景 C：`/root` 三个私有扩展读数均为空/假，`app.hasDecorator('isoMarker')`
为 `false`；`/iso` 正常读到本作用域装饰、请求装饰与钩子；子作用域 schema
校验独立工作（非法 `400`、合法 `200`）。场景 F 进一步证明：根路由 `$ref`
一个只在封装子插件里 `addSchema` 的 `$id`，会在 `preReady` 编译期直接失败：

```
FST_ERR_SCH_VALIDATION_BUILD: Failed building the validation schema for
POST: /f, due to error can't resolve reference
https://example.com/child-only.json from id #
```

### 2.4 两个容易误判的时序边界

1. **`onRoute` / `onRegister` 是注册期即时钩子，不享受 `preReady` 延迟。**
   需要改写路由选项（如统一注入 schema/钩子）的 `onRoute` 插件必须先于目标
   路由注册；这也是 `@fastify/autoload` 等加载器要先注册钩子再加载路由文件
   的原因（近期提交 `a319fa2` 在 Getting Started 中提及 autoload）。
2. **`await app.register(p)` 会提前定稿该子树。** `fastify` 实例上的 `then`
   由 avvio 定义（`node_modules/avvio/index.js:281-284`），await 它会走
   `_loadRegistered()` → 该插件 `loadedSoFar()`（`node_modules/avvio/lib/thenify.js:28-56`），
   立即加载并排空对应队列。官方文档据此警告：await 注册会“finalizing the
   encapsulation process”，此后对该插件作用域的变更不会按声明顺序回流父层
   （`docs/Reference/Plugins.md:140-142`）。批量应用应保持**同步连续注册**，
   最后统一 `await app.ready()` 或 `app.listen()`；需要等待单个插件就绪时，
   在插件内部处理异步，或用 `app.after()`/`app.ready()` 做屏障。

---

## 3. 问题二：共享扩展与隔离扩展对编译结果和请求对象的影响

### 3.1 实例装饰器：原型链实时继承，但“own 属性”判定决定重复注册

普通封装的子实例是 `Object.create(old)`（`lib/plugin-override.js:38`）。
`app.decorate(name, value)` 直接在**当前实例**上写自有属性
（`lib/decorate.js:19-34`），并拒绝 `Object.hasOwn(instance, name)` 的
重复定义（`lib/decorate.js:20-22`）；而存在性检查 `name in instance`
会沿原型链看到祖先装饰（`lib/decorate.js:82-88`）。

对路由而言，处理器在声明时 `bind(声明实例)`（`lib/route.js:345`），
`request.server`/`reply.server` 的 getter 返回 `context.server`
（`lib/request.js:166-170`、`lib/reply.js:166-169`）。因此请求运行时
`this.db`、`request.server.db` 的查找路径是：

```
路由声明作用域实例 S（handler 的 this / context.server）
  └─ [[Prototype]] → 父作用域实例 P（Object.create(P)）
       └─ … → 根 fastify 实例
```

这条链是**动态**的：祖先实例上在请求发生前新增的自有装饰也能被读到
（当然注册期 API 闸门要求一切发生在 `started` 之前）。反过来，子实例上的
装饰对父实例与兄弟实例不可见——原型链方向不可逆向。

共享扩展（`fp` 或直接在根/目标作用域 `decorate`）把属性写在链上较高的
位置，其所有后代作用域的路由都能经此链解析；隔离扩展把属性写在子实例
自身，只服务该子树。

### 3.2 `Request`/`Reply` 装饰器：构造器链 + `props` 快照，顺序有实际后果

这是最容易被“只画实例父子图”忽略的部分。每个作用域在 override 时都通过
`Request.buildRequest` / `Reply.buildReply` 生成**子类构造器**
（`lib/plugin-override.js:43-44`）：

```js
// lib/request.js:74-97（Reply 同构，lib/reply.js:1024-1052）
const props = R.props.slice()                 // ← 快照父构造器的“值装饰”
function _Request (id, params, req, query, log, context) {
  /* 内置字段赋值 */
  for (let i = 0; i < props.length; i++) {
    this[props[i].key] = props[i].value      // ← 每个请求拷贝值装饰为自有属性
  }
}
Object.setPrototypeOf(_Request.prototype, R.prototype)  // 方法装饰走原型链
Object.setPrototypeOf(_Request, R)
_Request.props = props
_Request.parent = R
```

而 `decorateRequest(name, fn)` 对两类载荷区别对待
（`lib/decorate.js:49-68, 138-143`）：

- **函数**（含 getter/setter 描述符）→ 挂到该构造器的 `prototype`
  （`lib/decorate.js:58-64`）；
- **非函数值**（如 `decorateRequest('isHappy', false)`）→ 压入
  `konstructor.props`，由构造器在每个请求上拷成实例自有属性
  （`lib/decorate.js:66`）。

由此得到两个必须遵守的运行时语义：

1. **函数型请求/回复装饰沿构造器原型链实时可见**：即使子作用域构造器先创建、
   祖先构造器后挂方法，子路由的请求实例仍经
   `Child.prototype → Parent.prototype` 找到它（实测场景 E 的
   `lateMethod` 返回 `LATE-METHOD`）。
2. **值型装饰在子作用域构造时被 `props.slice()` 快照**：子构造器闭包持有
   切片数组，之后向父构造器 `props` 的推送不会进入子构造器。实测场景 E：
   先注册封装子插件 `child`（子 `Request` 构造器构建，`childReqProps=[]`），
   再用根级 `fp` 插件执行 `decorateRequest('lateVal', 'LATE-VALUE')`
   （写入 `rootReqProps=['lateVal']`），子路由请求中 `req.lateVal` 为
   `undefined` 且 `Object.hasOwn(req,'lateVal')===false`；同一装饰的函数
   版本 `lateMethod()` 正常。调换顺序（fp 共享插件先注册，场景 E2），
   `earlyVal` 与 `earlyMethod` 都可见。

`preReady` 的归并循环（`lib/route.js:405-411`）与上述机制相互作用：循环
依据构造器上的符号标记 `kHasBeenDecorated`（`Symbol('fastify.hasBeenDecorated')`，
`lib/symbols.js:66`）沿 `.parent` 上溯；该标记是符号静态属性，会经
`Object.setPrototypeOf(_Request, R)` 的**静态原型链继承**。实测 E 中
子构造器自身没有该标记（`childReqOwnDecoratedFlag=false`），但因根构造器
已被后加的装饰置位（`rootReqDecoratedFlag=true`），子构造器读取标记为真，
归并停止——于是保留了带快照缺口的子构造器。若整条链都没有任何请求装饰，
路由 `Context.Request` 会归并到最基础的 `Request` 构造器以优化实例化。

**边界含义**：跨多个封装子作用域共享 `decorateRequest/Reply` 的**值**时，
共享定义（通常是根级 `fp` 插件）必须在这些子作用域被创建之前注册——即
组合顺序应为“共享扩展插件在前，功能封装插件在后”。函数型装饰对顺序不敏感，
但为一致性仍建议先定义。同作用域内路由先行、装饰后补不受快照问题影响
（场景 A），因为路由捕获的就是被装饰的那个构造器，其闭包 `props` 与
`decorateRequest` 推送的是同一数组。

### 3.3 钩子：每路由快照 + 父→子传播，运行时不再受后续注册影响

路由 `Context` 中的钩子数组是 `preReady` 时
`作用域[kHooks][hook].concat(路由opts[hook])` 后逐个 `.bind(声明实例)`
的**新数组**（`lib/route.js:398-403`）。请求链路只遍历 `context[hook]`
（`lib/route.js:598-620`、`lib/hooks.js:231-267` 等 runner）。因此：

- 共享钩子（根 `addHook` 或根级 `fp` 内 `addHook`）通过 2.2 的传播/切片
  覆盖所有后代路由，且对注册顺序鲁棒（场景 D）；
- 隔离插件内 `addHook` 只进入该作用域 `kHooks`（及其子作用域），与父/
  兄弟路由无关（场景 C）；
- 路由级 `{ onRequest: [...] }` 选项与作用域钩子拼接，顺序为
  **作用域钩子在前、路由选项钩子在后**（`concat` 顺序，`lib/route.js:400`），
  每个钩子的 `this` 是路由声明实例。

### 3.4 Schema：桶按作用域复制，编译器按作用域构建，`$ref` 不得跨边界

每个作用域的 `SchemaController` 在构造时：

```js
// lib/schema-controller.js:47-53
if (parent) {
  this.schemaBucket = this.opts.bucket(parent.getSchemas()) // 复制父桶 schema 映射
  this.validatorCompiler = parent.getValidatorCompiler()     // 继承父编译器（若已建）
  this.serializerCompiler = parent.getSerializerCompiler()
  this.parent = parent
}
```

默认桶 `buildSchemas` 是 `Schemas` 实例，`add` 要求 schema 有 `$id` 且
同桶不可重复（`lib/schemas.js:22-39`）；`getSchemas()` 返回 store 的浅
拷贝（`lib/schemas.js:41-43`）。根级 `addSchema` 还会同步递归推送给
**当前已存在**的子作用域（`fastify.js:667-672`）。于是共享 schema 到达
子作用域有两条互补路径，与钩子同构：

- 子作用域创建晚于根 `addSchema` → 构造时从父桶复制（实测 F2：子路由
  `$ref` 根级后加的 `https://example.com/root-late.json`，子桶键中确有
  该 `$id`，校验链路生效——缺 `required` 字段返回 `400`）；
- 子作用域已创建 → `addSchema` 的 `kChildren` 传播直接补入子桶并置
  `addedSchemas=true`。

编译结果是**每路由、每作用域**的：路由在 `preReady` 调用
`schemaController.setupValidator(options)`，后者用
`this.schemaBucket.getSchemas()` 交给 `@fastify/ajv-compiler` 构建 Ajv
（`lib/schema-controller.js:140-146`）；若子控制器已从父继承到编译器且
自身未加 schema，则复用（`setupValidator` 的 `isReady` 短路，
`lib/schema-controller.js:141-144`）。编译出的校验器闭包绑定该作用域桶的
schema 集合，写入 `context[kSchemaBody]` 等符号（`lib/validation.js:323-351`），
请求期直接调用。

影响与边界：

- **共享扩展**（根/`fp` 里 `addSchema`）：schema 被复制进各后代桶，各路由
  用各自作用域编译器解析 `$ref`；同一 `$id` 在组合树内相当于全局可见，
  但每个作用域独立编译（有少量编译/内存重复，换取隔离与可替换编译器）。
- **隔离扩展**（普通封装内 `addSchema`）：只在该子树桶内；父路由或兄弟
  路由的 `$ref` 指向它会在启动编译期硬失败（场景 F 的
  `FST_ERR_SCH_VALIDATION_BUILD`），而不是请求期 500——这是尽早暴露
  配置错误的设计。
- `setValidatorCompiler`/`setSerializerCompiler`/`setSchemaController`
  同样受 `started` 闸门限制（`fastify.js:769-799`）；子作用域默认继承父
  编译器，可在自己的作用域替换而不影响父层。

### 3.5 两层模型总表（务必区分）

| 维度 | 注册完成时（`preReady` 固化 / `ready` 边界） | 请求运行时（T2，`inject`/`listen` 之后） |
|---|---|---|
| 实例装饰 `app.foo` | 无捕获；但定义窗口在 `started` 前关闭 | 经 `Context.server`（声明作用域实例）的 `Object.create` 原型链**动态**查找，祖先自有装饰实时可见 |
| 请求/回复装饰 | 选定 `Context.Request/Reply` 构造器（含无装饰归并）；标记位参与归并判断 | `new context.Request/Reply`；函数装饰走构造器原型链（实时）；值装饰来自构造器 `props` 闭包，**跨作用域为构建时快照** |
| 生命周期钩子 | `preReady` 把作用域数组 + 路由选项拼成绑定函数的新数组，存入 `Context` | 各 runner 只执行 `context[hook]`；钩子 `this` 为声明实例；之后增删钩子不影响该路由 |
| Schema | `preReady` 用声明作用域桶编译，产物写入 `Context` 符号字段 | 校验/序列化只调用固化的编译函数；后续 `addSchema`/换编译器不影响已编译路由 |
| 错误处理器 | 加载期 after 回调读取作用域 `kErrorHandler`（可包裹父级），存入 `Context.errorHandler` | 出错时沿该处理器链执行（`lib/error-handler.js`、`lib/reply.js`） |
| 内容类型解析器 | `Context.contentTypeParser` 指向声明作用域的专属解析器对象 | 按 `request[kRouteContext].contentTypeParser` 解析（`lib/handle-request.js:67,81`），对象内 Map 状态可变 |
| 路由本身 | `router.on` 在声明时同步插入；`preReady` 后 find-my-way 可预编译 | 路由器按方法/路径/约束匹配到 `routeHandler` 与对应 `Context`（`lib/route.js:468`） |

因此，实例父子图回答的是“运行时属性查找沿哪条链”，而“路由能否看到后定义
扩展”首先是一个 **T1 捕获时序 + 同一槽位**问题。两者叠加才是完整答案。

---

## 4. 可遵循的插件组合边界（建议规则）

**R1. 共享能力一律 `fp()`，并在目标作用域的最前面注册。**
数据库连接、配置、通用实例工具、全局 schema、跨模块通用钩子属于“对父层/
所有后代可见”的扩展，用 `fastify-plugin` 包裹（或直接写在根实例），放在
功能插件之前。普通 `register` 的语义是“建边界”，不要用它承载需要外泄的
装饰（`docs/Reference/Plugins.md:211-245`）。

**R2. 功能模块用普通 `register` 形成封装，模块内部自治。**
带自己路由、私有装饰、私有钩子、私有 schema 的业务模块用默认封装；模块内
部即使“先路由后定义”也安全（范式一/二），但推荐顺序仍是**先定义扩展、
后注册路由**，可读性最好，也避开值型 Request/Reply 装饰的快照歧义。

**R3. “路由先行、扩展后补”只使用三条受支持路径**：同一作用域同步补定义
（范式一）、在同一作用域注册 `fp` 扩展插件（范式二）、`app.after` 屏障内
定义（范式三）。不要试图用“路由之后再普通 `register` 一个封装插件”给前序
路由注入能力——方向错误，实测不生效。

**R4. 跨作用域共享 `decorateRequest/Reply` 的值时，共享定义先于子作用域
创建。** 优先把这类装饰放进最先注册的根级 `fp` 插件；函数型装饰（原型方法/
getter）顺序不敏感，值型装饰（布尔、字符串、对象等）依赖 `props.slice()`
快照（见 3.2 与附录 E/E2）。若必须在子插件之后定义，改用函数型装饰或
getter，把值的计算推迟到请求期。

**R5. Schema 的 `$id` 引用必须落在路由所属作用域的桶内。**
共享 schema 用根 `addSchema` 或根级 `fp` 插件 `addSchema`（利用桶复制 +
`kChildren` 传播覆盖所有后代）；模块私有 schema 留在模块封装内，只供本
模块路由引用。每个 `addSchema` 必须带唯一 `$id`。跨边界 `$ref` 会在启动
编译期以 `FST_ERR_SCH_VALIDATION_BUILD` 失败，应把它当作组合错误提前修复。

**R6. 全局生命周期钩子挂根级 `addHook` 即可，顺序自由；但 `onRoute`/
`onRegister` 必须先行。** 根钩子经 after 传播 + 子作用域切片双机制覆盖
全部后代（实测 D）。需要用 `onRoute` 统一改写路由（鉴权元数据、统一
schema、日志配置）时，注册该钩子的插件必须在路由文件加载之前——这正是
autoload 类加载器的职责顺序。

**R7. 所有扩展定义必须在启动屏障之前完成。** 同步代码中完成全部
`register`/`get`/`decorate`/`addHook`/`addSchema`，最后由
`ready()`/`listen()`/`inject()` 触发加载；异步初始化（如建连）写在插件
函数内并在完成后调用 `done` 或返回 Promise，avvio 会按队列等待。不要在
`onReady` 或 `ready()` 之后补路由管道扩展——`started` 闸门会拒绝大部分
API，而 Context 已固化。

**R8. 插件间传递前序注入的实例值，用 `register(plugin, parent => ...)`
选项函数或 `fp` 插件 + 注册顺序。** 选项函数在插件加载时接收 override
后的实例（`node_modules/avvio/lib/plugin.js:92`），能按声明顺序看到前序
`fp` 插件写入根/当前作用域的装饰（`docs/Reference/Plugins.md:58-86`）。
不要用模块级全局变量或 `require.cache` 在插件间传 Fastify 扩展状态。

**R9. 发布插件时声明元数据，让缺失依赖在加载期暴露。**
`fp(fn, { name, fastify, decorators: { fastify: ['db'], request: [...],
reply: [...] }, dependencies: [...] })` 的元数据会被
`lib/plugin-utils.js:80-107` 的 `checkDecorators`/`checkDependencies`
在插件加载时校验，缺失即抛 `FST_ERR_PLUGIN_NOT_PRESENT_IN_INSTANCE` /
`FST_ERR_PLUGIN_DEPENDENCY_NOT_REGISTERED`，比请求期 `undefined` 报错
友好得多；`fastify` 版本范围由 `checkVersion` 校验（RC 阶段有放行逻辑，
`lib/plugin-utils.js:109-129`）。

**R10. 组合骨架（推荐形态）**

```js
const Fastify = require('fastify')
const fp = require('fastify-plugin')

const app = Fastify()

// ① 共享层：skip-override，最先注册（装饰/请求回复装饰/schema/全局钩子）
app.register(fp(sharedCorePlugin, {
  name: 'shared-core',
  fastify: '6.x',
  decorators: { fastify: ['config', 'db'] }
}))

// ② 全局钩子：任意同步位置均可，父→子传播
app.addHook('onRequest', authHook)

// ③ onRoute 类横切：必须在路由前
app.addHook('onRoute', (routeOptions) => { /* 统一处理 */ })

// ④ 功能层：普通封装，prefix 隔离；内部路由与私有扩展自治
app.register(require('./modules/users'), { prefix: '/users' })
app.register(require('./modules/orders'), { prefix: '/orders' })

// ⑤ 启动（inject/listen 内部也会自动触发）
app.listen({ port: process.env.PORT || 3000 })
```

判断一个插件该用哪种作用域，问三个问题：

1. 它的扩展是否需要被**注册位置之外的上层/兄弟**看到？→ 是：`fp()`。
2. 它是否带一组应共享同一编译/钩子上下文的路由？→ 普通 `register`。
3. 它注册的 `Request/Reply` 值装饰是否要被**先于它创建的封装子作用域**
   使用？→ 调整注册顺序，或改用函数/getter 装饰。

---

## 附录：运行时实测记录

验证脚本：`scope-analysis/verify.js`（使用仓库内 `fastify.js` 与已安装依赖，
`node scope-analysis/verify.js` 可复现）。关键结果：

| 场景 | 验证内容 | 观测结果 |
|---|---|---|
| A | 同作用域路由在前，同步补实例/请求装饰（函数+值）、`onRequest`、带 `$id` schema | `/a` 全部读数命中；`$ref` 非法载荷 `400`（`body/n must be integer`）、合法 `200`；ready 后 `decorate` → `FST_ERR_DEC_AFTER_START` |
| B | 插件 A 内路由在前，随后注册 `fp` 扩展（装饰/请求装饰/钩子/schema） | `/b` 四项扩展全部可见；fp schema 的 `$ref` 校验 `400/200` 符合预期；fp 未创建子实例（`app[kChildren].length === 1`，唯一子是插件 A） |
| C | 根路由在前，随后普通封装插件定义私有扩展 + 私有 schema 路由 | 根路由读不到任何私有扩展（`null/false`），`app.hasDecorator('isoMarker')===false`；子路由自身装饰/钩子/schema 全部正常 |
| D | 根 `addHook` 分别在 `register(child)` 之后/之前 | 两种顺序下子路由与根路由的 `onRequest` 标记均为 `true` |
| E | 封装子作用域先建，根级 fp 后加 `Request` 值装饰与函数装饰 | 值装饰 `lateVal` 在子请求中 `<undefined>`、非自有属性（`childReqProps=[]` vs `rootReqProps=['lateVal']`）；函数装饰 `lateMethod()` → `LATE-METHOD`（原型链生效）；子构造器无自有 `kHasBeenDecorated`（继承根标记，归并未发生） |
| E2 | 根级 fp 请求装饰先于封装子作用域 | 值 `earlyVal=EARLY-VALUE`、方法 `earlyMethod=EARLY-METHOD` 均可见（props 切片含值） |
| F | 根路由 `$ref` 仅存在于封装子插件的 schema | `app.ready()` 拒绝：`FST_ERR_SCH_VALIDATION_BUILD`，`can't resolve reference .../child-only.json` |
| F2 | 先 `register(child)`，同步 `app.addSchema` 根 schema，子路由 `$ref` 它 | 子桶键含该 `$id`，子控制器自建编译器；缺 `required` 载荷返回 `400`（类型强制由 Ajv `coerceTypes` 配置决定，不影响引用解析结论） |
| G | `onRoute` 在 `/g1` 之后添加，再注册 `/g2` | 触发记录仅 `GET /g2` 与自动生成的 `HEAD /g2`；`/g1` 未被追溯 |
| H | `onReady` 内与 ready 后读取 `kState.started` 并尝试装饰 | `onReady` 内 `started=false` 且装饰不抛错；ready 后 `started=true`，装饰抛 `FST_ERR_DEC_AFTER_START` |

### 主要源码索引

| 主题 | 位置 |
|---|---|
| Avvio 安装与 `override` 替换、ready 屏障、`started` 事件 | `fastify.js:394-406, 546-601, 403` |
| `addHook` 两条路径与子作用域传播 | `fastify.js:609-664` |
| `addSchema` 与子作用域传播 | `fastify.js:667-672` |
| 封装覆盖（skip 分支、子作用域槽位、`onRegister`） | `lib/plugin-override.js:28-74` |
| 插件元数据校验（decorators/dependencies/version） | `lib/plugin-utils.js:80-154` |
| 路由两段式：同步插入 + `preReady` 固化 | `lib/route.js:209-277, 282-465` |
| 请求/回复实例化与路由入口 | `lib/route.js:468-621` |
| `Context` 捕获作用域槽位 | `lib/context.js:23-83` |
| 钩子数组切片复制与应用级遍历 | `lib/hooks.js:74-92, 94-182` |
| 装饰写入（实例 own / 构造器原型 / props）与 started 闸门 | `lib/decorate.js:19-34, 49-80, 131-149` |
| Request/Reply 构造器链与 props 快照 | `lib/request.js:66-97, 165-170`；`lib/reply.js:1024-1052, 166-169` |
| Schema 桶继承、编译器构建与复用 | `lib/schema-controller.js:40-59, 140-160`；`lib/schemas.js:18-47` |
| Schema 编译与请求期校验 | `lib/validation.js:273-352, 398-462`；`lib/handle-request.js:106-147` |
| Avvio 入队/加载/preReady/after/thenable | `node_modules/avvio/index.js:74-118, 153-211, 289-301, 411-455`；`node_modules/avvio/lib/plugin.js:84-149, 211-286`；`node_modules/avvio/lib/thenify.js:28-56` |
| 官方作用域文档 | `docs/Reference/Plugins.md:1-11, 58-86, 140-142, 208-245`；`docs/Guides/Plugins-Guide.md:39-167, 359-423` |
