'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fp = require('fastify-plugin')
const Fastify = require('..')
const { getServerUrl } = require('./helper')

/**
 * Integration tests for unmatched requests inside nested plugins.
 *
 * Ownership model exercised here (all of it is the public contract implied by
 * the `prefix` register option and Fastify's encapsulation rules):
 *
 * 1. `setNotFoundHandler` is encapsulated by prefix. Each prefixed register
 *    creates a scope whose 404 router patterns are derived from the composed
 *    prefix (`<prefix>` and `<prefix>/*`, plus the exact trailing-slash form
 *    when the prefix itself ends with `/`). The 404 router is shared by the
 *    whole application and find-my-way resolves the most specific pattern, so
 *    the *nearest* scope that installed a not-found handler owns the response
 *    for every URL it covers.
 * 2. A plain route miss runs the winning not-found context through the full
 *    lifecycle. Its hook chain is the encapsulation chain captured from the
 *    instance that defined the winning handler (ancestor hooks are copied into
 *    the child scope at encapsulation time).
 * 3. `reply.callNotFound()` is an active transfer from an already matched
 *    route: the route lifecycle has already run, and the transfer re-enters the
 *    nearest not-found context's `preHandler` chain only. The not-found
 *    handler's `preValidation` option (documented in
 *    `docs/Reference/Server.md`) therefore does NOT run on transfer, while the
 *    scope `preHandler` hooks run a second time. After the swap, `onSend`
 *    keeps the route context's own hooks and `onResponse` resolves through the
 *    selected not-found context.
 * 4. Registration style changes scope derivation: an `async`/callback plugin
 *    registered with `prefix` creates an encapsulated prefix scope; a plugin
 *    wrapped with `fastify-plugin` (skip-override) joins the enclosing instance
 *    and the `prefix` option passed to its registration is ignored (see
 *    `test/plugin.1.test.js`, "plugin metadata - ignore prefix"). A
 *    `setNotFoundHandler` inside such a plugin belongs to that enclosing
 *    scope.
 * 5. Route derivation rules (trailing slashes, `prefixTrailingSlash`,
 *    wildcard routes) decide whether a request is a miss at all and which 404
 *    patterns can match it.
 *
 * Every scenario below uses marker bodies and an ordered event trace so that
 * the winning handler and the hook execution are interpreted identically from
 * the assertions.
 */

function createTrace () {
  const events = []
  return {
    events,
    reset () {
      events.length = 0
    }
  }
}

function addTraceHooks (instance, scope, trace) {
  instance.addHook('onRequest', (request, reply, done) => {
    trace.events.push(`${scope}:onRequest`)
    done()
  })
  instance.addHook('preValidation', (request, reply, done) => {
    trace.events.push(`${scope}:preValidation`)
    done()
  })
  instance.addHook('preHandler', (request, reply, done) => {
    trace.events.push(`${scope}:preHandler`)
    done()
  })
  instance.addHook('onSend', (request, reply, payload, done) => {
    trace.events.push(`${scope}:onSend`)
    done()
  })
  instance.addHook('onResponse', (request, reply, done) => {
    trace.events.push(`${scope}:onResponse`)
    done()
  })
}

/**
 * Root (`/`) -> A (`/a`) -> B (`/a/b`). Every level installs its own marker
 * not-found handler and the full traced hook chain; A and B also expose a
 * normal route and a route that actively transfers to the not-found handler.
 */
function buildThreeLevelApp (trace) {
  const app = Fastify()

  addTraceHooks(app, 'root', trace)
  app.setNotFoundHandler((request, reply) => {
    trace.events.push('root:notFound')
    reply.code(404).send('root-404')
  })

  app.register(function levelA (a, options, done) {
    addTraceHooks(a, 'a', trace)

    a.setNotFoundHandler((request, reply) => {
      trace.events.push('a:notFound')
      reply.code(404).send('a-404')
    })

    a.get('/hello', (request, reply) => {
      reply.send('a-hello')
    })

    a.get('/transfer', (request, reply) => {
      trace.events.push('a:transfer-route')
      reply.callNotFound()
    })

    a.register(function levelB (b, options2, done2) {
      addTraceHooks(b, 'b', trace)

      b.setNotFoundHandler((request, reply) => {
        trace.events.push('b:notFound')
        reply.code(404).send('b-404')
      })

      b.get('/hello', (request, reply) => {
        reply.send('b-hello')
      })

      b.get('/transfer', (request, reply) => {
        trace.events.push('b:transfer-route')
        reply.callNotFound()
      })

      done2()
    }, { prefix: '/b' })

    done()
  }, { prefix: '/a' })

  return app
}

test('ownership matrix: the nearest derived prefix scope owns every unmatched URL', async t => {
  const trace = createTrace()
  const app = buildThreeLevelApp(trace)
  t.after(() => app.close())

  const cases = [
    { name: 'root exact prefix', method: 'GET', url: '/', expected: 'root-404', status: 404 },
    { name: 'root unknown route', method: 'GET', url: '/missing', expected: 'root-404', status: 404 },
    { name: 'root unknown nested-looking route without a scope', method: 'GET', url: '/other/path', expected: 'root-404', status: 404 },
    { name: 'A exact prefix', method: 'GET', url: '/a', expected: 'a-404', status: 404 },
    { name: 'A prefix with trailing slash', method: 'GET', url: '/a/', expected: 'a-404', status: 404 },
    { name: 'A known route control', method: 'GET', url: '/a/hello', expected: 'a-hello', status: 200 },
    { name: 'A derived route with extra trailing slash is a miss', method: 'GET', url: '/a/hello/', expected: 'a-404', status: 404 },
    { name: 'A unknown child route', method: 'GET', url: '/a/missing', expected: 'a-404', status: 404 },
    { name: 'A unknown child route with trailing slash', method: 'GET', url: '/a/missing/', expected: 'a-404', status: 404 },
    { name: 'unsupported method on A prefix still resolves A 404', method: 'PUT', url: '/a', expected: 'a-404', status: 404 },
    { name: 'unsupported method under A resolves A 404', method: 'PUT', url: '/a/missing', expected: 'a-404', status: 404 },
    { name: 'B exact composed prefix', method: 'GET', url: '/a/b', expected: 'b-404', status: 404 },
    { name: 'B composed prefix with trailing slash', method: 'GET', url: '/a/b/', expected: 'b-404', status: 404 },
    { name: 'B known route control', method: 'GET', url: '/a/b/hello', expected: 'b-hello', status: 200 },
    { name: 'B unknown child route', method: 'GET', url: '/a/b/missing', expected: 'b-404', status: 404 },
    { name: 'framework-unsupported method under B resolves B 404', method: 'PROPFIND', url: '/a/b/missing', expected: 'b-404', status: 404 },
    { name: 'POST with body under B resolves B 404', method: 'POST', url: '/a/b/missing', payload: { hello: 'world' }, expected: 'b-404', status: 404 }
  ]

  for (const testCase of cases) {
    const response = await app.inject({
      method: testCase.method,
      url: testCase.url,
      payload: testCase.payload
    })

    assert.strictEqual(
      response.statusCode,
      testCase.status,
      `${testCase.name}: expected status ${testCase.status}, got ${response.statusCode} for ${testCase.method} ${testCase.url}`
    )
    assert.strictEqual(
      response.payload,
      testCase.expected,
      `${testCase.name}: expected body ${JSON.stringify(testCase.expected)}, got ${JSON.stringify(response.payload)} for ${testCase.method} ${testCase.url}`
    )
  }
})

test('plain misses run the hook chain of the winning not-found scope in encapsulation order', async t => {
  const trace = createTrace()
  const app = buildThreeLevelApp(trace)
  t.after(() => app.close())

  trace.reset()
  let response = await app.inject({ method: 'GET', url: '/root-miss' })
  assert.strictEqual(response.statusCode, 404)
  assert.strictEqual(response.payload, 'root-404')
  assert.deepStrictEqual(trace.events, [
    'root:onRequest',
    'root:preValidation',
    'root:preHandler',
    'root:notFound',
    'root:onSend',
    'root:onResponse'
  ])

  trace.reset()
  response = await app.inject({ method: 'GET', url: '/a/missing' })
  assert.strictEqual(response.statusCode, 404)
  assert.strictEqual(response.payload, 'a-404')
  assert.deepStrictEqual(trace.events, [
    'root:onRequest',
    'a:onRequest',
    'root:preValidation',
    'a:preValidation',
    'root:preHandler',
    'a:preHandler',
    'a:notFound',
    'root:onSend',
    'a:onSend',
    'root:onResponse',
    'a:onResponse'
  ])

  trace.reset()
  response = await app.inject({ method: 'GET', url: '/a/b/missing' })
  assert.strictEqual(response.statusCode, 404)
  assert.strictEqual(response.payload, 'b-404')
  assert.deepStrictEqual(trace.events, [
    'root:onRequest',
    'a:onRequest',
    'b:onRequest',
    'root:preValidation',
    'a:preValidation',
    'b:preValidation',
    'root:preHandler',
    'a:preHandler',
    'b:preHandler',
    'b:notFound',
    'root:onSend',
    'a:onSend',
    'b:onSend',
    'root:onResponse',
    'a:onResponse',
    'b:onResponse'
  ])
})

test('callNotFound is an active transfer: preHandler replays, not-found preValidation is skipped', async t => {
  const trace = createTrace()
  const app = Fastify()
  t.after(() => app.close())

  addTraceHooks(app, 'root', trace)

  app.register(function scopeA (a, options, done) {
    addTraceHooks(a, 'a', trace)

    a.setNotFoundHandler({
      preValidation: (request, reply, done) => {
        trace.events.push('a-nf:preValidation')
        done()
      },
      preHandler: (request, reply, done) => {
        trace.events.push('a-nf:preHandler')
        done()
      }
    }, (request, reply) => {
      trace.events.push('a:notFound')
      reply.code(404).send('a-nf')
    })

    a.get('/transfer', (request, reply) => {
      trace.events.push('a:transfer-route')
      reply.callNotFound()
    })

    done()
  }, { prefix: '/a' })

  // Ordinary route miss: the not-found context runs the complete lifecycle once,
  // including the handler-level preValidation option.
  trace.reset()
  const miss = await app.inject({ method: 'GET', url: '/a/plain-miss' })
  assert.strictEqual(miss.statusCode, 404)
  assert.strictEqual(miss.payload, 'a-nf')
  assert.deepStrictEqual(trace.events, [
    'root:onRequest',
    'a:onRequest',
    'root:preValidation',
    'a:preValidation',
    'a-nf:preValidation',
    'root:preHandler',
    'a:preHandler',
    'a-nf:preHandler',
    'a:notFound',
    'root:onSend',
    'a:onSend',
    'root:onResponse',
    'a:onResponse'
  ])
  assert.strictEqual(trace.events.filter(event => event === 'a:preHandler').length, 1)
  assert.strictEqual(trace.events.filter(event => event === 'a-nf:preValidation').length, 1)

  // Active transfer from a matched route: the route chain already ran. The
  // transfer re-enters the not-found preHandler chain (so scope preHandler
  // hooks fire a second time and the not-found preHandler option runs), but
  // the not-found preValidation option is not invoked.
  trace.reset()
  const transferred = await app.inject({ method: 'GET', url: '/a/transfer' })
  assert.strictEqual(transferred.statusCode, 404)
  assert.strictEqual(transferred.payload, 'a-nf')
  assert.deepStrictEqual(trace.events, [
    'root:onRequest',
    'a:onRequest',
    'root:preValidation',
    'a:preValidation',
    'root:preHandler',
    'a:preHandler',
    'a:transfer-route',
    'root:preHandler',
    'a:preHandler',
    'a-nf:preHandler',
    'a:notFound',
    'root:onSend',
    'a:onSend',
    'root:onResponse',
    'a:onResponse'
  ])
  assert.strictEqual(trace.events.filter(event => event === 'a:preHandler').length, 2)
  assert.strictEqual(trace.events.filter(event => event === 'root:preHandler').length, 2)
  assert.strictEqual(trace.events.filter(event => event === 'a-nf:preValidation').length, 0)
  assert.strictEqual(trace.events.filter(event => event === 'a-nf:preHandler').length, 1)
})

test('a route in a scope without its own 404 transfers to the nearest enclosing handler; plain misses use that context only', async t => {
  const trace = createTrace()
  const app = Fastify()
  t.after(() => app.close())

  addTraceHooks(app, 'root', trace)
  app.setNotFoundHandler((request, reply) => {
    trace.events.push('root:notFound')
    reply.code(404).send('root-nf')
  })

  // Prefix scope A contributes hooks and routes but intentionally installs no
  // not-found handler of its own.
  app.register(function scopeA (a, options, done) {
    addTraceHooks(a, 'a', trace)

    // Unprefixed child C is a further encapsulation level inside A: its local
    // preHandler only belongs to routes registered in C.
    a.register(function scopeC (c, optionsC, doneC) {
      c.addHook('preHandler', (request, reply, done) => {
        trace.events.push('c:preHandler')
        done()
      })

      c.get('/go', (request, reply) => {
        trace.events.push('c:go-route')
        reply.callNotFound()
      })

      c.get('/ok', (request, reply) => {
        reply.send('c-ok')
      })

      doneC()
    })

    done()
  }, { prefix: '/a' })

  // Control: a normal route in the unprefixed child runs the full inherited
  // chain including C's own hook.
  trace.reset()
  const ok = await app.inject({ method: 'GET', url: '/a/ok' })
  assert.strictEqual(ok.statusCode, 200)
  assert.strictEqual(ok.payload, 'c-ok')
  assert.deepStrictEqual(trace.events, [
    'root:onRequest',
    'a:onRequest',
    'root:preValidation',
    'a:preValidation',
    'root:preHandler',
    'a:preHandler',
    'c:preHandler',
    'root:onSend',
    'a:onSend',
    'root:onResponse',
    'a:onResponse'
  ])

  // Plain miss under /a: the only installed not-found context is the root
  // level, so the request is handled entirely by the root chain. A and C
  // hooks never participate.
  trace.reset()
  const plainMiss = await app.inject({ method: 'GET', url: '/a/missing' })
  assert.strictEqual(plainMiss.statusCode, 404)
  assert.strictEqual(plainMiss.payload, 'root-nf')
  assert.deepStrictEqual(trace.events, [
    'root:onRequest',
    'root:preValidation',
    'root:preHandler',
    'root:notFound',
    'root:onSend',
    'root:onResponse'
  ])

  // Active transfer from C's route resolves the nearest enclosing not-found
  // context (root). The route phase ran the C/A chain; the transfer replays
  // the root not-found preHandler only. onSend preserves the route context's
  // chain (root + A), while onResponse resolves through the root not-found
  // context.
  trace.reset()
  const transferred = await app.inject({ method: 'GET', url: '/a/go' })
  assert.strictEqual(transferred.statusCode, 404)
  assert.strictEqual(transferred.payload, 'root-nf')
  assert.deepStrictEqual(trace.events, [
    'root:onRequest',
    'a:onRequest',
    'root:preValidation',
    'a:preValidation',
    'root:preHandler',
    'a:preHandler',
    'c:preHandler',
    'c:go-route',
    'root:preHandler',
    'root:notFound',
    'root:onSend',
    'a:onSend',
    'root:onResponse'
  ])
})

test('async plugin registration with prefix establishes its own nearest 404 scope', async t => {
  const trace = createTrace()
  const app = Fastify()
  t.after(() => app.close())

  app.register(async function asyncScope (instance) {
    instance.addHook('onRequest', (request, reply, done) => {
      trace.events.push('async:onRequest')
      done()
    })

    instance.setNotFoundHandler((request, reply) => {
      trace.events.push('async:notFound')
      reply.code(404).send('async-404')
    })

    instance.get('/hello', (request, reply) => {
      reply.send('async-hello')
    })
  }, { prefix: '/async' })

  const route = await app.inject({ method: 'GET', url: '/async/hello' })
  assert.strictEqual(route.statusCode, 200)
  assert.strictEqual(route.payload, 'async-hello')
  assert.deepStrictEqual(trace.events, ['async:onRequest'])

  trace.reset()
  const scopedMiss = await app.inject({ method: 'GET', url: '/async/missing' })
  assert.strictEqual(scopedMiss.statusCode, 404)
  assert.strictEqual(scopedMiss.payload, 'async-404')
  assert.deepStrictEqual(trace.events, ['async:onRequest', 'async:notFound'])

  // No root custom handler: URLs outside every prefixed scope use the default
  // JSON 404 envelope and never run the async scope's hook.
  trace.reset()
  const rootMiss = await app.inject({ method: 'GET', url: '/outside/missing' })
  assert.strictEqual(rootMiss.statusCode, 404)
  assert.deepStrictEqual(JSON.parse(rootMiss.payload), {
    error: 'Not Found',
    message: 'Route GET:/outside/missing not found',
    statusCode: 404
  })
  assert.deepStrictEqual(trace.events, [])
})

test('fastify-plugin (skip-override) ignores the registration prefix and owns the enclosing 404 level', async t => {
  const trace = createTrace()
  const app = Fastify()
  t.after(() => app.close())

  let pluginPrefix = null

  const sharedPlugin = fp(function sharedPlugin (instance, options, done) {
    pluginPrefix = instance.prefix

    instance.addHook('onRequest', (request, reply, done) => {
      trace.events.push('fp:onRequest')
      done()
    })

    // Because skip-override returns the enclosing instance, this handler is
    // installed at the root (`/`) level even though the registration passes
    // `prefix: '/fp-prefix'`.
    instance.setNotFoundHandler((request, reply) => {
      trace.events.push('fp:notFound')
      reply.code(404).send('fp-root-404')
    })

    instance.get('/fp-route', (request, reply) => {
      reply.send('fp-route')
    })

    done()
  })

  app.register(sharedPlugin, { prefix: '/fp-prefix' })

  await app.ready()
  assert.strictEqual(pluginPrefix, '')

  const route = await app.inject({ method: 'GET', url: '/fp-route' })
  assert.strictEqual(route.statusCode, 200)
  assert.strictEqual(route.payload, 'fp-route')
  assert.deepStrictEqual(trace.events, ['fp:onRequest'])

  // The advertised prefixed URL was never derived: it is an unmatched request
  // handled by the fp-installed root-level not-found handler.
  trace.reset()
  const prefixedUrl = await app.inject({ method: 'GET', url: '/fp-prefix/fp-route' })
  assert.strictEqual(prefixedUrl.statusCode, 404)
  assert.strictEqual(prefixedUrl.payload, 'fp-root-404')
  assert.deepStrictEqual(trace.events, ['fp:onRequest', 'fp:notFound'])

  trace.reset()
  const anyMiss = await app.inject({ method: 'GET', url: '/totally/unknown' })
  assert.strictEqual(anyMiss.statusCode, 404)
  assert.strictEqual(anyMiss.payload, 'fp-root-404')
  assert.deepStrictEqual(trace.events, ['fp:onRequest', 'fp:notFound'])
})

test('fastify-plugin nested inside a prefixed plugin joins that scope and its own prefix option is ignored', async t => {
  const trace = createTrace()
  const app = Fastify()
  t.after(() => app.close())

  app.setNotFoundHandler((request, reply) => {
    trace.events.push('root:notFound')
    reply.code(404).send('root-nf')
  })

  let fpPrefix = null

  app.register(function scopeA (a, options, done) {
    a.addHook('onRequest', (request, reply, done) => {
      trace.events.push('a:onRequest')
      done()
    })

    a.register(fp(function nestedFp (instance, options, done) {
      fpPrefix = instance.prefix

      instance.addHook('onRequest', (request, reply, done) => {
        trace.events.push('fp:onRequest')
        done()
      })

      // Runs on A (the enclosing encapsulated instance), so it owns `/a`.
      instance.setNotFoundHandler((request, reply) => {
        trace.events.push('fp-a:notFound')
        reply.code(404).send('fp-a-404')
      })

      instance.get('/fp-route', (request, reply) => {
        reply.send('fp-route')
      })

      done()
    }), { prefix: '/ignored-fp-prefix' })

    done()
  }, { prefix: '/a' })

  await app.ready()
  assert.strictEqual(fpPrefix, '/a')

  trace.reset()
  const route = await app.inject({ method: 'GET', url: '/a/fp-route' })
  assert.strictEqual(route.statusCode, 200)
  assert.strictEqual(route.payload, 'fp-route')
  assert.deepStrictEqual(trace.events, ['a:onRequest', 'fp:onRequest'])

  trace.reset()
  const scopedMiss = await app.inject({ method: 'GET', url: '/a/missing' })
  assert.strictEqual(scopedMiss.statusCode, 404)
  assert.strictEqual(scopedMiss.payload, 'fp-a-404')
  assert.deepStrictEqual(trace.events, ['a:onRequest', 'fp:onRequest', 'fp-a:notFound'])

  trace.reset()
  const ignoredPrefixUrl = await app.inject({ method: 'GET', url: '/ignored-fp-prefix/fp-route' })
  assert.strictEqual(ignoredPrefixUrl.statusCode, 404)
  assert.strictEqual(ignoredPrefixUrl.payload, 'root-nf')
  assert.deepStrictEqual(trace.events, ['root:notFound'])

  trace.reset()
  const rootMiss = await app.inject({ method: 'GET', url: '/root-missing' })
  assert.strictEqual(rootMiss.statusCode, 404)
  assert.strictEqual(rootMiss.payload, 'root-nf')
  assert.deepStrictEqual(trace.events, ['root:notFound'])
})

test('trailing-slash and prefixTrailingSlash derivation align routes with 404 pattern ownership', async t => {
  // Case 1: the registration prefix itself ends with `/`. The child 404
  // patterns are `<prefix>/` (exact) and `<prefix>*`; the bare prefix without
  // the slash is not covered and falls through to the parent scope.
  {
    const trace = createTrace()
    const app = Fastify()
    t.after(() => app.close())

    app.setNotFoundHandler((request, reply) => {
      reply.code(404).send('root-404')
    })

    app.register(function trailingScope (a, options, done) {
      a.setNotFoundHandler((request, reply) => {
        trace.events.push('trail:notFound')
        reply.code(404).send('trail-404')
      })
      a.get('/', (request, reply) => reply.send('trail-root'))
      done()
    }, { prefix: '/trail/' })

    const bare = await app.inject({ method: 'GET', url: '/trail' })
    assert.strictEqual(bare.statusCode, 404)
    assert.strictEqual(bare.payload, 'root-404')

    const withSlash = await app.inject({ method: 'GET', url: '/trail/' })
    assert.strictEqual(withSlash.statusCode, 200)
    assert.strictEqual(withSlash.payload, 'trail-root')

    const childMiss = await app.inject({ method: 'GET', url: '/trail/extra' })
    assert.strictEqual(childMiss.statusCode, 404)
    assert.strictEqual(childMiss.payload, 'trail-404')
    assert.deepStrictEqual(trace.events, ['trail:notFound'])

    const putRoot = await app.inject({ method: 'PUT', url: '/trail/' })
    assert.strictEqual(putRoot.statusCode, 404)
    assert.strictEqual(putRoot.payload, 'trail-404')

    await app.close()
  }

  // Case 2: `prefixTrailingSlash: 'slash'` derives the `/` route as `/slash/`;
  // the bare `/slash` URL misses the router but matches the scope's exact
  // `/slash` 404 pattern.
  {
    const app = Fastify()
    t.after(() => app.close())

    app.setNotFoundHandler((request, reply) => {
      reply.code(404).send('root-404')
    })

    app.register(function slashScope (a, options, done) {
      a.setNotFoundHandler((request, reply) => {
        reply.code(404).send('slash-404')
      })
      a.get('/', { prefixTrailingSlash: 'slash' }, (request, reply) => {
        reply.send('slash-route')
      })
      done()
    }, { prefix: '/slash' })

    const bare = await app.inject({ method: 'GET', url: '/slash' })
    assert.strictEqual(bare.statusCode, 404)
    assert.strictEqual(bare.payload, 'slash-404')

    const withSlash = await app.inject({ method: 'GET', url: '/slash/' })
    assert.strictEqual(withSlash.statusCode, 200)
    assert.strictEqual(withSlash.payload, 'slash-route')

    await app.close()
  }

  // Case 3: `prefixTrailingSlash: 'no-slash'` derives the `/` route as
  // `/noslash`; the trailing-slash variant is an unmatched URL covered by the
  // scope's `/noslash/*` 404 pattern.
  {
    const app = Fastify()
    t.after(() => app.close())

    app.register(function noSlashScope (a, options, done) {
      a.setNotFoundHandler((request, reply) => {
        reply.code(404).send('noslash-404')
      })
      a.get('/', { prefixTrailingSlash: 'no-slash' }, (request, reply) => {
        reply.send('noslash-route')
      })
      done()
    }, { prefix: '/noslash' })

    const bare = await app.inject({ method: 'GET', url: '/noslash' })
    assert.strictEqual(bare.statusCode, 200)
    assert.strictEqual(bare.payload, 'noslash-route')

    const withSlash = await app.inject({ method: 'GET', url: '/noslash/' })
    assert.strictEqual(withSlash.statusCode, 404)
    assert.strictEqual(withSlash.payload, 'noslash-404')

    await app.close()
  }
})

test('an explicit wildcard route is a match and prevents the scoped not-found handler', async t => {
  const trace = createTrace()
  const app = Fastify()
  t.after(() => app.close())

  app.get('*', (request, reply) => {
    trace.events.push('root-wildcard')
    reply.send(`wild:${request.url}`)
  })

  app.register(function wildcardScope (a, options, done) {
    a.setNotFoundHandler((request, reply) => {
      trace.events.push('a:notFound')
      reply.code(404).send('a-404')
    })
    done()
  }, { prefix: '/wild-a' })

  const outer = await app.inject({ method: 'GET', url: '/anything' })
  assert.strictEqual(outer.statusCode, 200)
  assert.strictEqual(outer.payload, 'wild:/anything')

  // The wildcard at the root scope matches first: these are not route misses,
  // so the nearest-prefix 404 handler must not run.
  const underScope = await app.inject({ method: 'GET', url: '/wild-a/missing' })
  assert.strictEqual(underScope.statusCode, 200)
  assert.strictEqual(underScope.payload, 'wild:/wild-a/missing')
  assert.deepStrictEqual(trace.events, ['root-wildcard', 'root-wildcard'])
})

test('nested not-found handler receives a parsed POST body through the full lifecycle', async t => {
  const app = Fastify()
  t.after(() => app.close())

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send('root-default-ish')
  })

  app.register(function bodyScope (a, options, done) {
    a.setNotFoundHandler({
      preHandler: (request, reply, done) => {
        request.body.marker = 'seen-by-nf-prehandler'
        done()
      }
    }, (request, reply) => {
      reply.code(404).send({ handledBy: 'body-scope', body: request.body })
    })
    done()
  }, { prefix: '/body' })

  const response = await app.inject({
    method: 'POST',
    url: '/body/missing',
    payload: { hello: 'world' }
  })

  assert.strictEqual(response.statusCode, 404)
  assert.deepStrictEqual(JSON.parse(response.payload), {
    handledBy: 'body-scope',
    body: { hello: 'world', marker: 'seen-by-nf-prehandler' }
  })

  const rootResponse = await app.inject({
    method: 'POST',
    url: '/elsewhere/missing',
    payload: { hello: 'world' }
  })
  assert.strictEqual(rootResponse.statusCode, 404)
  assert.strictEqual(rootResponse.payload, 'root-default-ish')
})

test('over real HTTP sockets the nearest-scope 404 and active transfer keep the same ownership', async t => {
  const trace = createTrace()
  const app = buildThreeLevelApp(trace)
  t.after(() => app.close())

  await app.listen({ port: 0 })
  const baseUrl = getServerUrl(app)

  const scopedMiss = await fetch(`${baseUrl}/a/b/missing`)
  assert.strictEqual(scopedMiss.status, 404)
  assert.match(scopedMiss.headers.get('content-type') || '', /^text\/plain/)
  assert.strictEqual(await scopedMiss.text(), 'b-404')

  const transfer = await fetch(`${baseUrl}/a/transfer`)
  assert.strictEqual(transfer.status, 404)
  assert.strictEqual(await transfer.text(), 'a-404')

  const rootMiss = await fetch(`${baseUrl}/root-missing`)
  assert.strictEqual(rootMiss.status, 404)
  assert.strictEqual(await rootMiss.text(), 'root-404')

  const postMiss = await fetch(`${baseUrl}/a/b/missing`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ transported: true })
  })
  assert.strictEqual(postMiss.status, 404)
  assert.strictEqual(await postMiss.text(), 'b-404')
})
