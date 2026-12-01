# 自动 HEAD 路由是否继承 GET 的最终配置？——基于 Fastify v6 源码的时序分析

- 分析对象：本工作区 `/srv/fb2/morning2011/0035-fastify-9-97b07bae`
- 版本：`fastify@6.0.0-alpha.6`（`package.json`），基线提交 `a319fa2`（上游 `main` 快照，2026-11-30）
- 运行时：Node.js `v24.14.1`
- 分析方法：通读路由注册主链路源码 → 编写独立探针在真实进程中复现 → 对派生时机做反事实补丁实验并跑官方测试 → 对照上游 v5.12.8、PR #7155 与两个主流 `onRoute` 生态插件的实际代码
- 结论性质：本文所有行号均对应当前工作区文件；探针输出与测试结果在附录中给出

---

## 0. 结论（TL;DR）

**不一定。** 当前实现中，自动派生的 HEAD 路由**不是**对 GET 路由"经过 `onRoute` 钩子改写后的最终选项"的复制，而是：

1. 在 GET 注册流程的很早期，从**进入 `route()` 的原始 `options`** 做一次浅拷贝快照 `headOpts`（`lib/route.js:251`）；
2. 随后 GET 的 `onRoute` 钩子才在工作副本 `opts` 上执行、改写配置（`lib/route.js:303-305`），GET 的 `Context` 与路由器条目使用的是**改写后**的 `opts`（`lib/route.js:337-368`）；
3. GET 注册尾部，Fastify 用**步骤 1 的快照**（仅替换/包装 `onSend`）递归调用 `prepareRoute` 派生 HEAD（`lib/route.js:460-463`）；
4. 派生 HEAD 进入同一个 `route()`，带着 `isGeneratedHeadRoute = true` 标记（`lib/route.js:214`），并**把同一批 `onRoute` 钩子再完整放行一遍**（第二次经过 `lib/route.js:303-305`）。

因此 HEAD 的最终配置 = **用户声明的原始选项（浅快照，嵌套对象/数组与 GET 共享引用）＋ HEAD 专用的 `onSend` 剥体处理器 ＋ 同一批 `onRoute` 钩子在第二次放行中重新施加的改写**。

由此得到三个判断：

- 对**纯函数式、幂等、用展开运算符整体替换数组/对象**的 `onRoute` 钩子（正是 `docs/Reference/Hooks.md:596-604` 教的写法），两次放行后 GET 与 HEAD 的有效配置**收敛一致**，探针 C1 实测调用序列完全对称。
- 对**按 `method`/`isGeneratedHeadRoute` 分流、带跨调用状态、原地 `push` 共享数组、或依赖 GET 放行副作用**的业务插件，HEAD 会观察到**不同的配置**：schema 校验有无、业务 `config`/路由级钩子缺失或重复、handler 包装不同、路由器身份不同。探针 B/C2/D 分别实证了这三类分叉。
- 本树已包含上游 PR #7155（提交 `6c14896e67`，2026-11-06 合并）引入的公开标记 `routeOptions.isGeneratedHeadRoute`。这是"**显式区分派生路由**"路线的落地：它给了插件权威的身份信号，但**没有改变派生时序，也没有承诺继承 GET 的最终配置**。
- 作为对照，我做了"把派生点改成从 GET 钩子后的最终 `opts` 派生"的反事实补丁：HEAD 确实字面继承了最终配置（门控注解也能传播，探针 A/B/D 的分叉消失），但同一批 `onRoute` 会对已含 GET 放行产物的选项**再改写一次**，导致官方回归测试 `test/route.8.test.js:95`（`exposeHeadRoute should not reuse the same route option`）失败（断言 `2 !== 1`，调用栈穿过 `lib/route.js:304 → 463`），文档模式的路由钩子在 HEAD 上重复执行（探针 C1 多出一次 `plugin:HEAD`）。这说明"后移派生时机"与"保留第二次 `onRoute` 放行"二者不可简单兼得。

---

## 1. 相关代码地图

| 职责 | 位置 |
|---|---|
| `fastify.get/head/...` 简写入口 | `fastify.js:209-214`（`get` 调 `router.prepareRoute({ method:'GET', ... })`，不传 `isFastify`） |
| 扩展式 `fastify.route` | `fastify.js:237-241` → `router.route.call(this, { options })` |
| `prepareRoute`：补 `method/url/path/handler`，生成**新对象** | `lib/route.js:146-174`（关键 `Object.assign({}, options, { method, url, path, handler })` 在 `166-171`） |
| `route()` 主函数：工作副本、标记、方法归一化 | `lib/route.js:209-248`（`const opts = { ...options }` 在 `213`；`opts.isGeneratedHeadRoute = isFastify === true` 在 `214`） |
| **HEAD 选项快照点** | `lib/route.js:229`（`shouldExposeHead`）、**`251`**（`const headOpts = shouldExposeHead && isGetRoute ? { ...options } : null`） |
| 前缀/尾斜杠路径分支 | `lib/route.js:256-277` |
| `addNewRoute`：补全 url/prefix/logLevel | `lib/route.js:282-298` |
| **`onRoute` 钩子放行（每路由一次）** | `lib/route.js:300-306`（`prefixing === false` 时才执行；`hook.call(this, opts)`） |
| 路由级生命周期钩子函数校验 | `lib/route.js:308-334` |
| 组装 `config` 与 `Context`（消费**钩子后**的 `opts`） | `lib/route.js:336-362` |
| 探测用户是否已显式注册 HEAD | `lib/route.js:364-365`（`router.findRoute('HEAD', opts.url, constraints)`） |
| 路由器注册（method 槽 + 同一 `routeHandler` + 各自 Context） | `lib/route.js:368`；重复路由错误吞掉仅对内部路由（`context[kRouteByFastify]`，`369-381`） |
| `this.after(...)`：preReady 时装配钩子数组、编译 schema | `lib/route.js:383-455`（钩子 `concat` 在 `398-403`；schema 归一化/编译在 `417-451`） |
| **自动派生 HEAD（同步、递归）** | `lib/route.js:457-463` |
| HEAD 剥体 `onSend` 包装 | `lib/head-route.js:5-44`（`parseHeadOnSendHandlers` 在 `39-44`，把 `headRouteOnSendHandler` **追加**到用户 `onSend` 之后并生成新数组） |
| Context 持有最终 schema/config/handler 与内部标记 | `lib/context.js:43-56,74`（`this[kRouteByFastify] = isFastify`） |
| 请求期 `request.routeOptions` 暴露的内容 | `lib/request.js:190-213`（`method/url/handler/config/schema/...` 均取自当前 Context） |
| `onRoute` 钩子的注册方式（同步入数组，不走 `after`） | `fastify.js:644-647`；`lib/hooks.js:47-51` |
| 封装边界复制钩子数组 | `lib/plugin-override.js:47`（`instance[kHooks] = buildHooks(instance[kHooks])`，`lib/hooks.js:80-90` 对 `onRoute` 做 `slice()`） |
| 公开类型与文档 | `types/hooks.d.ts:751-757`；`docs/Reference/Hooks.md:570-605`；`docs/Reference/Routes.md:52-55` |
| 默认开启 | `lib/config-validator.js:6,48-50,1195`（`exposeHeadRoutes` 默认 `true`）；`docs/Reference/Server.md:677-681` |

全树中以 `isFastify: true` 调用 `prepareRoute`/`route` 的位置**只有** `lib/route.js:462` 一处（已用 grep 验证）。也就是说，今天 `isGeneratedHeadRoute === true` 与 `context[kRouteByFastify] === true` 都精确指代"由 GET 自动派生的 HEAD"。

---

## 2. 派生路由与钩子改写的先后关系（时序还原）

### 2.1 单次 `fastify.get('/x', options, handler)` 的完整有序事件

```
fastify.get(...)                         fastify.js:209
└─ prepareRoute({method:'GET', url:'/x', options, handler})   route.js:146
   └─ P = Object.assign({}, 用户options, { method:'GET', url:'/x', path:'/x', handler })
      └─ route({ options: P, isFastify: undefined })         route.js:209
         ├─ opts = { ...P }                         【GET 工作副本 O】 route.js:213
         ├─ opts.isGeneratedHeadRoute = false                 route.js:214
         ├─ 方法归一化 / body-schema 校验                      route.js:234-248
         ├─ headOpts = { ...P }      【★ HEAD 快照 H0，此刻钩子尚未运行】 route.js:251
         └─ addNewRoute({ path })                             route.js:276 → 282
            ├─ opts.url/path = 前缀+路径；opts.routePath/prefix/logLevel/...  route.js:285-298
            ├─ for (hook of this[kHooks].onRoute) hook.call(this, opts)
            │                                              【★ GET 趟 onRoute 改写 O】 route.js:303-305
            │     （业务插件在此追加 config、schema、路由级钩子、甚至替换 handler）
            ├─ 校验路由级钩子函数                               route.js:308-334
            ├─ configGET = { ...opts.config, url, method }     route.js:337-341
            ├─ contextGET = new Context({ schema: opts.schema, handler: opts.handler.bind(this),
            │                          config: configGET, ..., isFastify: false })  route.js:343-362
            ├─ hasHEADHandler = router.findRoute('HEAD', url, constraints)  route.js:364
            ├─ router.on('GET', url, ..., routeHandler, contextGET)          route.js:368
            ├─ this.after(cb)  // 仅排队；cb 在 ready 前的 preReady 才执行   route.js:383-455
            │     └─ preReady: contextGET[hook] = 全局钩子.concat(opts[hook])  // 延迟读取 O
            │              normalize + 编译 contextGET.schema
            └─ if (shouldExposeHead && GET && !HEAD && !hasHEADHandler)      route.js:460
               ├─ onSendHandlers = parseHeadOnSendHandlers(headOpts.onSend) // 用 H0 的原始 onSend
               └─ prepareRoute({ method:'HEAD', url:<本层 path>,
                                options: { ...headOpts, onSend: onSendHandlers },
                                isFastify: true })              【★ 同步递归派生】 route.js:462
                  └─ route({ options: Q, isFastify: true })
                     ├─ optsH = { ...Q }                     【HEAD 工作副本 O2】 route.js:213
                     ├─ optsH.isGeneratedHeadRoute = true     route.js:214
                     ├─ 归一化为 HEAD（bodyless；若继承到 schema.body 会抛错） route.js:243-244
                     ├─ headOptsH = null（isGetRoute=false）  route.js:251
                     └─ addNewRoute(...)
                        ├─ 补全 url/prefix/...
                        ├─ for (hook of this[kHooks].onRoute) hook.call(this, optsH)
                        │                                   【★ HEAD 趟 onRoute 重放，起点=H0 快照】
                        ├─ contextHEAD = new Context({ ..., isFastify: true })
                        ├─ router.on('HEAD', url, ..., routeHandler, contextHEAD)
                        └─ this.after(cb)  // preReady 时装配 HEAD 自己的钩子、编译 HEAD 的 schema
```

关键事实：**两趟 `onRoute` 都在 `fastify.get()` 同步调用栈内完成**。探针 A 在 `app.get(...)` 返回后立即记录事件数，得到 `2`（GET 与 HEAD 各一次），证明派生不是延迟到 ready 或请求期。

### 2.2 快照与改写的先后：一句话概括

> 快照 `headOpts` 在 `route()` 主体的第 251 行截取；`onRoute` 对 GET 选项的改写发生在 `addNewRoute` 的第 303 行；HEAD 派生在第 462 行才发生，但它使用的是**第 251 行的快照**，而不是第 303 行之后的 GET `opts`。

所以"派生"在代码位置上位于"钩子改写 GET"之后，在**数据来源**上却位于"钩子改写"之前。这正是问题的核心张力。

### 2.3 前缀 + 根路径的尾斜杠别名会放大事件不对称

当路由是 `path === '/'` 且实例有前缀（如插件 `register(..., { prefix: '/prefix' })` 内注册 `fastify.get('/')`），默认 `prefixTrailingSlash: 'both'` 会调用两次 `addNewRoute`（`lib/route.js:266-270`）：

- 第一次 `{ path: '' }`：url = `/prefix`，**执行** `onRoute`（`prefixing === false`），并派生 HEAD `/prefix`；
- 第二次 `{ path: '/', prefixing: true }`：url = `/prefix/`，**跳过** `onRoute`（`lib/route.js:300-306` 的 `if (prefixing === false)`），但尾部的 HEAD 派生不受 `prefixing` 门控，仍派生 HEAD `/prefix/`，而这个递归 HEAD 的 `addNewRoute` 以默认 `prefixing=false` 再跑一次 `onRoute`。

官方标记测试 `test/route.8.test.js:148-156` 固化了这条观测序列（注意其中**没有** `GET /prefix/` 的 onRoute 事件，却有 `HEAD /prefix/` 的事件）：

```
GET  /get            isGeneratedHeadRoute: false
HEAD /get            isGeneratedHeadRoute: true
HEAD /explicit-head  false
GET+HEAD /explicit-methods  false
GET  /prefix        false
HEAD /prefix        true
HEAD /prefix/       true
```

---

## 3. "继承"到底继承了什么：浅快照的引用语义

`opts = { ...options }`（`route.js:213`）与 `headOpts = { ...options }`（`route.js:251`）都是**一层浅拷贝**，且二者的源对象 `options` 是 `prepareRoute` 刚 `Object.assign` 出的新对象（`route.js:166`），其中嵌套字段仍指向用户传入的原始对象/数组。于是：

| 配置形态 | GET 趟钩子的改写方式 | HEAD 快照是否携带该改写 | 实测/代码依据 |
|---|---|---|---|
| 顶层标量/自有属性（`bodyLimit`、`logLevel`、`customField` 等） | 给 GET `opts` 赋新值 | 否（快照在改写前；HEAD 从 `P` 复制） | 探针 A：HEAD 趟入参 `incomingBusinessMeta` 为 `undefined`，`config` 仍为 `{original:true}` |
| `config` 对象 | **整体替换** `o.config = {...}` | 否；HEAD 持有的是旧 `config` 引用，需在 HEAD 趟重新替换 | 探针 A 补丁前日志；GET 请求期 `routeOptions.config` 含业务字段而 HEAD 趟起点不含 |
| `config` 对象 | **原地变异** `o.config.x = ...` | 是（同一引用，浅拷贝共享） | `route.js:213/251`  spread 语义 |
| `schema` 对象 | 整体替换 `o.schema = {...}` | 否；HEAD 从用户原 schema 出发，由 HEAD 趟钩子重新变换 | 探针 D（门控替换） |
| `schema` 对象 | 原地加属性 | 是（共享引用），且两趟钩子可能重复加 | 同上引用语义 |
| 路由级钩子数组（`onRequest`/`preHandler`/`onSend`/...） | **展开替换** `o.onRequest = [...(o.onRequest||[]), fn]`（官方文档模式） | 否（替换发生在 GET 工作副本上）；HEAD 趟用原始数组重新展开，结果对称 | 探针 C1：`user:GET | plugin:GET | user:HEAD | plugin:HEAD` |
| 路由级钩子数组 | **原地 `push`** `o.onRequest.push(fn)` | 是——因为数组是共享引用；而且 HEAD 趟的 push 还会**回渗**到 GET Context 在 preReady 的延迟装配 | 探针 C2：注册结束时用户数组长度已是 `3`；请求序列为 `user:GET, plugin:GET, plugin:GET | user:HEAD, plugin:HEAD, plugin:HEAD` |
| `handler` | GET 趟替换 `o.handler = wrapped` | 否：HEAD 的 handler 来自 `headOpts.handler`（原始 GET handler），除非 HEAD 趟再次替换 | `route.js:462` 经 `prepareRoute` 的 `handler: handler || options.handler`（`route.js:170`） |
| `onSend` | 用户原始 `onSend` | 特殊：`parseHeadOnSendHandlers` 取 **`headOpts.onSend`**（快照值），包装成 `[...用户onSend, headRouteOnSendHandler]` 的**新数组**（`lib/head-route.js:39-44`） | `route.js:461`；`test/route.8.test.js:200-260` 验证用户 onSend 对 HEAD 生效 |
| `method/url/path` | 注册内部状态 | 派生调用显式传 `method:'HEAD'` 与未加前缀的 `path`，`prepareRoute` 强制重写 | `route.js:462` + `166-171` |
| 全局/封装级 `addHook` 生命周期钩子 | 与路由选项无关 | 是，且对两条路由相同：preReady 时各自从**同一个** `this[kHooks][hook]` `concat` 路由级数组（`route.js:398-403`） | `lib/hooks.js`；`lib/plugin-override.js:47` |

特别注意 C2 揭示的**延迟装配放大效应**：路由级钩子数组不是在注册时固化进 Context 的，而是在 `avvio.once('preReady')` 回调里通过闭包中的 `opts[hook]` 读取（`route.js:397-403`）。当 GET 与 HEAD 的选项共享同一个被原地修改的数组时，HEAD 趟（后发生）的 `push` 会被 GET Context 的 preReady 装配一并读到——所以连 GET 路由自己的最终钩子集合都会被"第二次放行"污染。这不是理论风险，是探针实测到的双重执行。

---

## 4. 插件在哪些时点会观察到"不同配置"

插件/框架代码观察路由配置共有三个时点，分叉条件各不相同：

### 时点 1：`onRoute` 同步放行（注册期）

- 每个逻辑路由注册都会放行一次；自动 HEAD 额外产生**第二次**放行，且入参是一个**新的选项对象**（`optsH`），其初始内容来自 GET 钩子改写前的快照。
- 钩子内可直接观察到的差异：`method: 'HEAD'`、`url` 为完整前缀 URL（可能是 `/prefix` 或 `/prefix/`）、`isGeneratedHeadRoute: true`（v6），以及"前序钩子在本趟已施加、但 GET 趟独有改写不存在"的起点状态（探针 A）。
- `onRoute` 是**封装钩子**且同步执行（`fastify.js:646-647` 直接 `kHooks.add`，不像其他钩子走 `this.after`）；子封装创建时父级 `onRoute` 数组被切片复制（`plugin-override.js:47` → `hooks.js:84`）。因此同一作用域内两趟放行看到的钩子列表与顺序完全一致（继承的父钩子在前、本作用域后加的钩子在后），但每个钩子拿到的选项对象不同。

**何时观察到不同**：钩子若读取"GET 趟由更早/更晚钩子写入的顶层字段"，或自己根据 marker/method 分支，就会在两趟看到不同状态。最典型的是业务插件用 marker 只注解真实 GET（探针 B）。

### 时点 2：`preReady` 的 Context 装配与 schema 编译（ready 期）

- 两个 Context 分别用各自 `opts` 的最终值构造（`route.js:343-362`），并在 preReady 各自装配生命周期钩子、归一化并编译 schema（`route.js:417-451`）。
- 因此即使两趟 `onRoute` 做了同类变换，只要变换依赖趟内状态、非幂等、或因共享引用互相污染，两个 Context 的 `context.schema`（编译产物/校验器/序列化器）与 `context[hook]` 数组就会不同。
- schema 编译失败会以 `FST_ERR_SCH_VALIDATION_BUILD`/`FST_ERR_SCH_SERIALIZATION_BUILD` 在 ready 阶段抛出（`route.js:439-450`），所以钩子注入的 schema 差异也可能表现为"某条路由启动失败"而非静默分叉。

### 时点 3：请求期 `request.routeOptions` 与实际生命周期（运行期）

- `request.routeOptions` 是实时从当前匹配 Context 组装的快照对象（`lib/request.js:190-213`），暴露 `method/url/handler/config/schema/...`。
- 探针 B/D 证明运行期行为分叉：被门控注入的业务 `config`/`preHandler` 只在 GET 生效；门控注入的 `querystring.required` schema 使 GET 缺参返回 400，而 HEAD 完全不校验（200）。
- 路由分发本身：find-my-way 在同一路径节点上按 method 保存槽位，两个槽位的 handler 都是同一个 `routeHandler` 函数，但绑定的是**不同 Context**（`route.js:368` 把 `context` 作为最后一个参数传给 `router.on`；请求时 `routeHandler(req,res,params,context,query)` 拿到各自 Context，`lib/route.js:468`）。实测 `app.findRoute(...)` 返回的 `handler` 相等（都是共享分发器，`findRoute` 只精简暴露 `{handler,params,searchParams}`，`route.js:185-203`），但在请求内 `req.routeOptions.handler`（即各 Context 的 `opts.handler.bind(this)`）**不相等**（独立探针验证为两个 `bound` 函数）。

### 时点 4（补充）：路由器/注册表/文档插件的外部观察

`hasRoute`/`findRoute`/`printRoutes` 以及所有在 `onRoute` 中自建注册表的插件，都会把派生 HEAD 当作一条独立路由记录。`printRoutes()` 按路径聚合显示为 `identity (GET, HEAD)`，但内部是两个 method 槽、两个 Context。

---

## 5. 对 schema、业务钩子、路由身份的具体改变

### 5.1 Schema：继承同一份 schema 引用，但编译两次、改写可分叉

- HEAD 快照携带 GET 的 `schema`（浅拷贝共享同一对象）。HEAD 与 GET 在 preReady **各自独立**执行 `normalizeSchema` 与校验/序列化编译（`route.js:417-451`），生成各自的编译函数并挂到各自 Context。
- 因为 HEAD 是 bodyless 方法，若继承的 `schema.body` 存在，`validateSchemaBodyOption` 会在 HEAD 注册时抛 `FST_ERR_ROUTE_BODY_VALIDATION_SCHEMA_NOT_SUPPORTED`（`route.js:244` → `653-657`；官方测试 `test/route.7.test.js:409,465` 覆盖显式 HEAD 带 body schema 抛错；GET 本身也属 bodyless，同样不能声明 `schema.body`）。
- 探针 D（门控式 schema 注入）实测：

  ```
  GET  /schema            -> 400 FST_ERR_VALIDATION (querystring must have required property 'token')
  GET  /schema?token=abc  -> 200 {"token":"abc"}
  HEAD /schema            -> 200   （HEAD 趟被 marker 门控跳过，无 querystring 校验；响应体被剥除）
  HEAD /schema?token=abc  -> 200
  ```

  反事实补丁（最终配置派生）下同一用例的 `HEAD /schema` 变为 **400**——证明 schema 分叉完全由"快照时机 + 第二趟钩子是否重放"决定。
- 对文档类插件，两条记录共享/近似同一 schema 还会引发 operationId 冲突：`@fastify/swagger@9.9.5` 的 `onRoute` 对 HEAD 且带 `schema.operationId` 的记录会把 operationId 改写为 `${operationId}-head` 再入表（`node_modules` 未安装该插件，源码取自 unpkg `@fastify/swagger@9.9.5/lib/util/add-hook.js:20-36`）。这从生态侧面说明：**框架与插件都把派生 HEAD 当作"另一条路由"处理**，schema 身份并非天然同一。

### 5.2 业务钩子：全局钩子一致，路由级钩子取决于改写手法

- **实例/封装级钩子**（`fastify.addHook('onRequest', ...)` 等）在 ready 阶段从 `this[kHooks]` 取出并与路由级数组拼接（`route.js:398-403`），GET 与 HEAD 同一作用域、同一列表，因此这类业务钩子对两种方法**必然都生效**（HEAD 请求同样走完整生命周期，只是末尾的 `headRouteOnSendHandler` 把 payload 置空）。
- **路由级钩子**（写在 route options 里、或由 `onRoute` 钩子注入 `routeOptions.onRequest/preHandler/onSend/...`）受第 2、3 节的快照/重放语义支配。三种典型写法的实测：

  | 写法 | GET 行为 | HEAD 行为 | 结论 |
  |---|---|---|---|
  | 官方文档模式：`o.x = [...(o.x||[]), fn]`（整体替换新数组） | 钩子执行 1 次 | HEAD 趟从原始数组重新展开，执行 1 次（C1 序列对称） | **配置收敛、无重复** |
  | 原地追加：`o.x.push(fn)`（用户数组被共享） | 数组在两趟中被累计修改，preReady 延迟装配读到终态 | 同一共享数组，插件钩子每请求执行 2 次（C2） | **重复执行 + GET/HEAD 串扰 + 污染用户原始 options** |
  | marker/方法门控：`if (o.isGeneratedHeadRoute) return` | 注入业务 config 与 `preHandler`，响应头 `x-biz-ran: 1`，`routeOptions.config.managedBy` 存在 | 完全不注入，无 `x-biz-ran`（探针 B） | **HEAD 缺少业务配置与业务钩子** |
  | 非幂等变换（如每次给 schema 包一层、给 handler 再包一层） | 一趟一次 | 第二趟在快照基线上再变换一次；若基线已被共享引用污染则可能叠加 | 取决于具体实现，易出现两层包装/两次注册 |

- `onSend` 有框架级特殊保障：派生 HEAD 的 `onSend` 一定是"用户原始 onSend（若有）＋ `headRouteOnSendHandler`"（`lib/head-route.js:39-44`）。`headRouteOnSendHandler` 负责计算 `Content-Length`、对 stream 调用 `resume()`/`cancel()`、并以 `done(null, null)` 丢弃响应体（`lib/head-route.js:5-37`）。因此 HEAD 会**执行完整 GET handler 与序列化链**（包括业务 onSend/preSerialization），只是不回传 body；这也是为什么用户在 GET 上声明的 `onSend` 能在 HEAD 响应上保留自定义头（`test/route.8.test.js:200-260` 两个用例实测 `x-content-type` 出现在 HEAD 响应）。

### 5.3 路由身份：一个路径节点、两个 method 槽、两个 Context、两个身份信号

- 物理注册：GET 与派生 HEAD 是两次 `router.on`（`route.js:368`），在 find-my-way 中体现为同路径下两个方法槽；Fastify 层是两个独立 `Context`（各自 schema、钩子数组、config、bound handler）。
- 公开身份信号：
  - `routeOptions.method`：`'GET'` vs `'HEAD'`（注意 `method` 可能是数组，如 `['GET','HEAD']` 的显式组合声明，此时 `isGeneratedHeadRoute` 为 `false`）；
  - `routeOptions.url`：含前缀的完整 URL；根路径+前缀别名时 HEAD 可能有 `/prefix` 与 `/prefix/` 两个；
  - `routeOptions.isGeneratedHeadRoute`（v6 新增，PR #7155）：**唯一权威的派生起源信号**；
  - 内部符号 `Context[kRouteByFastify]`（`context.js:74`）：用于在路由器抛重复方法错误时区分内部派生路由并静默吞掉（`route.js:372-380`）。
- 与显式 HEAD 的边界：
  - 若注册 GET 时已存在同 url/constraints 的 HEAD（例如按文档建议**先**注册自定义 `fastify.head`，`docs/Reference/Routes.md:54-55`），`hasHEADHandler` 为真，**不派生**（`route.js:364-365,460`；`test/route.7.test.js:179-260`）。
  - 若先注册 GET（自动 HEAD 已建）再注册显式 HEAD，用户路由的 `context[kRouteByFastify]` 为假，重复错误不会被吞，抛 `FST_ERR_DUPLICATED_ROUTE`（`test/route.8.test.js:173-198`）。
- 生态注册表如何记录身份：
  - `@fastify/routes@4.0.0/plugin.js:8-18` 用 `Map<url, routeOptions[]>` 收集**每个** onRoute 对象，因此同一 URL 下会有 GET 与 HEAD 两个条目（靠 `method` 区分）；
  - `@fastify/swagger@9.9.5/lib/util/add-hook.js:13-39` 不认识 marker（该版本声明 `fastify: '5.x'`），只用 `routeOptions.method === 'HEAD'` 加两个配置开关（插件级 `exposeHeadRoutes`、`config.swagger.exposeHeadRoute`）决定是否收录 HEAD，并用 `-head` operationId 后缀避免 OpenAPI 重复。它无法区分"自动派生 HEAD"与"用户显式 HEAD"——在 v6 marker 普及后，这正是插件可以改进的点。

---

## 6. 两种解决方向的比较与兼容性代价

问题的诉求是：**让"注册钩子补充的业务配置"正确、一致地作用于自动 HEAD**。代码层面有两条根本不同的路线。

### 方案 A：调整派生时机——让 HEAD 从 GET 的"最终配置"派生

核心改动是把 `lib/route.js:462` 的数据源从钩子前快照 `headOpts` 换成 GET 钩子后的最终 `opts`（或等价地把派生推迟到 GET 的 onRoute 全部跑完、Context 定稿之后）。

**我做了最小反事实补丁并实测**（仅改 `lib/route.js:461-462` 两行，实验后已 `git checkout -- lib/route.js` 还原，基线 103 个相关测试全绿）：

```js
// 反事实：HEAD 直接基于 GET 钩子改写后的 opts
const onSendHandlers = parseHeadOnSendHandlers(opts.onSend)
prepareRoute.call(this, { method: 'HEAD', url: path,
  options: { ...opts, onSend: onSendHandlers }, isFastify: true })
```

实测结果：

| 验证项 | 现状（快照+重放） | 反事实补丁（最终 opts 派生） |
|---|---|---|
| 探针 A：HEAD 趟入参是否含 GET 趟业务改写 | 否（`config={original:true}`，无 `businessMeta`） | **是**（`config={original:true,business:'final-get-config'}`，`businessMeta` 存在） |
| 探针 B：marker 门控业务注解是否到 HEAD | 不到（HEAD 无 `x-biz-ran`） | **到**（HEAD 响应 `x-biz-ran: 1`，因为 `{...opts}` 把 GET 趟替换的 `config/preHandler` 带了过来） |
| 探针 D：门控 schema 是否约束 HEAD | 不约束（HEAD 无 token 也 200） | **约束**（`HEAD /schema` → 400） |
| 探针 C1：官方展开替换模式 | 每钩子每方法 1 次，序列对称 | HEAD 上插件钩子执行 **2 次**：`... user:HEAD | plugin:HEAD | plugin:HEAD` |
| 官方 `test/route.8.test.js` | 10/10 通过 | **9 通过 1 失败**：`exposeHeadRoute should not reuse the same route option` 断言 `2 !== 1`（`test/route.8.test.js:112`），失败栈 `assert → test:112 → lib/route.js:304(onRoute 放行) → lib/route.js:463(派生递归) → prepareRoute → route` |
| `test/route.5/6/7.test.js`（27 个 HEAD 核心用例） | 全过 | 全过（说明 HEAD 的路由/剥体/前缀语义不依赖快照，坏的是 onRoute 选项契约） |

这说明朴素"后移时机"拿到了**继承一致性**，却破坏了**第二趟 onRoute 的幂等前提**：钩子在 GET 趟已经把自己的产物写进选项，HEAD 趟再跑同一批钩子时，文档教的 `[...(o.x||[]), fn]` 会把上一趟的产物当作既有内容再追加一次；而 `test/route.8.test.js:95-122` 正是为"GET 与 HEAD 不得复用同一选项对象、第一趟追加不得被第二趟重复计数"而立的回归契约。

若要把方案 A 做对，需要一次结构性重做（A2）：

1. GET 的 `onRoute` 只放行一次，得到**定稿**的 `opts`/Context；
2. 从定稿配置**克隆**出 HEAD 选项（注意不能用 `structuredClone`——选项里有 handler、钩子函数、编译器；需要"函数引用共享 + 嵌套数据按需深拷贝"的策略），改写 `method:'HEAD'`、追加 head 剥体 onSend、打派生标记与父路由引用；
3. 派生 HEAD **不再重跑 legacy `onRoute`**（或改为只触发一个新的、显式的"派生路由"事件/钩子，且明确不再对父级改写二次施加）。

**方案 A2 各既有插件组合承担的兼容性代价：**

- **收集/注册表型插件**（`@fastify/routes`、`@fastify/swagger` 的 dynamic 模式、各类路由清单/文档/覆盖率/审计插件）：它们今天依赖"**每注册一条路由器路由，onRoute 就触发一次**"，自动 HEAD 是真实注册的第二条路由。取消 HEAD 趟会让它们的注册表/OpenAPI/路由计数静默少一条 HEAD；若改发新事件，则所有插件都要适配新事件或改用 `fastify.printRoutes()`/路由器枚举。这是**最广的兼容性冲击**。
- **改写注入型业务插件**（给路由加鉴权 `preHandler`、加 `onSend` 埋点、改写 schema/config）：A2 的单次放行+克隆让它们**不再需要幂等重放**，多数反而更正确（消除 C2 类重复）；但凡是"在 onRoute 里按 `method==='HEAD'` 做特殊处理"的插件（例如给 HEAD 单独挂缓存/去 body 逻辑）会失去触发点，必须迁移到派生事件或在克隆阶段由框架统一处理。
- **依赖选项对象身份/WeakMap 关联的插件**：今天两趟拿到两个不同对象（回归测试保护的契约）；克隆模型下对象关系改变，以 `routeOptions` 为键的缓存可能失效或需要改用路由身份。
- **多插件顺序与封装**：onRoute 顺序、封装快照（`plugin-override.js:47`）、子作用域前缀/约束都要在"一次放行 + 克隆"中重新保证；尾斜杠 `both` 别名会产生多个派生目标（`/prefix` 与 `/prefix/`），克隆语义要逐一保持。
- **迁移成本**：这类语义变更属于主版本级破坏性变更，需要废弃周期、迁移指南（参照仓库里 `docs/Guides/Migration-Guide-V4/V5.md` 的形式）与可选开关（例如 `headDerivation: 'snapshot-rerun' | 'final-clone'`）让插件组合灰度。

### 方案 B：显式区分派生路由（本树已采用：PR #7155 的 `isGeneratedHeadRoute`）

改动范围极小且纯加法（PR  diff 仅 `lib/route.js` +1 行、`docs/Reference/Hooks.md` +1 行、`types/hooks.d.ts` +1、`test/types/hooks.tst.ts` +6、`test/route.8.test.js` +35）：

```js
// lib/route.js:214
opts.isGeneratedHeadRoute = isFastify === true
```

PR 描述的动机原文是：让插件"有一个权威方式区分自动生成的 HEAD 与显式 HEAD，而不必从 URL、前缀、约束推断起源"。它**不触碰**第 251 行快照、第 303 行双趟放行与第 462 行派生数据源。

**优点 / 兼容性代价：**

- 对 Fastify 核心与既有运行时行为**零改变**：`test/route.5/6/7/8` 与 `route-hooks` 共 103 个测试在本树全绿；该机制在 v5.12.8 中时序完全相同（我对照了 unpkg 上 `fastify@5.12.8/lib/route.js:249,458-459`：同样的 `headOpts = { ...options }` 快照与递归派生），只是没有 marker 字段。因此 v5 时代发布的插件升级到 v6 alpha 后，**两趟放行、浅快照、共享引用等行为全部保持**，不会因 marker 本身产生破坏。
- 收益集中在**身份判别**：新插件可以权威地：
  - 选择"只管理真实路由"（探针 B/D 的门控写法成为受支持模式），避免给派生 HEAD 重复注入；
  - 选择"两趟都幂等施加"（官方展开模式，天然 parity，C1）；
  - 在 HEAD 趟通过同路径/约束/父标记找回 GET 趟的最终业务配置（例如插件自己维护 `Map<routeKey, finalConfig>`），实现"逻辑上继承最终配置"而无需框架改时序；
  - 文档插件用 marker 替代 `method==='HEAD'` 启发式，精确区分派生 HEAD 与用户显式 HEAD（swagger 当前的 `-head` operationId 兜底与开关可以细化）。
- **局限与插件组合仍需承担的代价**：
  1. marker **不解决继承语义本身**：GET 趟的顶层替换式改写不会自动出现在 HEAD 起点；插件作者必须理解"快照 + 重放"契约并保证幂等，否则 B/C2/D 类分叉依旧。
  2. **原地变异共享嵌套对象/数组的别名风险依然存在**（C2 的双重执行与回渗）；marker 只能让插件"看见"，不能替插件隔离。框架若要根治，仍需在派生时对路由钩子数组等做防御性拷贝（这本身又可能改变"用户数组被共享"的可观察行为，需评估）。
  3. **老插件不会自动利用 marker**：像 `@fastify/swagger@9.9.5` 这类以 `fastify: '5.x'` 声明的插件在 v6 上需要发布适配版本；在适配前，它们与新的业务 onRoute 插件组合时，仍按 method 字符串收集/过滤两份记录，可能出现文档收录策略与业务配置注解不一致（例如业务插件用 marker 跳过 HEAD 注入 `config.swagger`，而 swagger 仍尝试收录该 HEAD）。
  4. 类型上 marker 被声明为必填 `boolean`（`types/hooks.d.ts:756`）；运行时所有 onRoute 入参都会被 `route()` 赋该字段（true/false），对自定义直接调用 `onRoute` 内部逻辑的测试替身需补字段。
  5. 一个 marker 字段只回答"是不是派生 HEAD"，不携带"派生自哪条 GET、其父级最终配置是什么"；复杂插件组合（多约束、版本化路由、前缀别名）仍需自行建立兄弟关联。

### 方案对比总表

| 维度 | 现状：快照 + 双趟重放（v5 以来） | 方案 B：加 marker 显式区分（v6 已落地 #7155） | 方案 A1：朴素后移到最终 opts 派生（反事实） | 方案 A2：定稿后克隆 + 单趟放行（理想重做） |
|---|---|---|---|---|
| HEAD 是否字面继承 GET **最终**配置 | 否（继承原始快照 + 重放结果） | 否（机制不变） | **是**（实测 A/B/D 收敛） | 是（克隆定稿） |
| onRoute 对 HEAD 是否仍触发 | 是 | 是 | 是 | 否（或改为派生专用事件） |
| 文档展开模式钩子的 HEAD 执行次数 | 1 次（正确） | 1 次（正确） | **2 次（破坏隔离测试）** | 1 次（克隆携带） |
| 原地 push 共享数组的串扰 | 存在（C2 实测） | 存在 | 部分变化（共享 `opts` 引用更直接，风险不减） | 可通过克隆隔离 |
| 收集型插件（routes/swagger/指标）兼容性 | 完全兼容（两条事件） | 完全兼容，且可精细判别 | 表面兼容但钩子重复 | **破坏性**：HEAD 事件消失，需迁移 |
| 改写型业务插件兼容性 | 需幂等重放（文档模式已满足） | 同上 + 可按 marker 分流 | 需去除重复改写，否则双注册 | 最省心，但需适配新派生事件 |
| 核心改动量/风险 | — | 极小、纯加法、已合入 | 两行但语义破坏，官方测试红灯 | 大，主版本级 + 迁移周期 |
| 对"插件组合"的净效果 | 依赖各插件守契约 | 给组合提供协调信号，成本转移到插件适配 | 短期看似修继承，实则放大重复执行 | 长期语义最干净，但生态迁移成本最高 |

### 建议（面向本任务的判断）

- **框架侧当前最稳妥的演进是"方案 B 补全契约"**：保留 #7155 的 marker，在 `docs/Reference/Hooks.md` 的 onRoute 章节明确写入派生语义——"自动 HEAD 基于 GET 注册前的选项快照派生，并会用同一批 onRoute 钩子再放行一次；钩子必须幂等，追加路由钩子请使用展开替换（`[...(o.x||[]), fn]`），不要原地修改共享数组/ schema/config"；并可在派生处对 `onRequest/preHandler/.../onSend` 等数组做一次防御性复制，消除 C2 式回渗。
- **若目标是"业务配置必然继承 GET 最终配置"**，不应采用 A1（已被实验证伪：测试与重复执行），而应走 A2 的完整模型，并以新事件/可选策略 + 大版本迁移的方式让收集型插件过渡；marker 与"父路由引用"可作为 A2 中派生事件载荷的一部分。
- **插件作者当下即可采取的兼容写法**：
  1. 所有 `onRoute` 改写保持幂等，数组/对象一律展开替换，不原地变异入参嵌套结构；
  2. 需要对派生 HEAD 差异化时，用 `routeOptions.isGeneratedHeadRoute`（v6）或 `method === 'HEAD'`（v5 兼容）判别；
  3. 若业务配置必须从 GET 最终态流向 HEAD，在 GET 趟以 `${method}|${url}|${JSON.stringify(constraints)}` 为键保存定稿配置，在 HEAD 趟按同键回填（注意前缀别名 `/prefix` 与 `/prefix/` 两个派生目标）；
  4. 文档/注册表类插件应同时收录 GET 与 HEAD 并保留 method/ marker，不要假设一个 URL 只有一条路由。

---

## 7. 附录：复现实验与证据

### 7.1 探针脚本（分析期间在工作区创建的临时脚本 `scratch-head-analysis.js`，结论如下）

脚本以 `require('./fastify')` 启动 5 个独立实例，分别验证时序、门控注解、两种数组改写手法、schema 分叉与路由身份。关键输出（Node v24.14.1）：

```
=== A: ordering trace ===
events after fastify.get returned ...: 2
{"pass":"GET","method":"GET","url":"/trace","incomingConfig":{"original":true},"incomingBusinessMeta":undefined}
{"pass":"HEAD","method":"HEAD","url":"/trace","incomingConfig":{"original":true},"incomingBusinessMeta":undefined}
GET 200 content-length= 8
HEAD 200 content-length= 8

=== B: gated business annotation ===
GET 200 x-biz-ran= 1 body= {"config":{"managedBy":"business-plugin","url":"/biz","method":"GET"}}
HEAD 200 x-biz-ran= null

=== C1: spread-replacement (documented idiom) ===
call sequence: user:GET | plugin:GET | user:HEAD | plugin:HEAD

=== C2: in-place push into shared array ===
user array length right after registration: 3
call sequence: user:GET | plugin:GET | plugin:GET | user:HEAD | plugin:HEAD | plugin:HEAD

=== D: gated schema injection ===
GET /schema            -> 400 FST_ERR_VALIDATION (querystring must have required property 'token')
GET /schema?token=abc  -> 200 {"token":"abc"}
HEAD /schema           -> 200
HEAD /schema?token=abc -> 200

=== E: router identity ===
GET found: true HEAD found: true
bound handler wrappers identical? true      // findRoute 暴露的是共享 routeHandler 分发器
hasRoute GET: true HEAD: true
└── /
    └── identity (GET, HEAD)
```

另用 `node -e` 验证请求期身份：同一路由 GET/HEAD 请求内 `req.routeOptions.handler` 是**两个不相等的 bound 函数**。

### 7.2 反事实补丁实验

临时修改 `lib/route.js:461-462` 为从钩子后 `opts` 派生（补丁内容见 6 节方案 A），运行：

- `node --test test/route.8.test.js`：`tests 10 / pass 9 / fail 1`，失败为 `exposeHeadRoute should not reuse the same route option`：

  ```
  AssertionError: Expected values to be strictly equal: 2 !== 1
      at Object.<anonymous> (test/route.8.test.js:112:14)
      at Object.addNewRoute (lib/route.js:304:16)   // onRoute 放行
      at Object.route (lib/route.js:276:19)
      at Object.prepareRoute (lib/route.js:173:18)
      at Object.addNewRoute (lib/route.js:463:22)   // 派生递归点（补丁后行号）
  ```

- `node --test test/route.6.test.js test/route.7.test.js test/route.5.test.js`：`tests 27 / pass 27 / fail 0`。
- 探针在补丁下的关键变化：A 中 HEAD 入参出现 `"business":"final-get-config"` 与 `incomingBusinessMeta:"added-during-get-pass"`；B 中 `HEAD 200 x-biz-ran= 1`；C1 序列变为 `user:GET | plugin:GET | user:HEAD | plugin:HEAD | plugin:HEAD`；D 中 `HEAD /schema -> 400`。
- 实验后执行 `git checkout -- lib/route.js` 还原，`git status` 仅余本次报告与临时探针（探针在报告完成后删除）。

### 7.3 基线测试

还原后运行 `node --test test/route.8.test.js test/route.6.test.js test/route.7.test.js test/route.5.test.js test/route-hooks.test.js`：

```
ℹ tests 103
ℹ pass 103
ℹ fail 0
```

### 7.4 上游与生态对照（网络获取的公开源码，仅阅读未执行）

- 上游 PR：`fastify/fastify#7155` *feat(route): identify generated HEAD routes in onRoute*，合并于 2026-11-06，合并提交 `6c14896e67`；diff 确认 marker 为纯加法（`lib/route.js` +1、文档/类型/测试），无派生时序改动。
- `fastify@5.12.8`（npm latest v5）`lib/route.js`：`249` 行 `const headOpts = ... { ...options }`、`458-459` 行同样以 `{ ...headOpts, onSend: onSendHandlers }` + `isFastify: true` 派生；全文件无 `isGeneratedHeadRoute`。`test/route.8.test.js:95` 已存在 `exposeHeadRoute should not reuse the same route option` 回归测试。
- `@fastify/swagger@9.9.5`（unpkg）：`index.js` 经 `fastify-plugin` 声明 `fastify: '5.x'`；`lib/util/add-hook.js:13-39` 的 `onRoute` 以 `method === 'HEAD'` 与 `exposeHeadRoutes`/`config.swagger.exposeHeadRoute` 启发式过滤，HEAD 带 operationId 时加 `-head` 后缀。
- `@fastify/routes@4.0.0/plugin.js:8-18`：`fastify.routes` 为 `Map<url, routeOptions[]>`，在 `onRoute` 中按 URL 收集全部路由选项（含派生 HEAD）。

---

## 8. 一句话回答任务原问

路由注册（`onRoute`）钩子确实会给 Fastify 补充业务配置，但**自动 HEAD 不保证继承对应 GET 被钩子改写后的"最终配置"**：它从钩子改写前的选项快照派生、带着 `isGeneratedHeadRoute: true` 身份再经历同一批钩子；只有当钩子幂等且以替换式改写、或插件主动利用 marker/兄弟关联回填时，HEAD 才与 GET 配置一致。这会在 schema 校验、路由级业务钩子（缺失/重复/共享污染）与路由身份（双方法槽、双 Context、双事件、权威 marker）三个层面产生可观察差异。"后移派生时机直接复用最终 opts"能消除分叉却会触发钩子重复注册并打破既有隔离契约（官方测试已证）；"显式区分派生路由"（v6 已合入的 marker）以零核心行为变更提供协调信号，把兼容性与幂等责任留给插件组合，是当前代价最低的方向，而彻底的"定稿后克隆 + 单趟放行"需要主版本级迁移与生态适配。
