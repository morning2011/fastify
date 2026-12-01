'use strict'

// Empirical verification of plugin-scope visibility semantics.
// Run from repo root: node scope-analysis/verify.js
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const Fastify = require(path.join(ROOT, 'fastify.js'))
const fp = require('fastify-plugin')
const { kState, kChildren, kRequest, kHasBeenDecorated, kSchemaController } = require(path.join(ROOT, 'lib', 'symbols.js'))

const results = []
function record (name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`\n=== ${name} ===`)
  console.log(detail)
}

async function inject (app, method, url, payload) {
  const res = await app.inject({ method, url, payload })
  let body
  try { body = res.json() } catch { body = res.body }
  return { status: res.statusCode, body, raw: res.body }
}

const SHARED_SCHEMA = {
  $id: 'https://example.com/schemas/shared.json',
  type: 'object',
  properties: { n: { type: 'integer' } },
  required: ['n']
}

async function scenarioA () {
  // Route FIRST, then direct same-scope extensions (sync, before ready).
  const app = Fastify()
  app.get('/a', async function (req) {
    return {
      marker: this.marker,
      reqVal: req.reqVal,
      reqMethod: typeof req.reqMethod === 'function' ? req.reqMethod() : typeof req.reqMethod,
      hookRan: req.hookRan === true
    }
  })
  app.post('/aref', { schema: { body: { $ref: SHARED_SCHEMA.$id } } }, async (req) => ({ ok: true, n: req.body.n }))

  app.decorate('marker', 'root-marker')
  app.decorateRequest('reqVal', 'value-dec')
  app.decorateRequest('reqMethod', function () { return 'method-dec' })
  app.addHook('onRequest', async (req) => { req.hookRan = true })
  app.addSchema(SHARED_SCHEMA)

  await app.ready()

  const r1 = await inject(app, 'GET', '/a')
  const r2bad = await inject(app, 'POST', '/aref', { n: 'not-int' })
  const r2ok = await inject(app, 'POST', '/aref', { n: 42 })

  let afterReadyErr = null
  try { app.decorate('lateAfterReady', 1) } catch (e) { afterReadyErr = e.code }

  const detail = JSON.stringify({
    a: r1.body,
    refBadStatus: r2bad.status,
    refBadMsg: r2bad.body?.message?.slice(0, 60),
    refOk: r2ok.body,
    decorateAfterReady: afterReadyErr
  }, null, 2)
  const ok = r1.status === 200 && r1.body.marker === 'root-marker' &&
    r1.body.reqVal === 'value-dec' && r1.body.reqMethod === 'method-dec' && r1.body.hookRan === true &&
    r2bad.status === 400 && r2ok.status === 200 && afterReadyErr === 'FST_ERR_DEC_AFTER_START'
  record('A: route-first + same-scope direct decorate/hook/schema', ok, detail)
  await app.close()
}

async function scenarioB () {
  // Route declared inside plugin A BEFORE registering a skip-override (fp) extension
  // plugin on the SAME scope. The fp plugin defines everything after the route.
  const app = Fastify()
  let scopeA
  app.register(async function pluginA (a) {
    scopeA = a
    a.get('/b', async function (req) {
      return {
        fpMarker: this.fpMarker,
        fpReqVal: req.fpReqVal,
        fpReqMethod: typeof req.fpReqMethod === 'function' ? req.fpReqMethod() : typeof req.fpReqMethod,
        fpHook: req.fpHook === true,
        schemaOk: req.body ? undefined : undefined
      }
    })
    a.post('/bref', { schema: { body: { $ref: 'https://example.com/fp-shared.json' } } }, async (req) => ({ ok: true }))

    a.register(fp(async function ext (s) {
      s.decorate('fpMarker', 'fp-value')
      s.decorateRequest('fpReqVal', 'fp-value-dec')
      s.decorateRequest('fpReqMethod', function () { return 'fp-method-dec' })
      s.addHook('onRequest', (req, reply, done) => { req.fpHook = true; done() })
      s.addSchema({
        $id: 'https://example.com/fp-shared.json',
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok']
      })
    }))
  })

  await app.ready()
  const r1 = await inject(app, 'GET', '/b')
  const r2bad = await inject(app, 'POST', '/bref', { ok: 'yes' })
  const r2ok = await inject(app, 'POST', '/bref', { ok: true })
  const detail = JSON.stringify({
    b: r1.body,
    brefBad: r2bad.status,
    brefOk: r2ok.status,
    scopeAIsRoot: scopeA === app,
    childCount: app[kChildren].length
  }, null, 2)
  const ok = r1.status === 200 && r1.body.fpMarker === 'fp-value' && r1.body.fpReqVal === 'fp-value-dec' &&
    r1.body.fpReqMethod === 'fp-method-dec' && r1.body.fpHook === true && r2bad.status === 400 && r2ok.status === 200
  record('B: route-first inside scope, later fastify-plugin (skip-override) extension', ok, detail)
  await app.close()
}

async function scenarioC () {
  // Root route first; later NORMAL encapsulated plugin with private extensions.
  const app = Fastify()
  let iso
  app.get('/croot', async function (req) {
    return {
      rootIsoMarker: this.isoMarker ?? null,
      rootIsoReqVal: req.isoReqVal ?? null,
      rootIsoHook: req.isoHook === true
    }
  })
  app.register(async function isolated (s) {
    iso = s
    s.decorate('isoMarker', 'iso-only')
    s.decorateRequest('isoReqVal', 'iso-request-value')
    s.addHook('onRequest', (req, reply, done) => { req.isoHook = true; done() })
    s.addSchema({ $id: 'https://example.com/iso.json', type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] })
    s.get('/ciso', async (req) => ({ marker: s.isoMarker, reqVal: req.isoReqVal, hook: req.isoHook === true }))
    s.post('/cischema', { schema: { body: { $ref: 'https://example.com/iso.json' } } }, async () => ({ isoSchema: true }))
  })

  await app.ready()
  const root = await inject(app, 'GET', '/croot')
  const isoReq = await inject(app, 'GET', '/ciso')
  const isoSchemaBad = await inject(app, 'POST', '/cischema', { ok: 123 })
  const isoSchemaOk = await inject(app, 'POST', '/cischema', { ok: false })
  const detail = JSON.stringify({
    root: root.body,
    iso: isoReq.body,
    isoSchemaBadStatus: isoSchemaBad.status,
    isoSchemaOkStatus: isoSchemaOk.status,
    rootHasIsoDecorator: app.hasDecorator('isoMarker'),
    isoHasIsoDecorator: iso.hasDecorator('isoMarker'),
    rootChildren: app[kChildren].length
  }, null, 2)
  const ok = root.body.rootIsoMarker === null && root.body.rootIsoReqVal === null && root.body.rootIsoHook === false &&
    isoReq.body.marker === 'iso-only' && isoReq.body.reqVal === 'iso-request-value' && isoReq.body.hook === true &&
    isoSchemaBad.status === 400 && isoSchemaOk.status === 200 &&
    app.hasDecorator('isoMarker') === false && iso.hasDecorator('isoMarker') === true
  record('C: later encapsulated (isolated) plugin does not leak to earlier root route', ok, detail)
  await app.close()
}

async function scenarioD () {
  // Parent hook added synchronously AFTER registering a child plugin (code order),
  // and the reverse order — both must reach child routes via propagation/slice.
  const d1 = Fastify()
  d1.register(function child1 (c, opts, done) {
    c.get('/d1child', async (req) => ({ rootHook: req.rootHook === true }))
    done()
  })
  d1.get('/d1root', async (req) => ({ rootHook: req.rootHook === true }))
  d1.addHook('onRequest', (req, reply, done) => { req.rootHook = true; done() })
  await d1.ready()
  const d1child = await inject(d1, 'GET', '/d1child')
  const d1root = await inject(d1, 'GET', '/d1root')

  const d2 = Fastify()
  d2.addHook('onRequest', (req, reply, done) => { req.rootHook2 = true; done() })
  d2.register(function child2 (c, opts, done) {
    c.get('/d2child', async (req) => ({ rootHook2: req.rootHook2 === true }))
    done()
  })
  await d2.ready()
  const d2child = await inject(d2, 'GET', '/d2child')

  const detail = JSON.stringify({
    hookAfterRegister_child: d1child.body,
    hookAfterRegister_root: d1root.body,
    hookBeforeRegister_child: d2child.body
  }, null, 2)
  const ok = d1child.body.rootHook === true && d1root.body.rootHook === true && d2child.body.rootHook2 === true
  record('D: root lifecycle hooks reach child routes regardless of register/addHook call order', ok, detail)
  await d1.close(); await d2.close()
}

async function scenarioE () {
  // Subtle: encapsulated child created BEFORE a root skip-override plugin decorates
  // the ROOT Request constructor. Method decorators live on the prototype chain;
  // non-function value decorators are snapshotted into the child constructor props.
  const app = Fastify()
  let child
  app.register(function childE (c, opts, done) {
    child = c
    c.get('/e', async (req) => ({
      lateVal: req.lateVal === undefined ? '<undefined>' : req.lateVal,
      lateMethod: typeof req.lateMethod === 'function' ? req.lateMethod() : typeof req.lateMethod,
      ownLateVal: Object.hasOwn(req, 'lateVal')
    }))
    done()
  })
  app.register(fp(function rootExt (s) {
    s.decorateRequest('lateVal', 'LATE-VALUE')
    s.decorateRequest('lateMethod', function () { return 'LATE-METHOD' })
  }))
  await app.ready()
  const r = await inject(app, 'GET', '/e')

  const rootReqCtor = app[kRequest]
  const childReqCtor = child[kRequest]
  const inspect = {
    response: r.body,
    childReqParentIsRootReq: childReqCtor.parent === rootReqCtor,
    rootReqDecoratedFlag: rootReqCtor[kHasBeenDecorated] === true,
    childReqOwnDecoratedFlag: Object.prototype.hasOwnProperty.call(childReqCtor, kHasBeenDecorated),
    rootReqProps: rootReqCtor.props.map(p => p.key),
    childReqProps: childReqCtor.props.map(p => p.key),
    lateMethodOnRootProto: typeof rootReqCtor.prototype.lateMethod === 'function',
    lateValOnRootProto: 'lateVal' in rootReqCtor.prototype
  }
  record('E: request decorator added by later root fp to pre-existing child scope', false, JSON.stringify(inspect, null, 2))
  await app.close()

  // Reverse order: fp first, child after -> value props are copied at child build.
  const app2 = Fastify()
  app2.register(fp(function rootExt2 (s) {
    s.decorateRequest('earlyVal', 'EARLY-VALUE')
    s.decorateRequest('earlyMethod', function () { return 'EARLY-METHOD' })
  }))
  app2.register(function childE2 (c, opts, done) {
    c.get('/e2', async (req) => ({
      earlyVal: req.earlyVal === undefined ? '<undefined>' : req.earlyVal,
      earlyMethod: typeof req.earlyMethod === 'function' ? req.earlyMethod() : typeof req.earlyMethod
    }))
    done()
  })
  await app2.ready()
  const r2 = await inject(app2, 'GET', '/e2')
  record('E2: root fp request decorators registered BEFORE encapsulated child', r2.status === 200, JSON.stringify(r2.body, null, 2))
  await app2.close()
}

async function scenarioF () {
  // Root route refs a schema that exists ONLY inside an encapsulated child.
  const app = Fastify()
  app.post('/f', { schema: { body: { $ref: 'https://example.com/child-only.json' } } }, async () => ({ ok: true }))
  app.register(function childF (s, opts, done) {
    s.addSchema({ $id: 'https://example.com/child-only.json', type: 'object' })
    done()
  })
  let errCode = null
  let errMsg = null
  try {
    await app.ready()
  } catch (e) {
    errCode = e.code
    errMsg = e.message
  }
  record('F: root route $ref to schema private to encapsulated child fails at compile', errCode === 'FST_ERR_SCH_VALIDATION_BUILD',
    JSON.stringify({ errCode, errMsg: errMsg && errMsg.slice(0, 200) }, null, 2))
  await app.close().catch(() => {})

  // Root addSchema after child registration (sync code order) -> child bucket copies it.
  const app2 = Fastify()
  let child2
  app2.register(function childF2 (c, opts, done) {
    child2 = c
    c.post('/f2', { schema: { body: { $ref: 'https://example.com/root-late.json' } } }, async () => ({ ok: true }))
    done()
  })
  app2.addSchema({ $id: 'https://example.com/root-late.json', type: 'object', properties: { x: { type: 'string' } }, required: ['x'] })
  await app2.ready()
  const bad = await inject(app2, 'POST', '/f2', { x: 1 })
  const good = await inject(app2, 'POST', '/f2', { x: 's' })
  record('F2: root addSchema (sync, after register call) reaches child route via bucket copy', bad.status === 400 && good.status === 200,
    JSON.stringify({ bad: bad.status, good: good.status, childBucketHasId: !!child2[kSchemaController] }, null, 2))
  await app2.close()
}

async function scenarioG () {
  // onRoute hooks fire synchronously at route declaration time; a late onRoute
  // cannot touch earlier routes.
  const app = Fastify()
  const seen = []
  app.get('/g1', async () => ({ g: 1 }))
  app.addHook('onRoute', (opts) => { seen.push(opts.method + ' ' + opts.url) })
  app.get('/g2', async () => ({ g: 2 }))
  await app.ready()
  const r1 = await inject(app, 'GET', '/g1')
  const r2 = await inject(app, 'GET', '/g2')
  record('G: onRoute hook registered after /g1 only sees later routes', seen.some(u => u.includes('/g1')) === false && seen.some(u => u.includes('/g2')) === true,
    JSON.stringify({ seen, g1: r1.status, g2: r2.status }, null, 2))
  await app.close()
}

async function scenarioH () {
  // When does kState.started flip relative to onReady and ready resolution?
  const app = Fastify()
  let startedInOnReady
  let decorateInOnReady = 'not-attempted'
  app.addHook('onReady', async function () {
    startedInOnReady = app[kState].started
    try {
      app.decorate('inOnReady', 1)
      decorateInOnReady = 'ok'
    } catch (e) { decorateInOnReady = e.code }
  })
  await app.ready()
  const startedAfterReady = app[kState].started
  let decorateAfterReady = null
  try { app.decorate('afterReady2', 1) } catch (e) { decorateAfterReady = e.code }
  record('H: started flag timing around onReady/ready', true,
    JSON.stringify({ startedInOnReady, decorateInOnReady, startedAfterReady, decorateAfterReady }, null, 2))
  await app.close()
}

async function main () {
  for (const sc of [scenarioA, scenarioB, scenarioC, scenarioD, scenarioE, scenarioF, scenarioG, scenarioH]) {
    try {
      await sc()
    } catch (e) {
      record(sc.name, false, 'THREW: ' + (e.stack || e))
    }
  }
  console.log('\n\n########## SUMMARY ##########')
  let passed = 0
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'NOTE'}  ${r.name}`)
    if (r.ok) passed++
  }
  console.log(`\n${passed}/${results.length} hard assertions passed (scenario E is observational)`)
}

main().catch(e => { console.error(e); process.exit(1) })
