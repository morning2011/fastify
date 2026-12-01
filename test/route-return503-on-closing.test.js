'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')

const Fastify = require('..')
const { kState } = require('../lib/symbols')

const HOST = '127.0.0.1'
const CLOSING_TIMEOUT_MS = 5000

function wait (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitForClosing (fastify) {
  const deadline = Date.now() + CLOSING_TIMEOUT_MS
  while (fastify[kState].closing !== true) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for the Fastify instance to enter the closing state')
    }
    await new Promise(resolve => setImmediate(resolve))
  }
}

/**
 * Parse one HTTP/1.1 message starting at `offset` in `buffer`.
 * When `bodyExpected` is false (e.g. a HEAD response) only the headers are
 * consumed. Returns null when the message is not fully buffered yet.
 */
function parseMessage (buffer, offset, bodyExpected) {
  const headerEnd = buffer.indexOf('\r\n\r\n', offset)
  if (headerEnd === -1) return null

  const headerBlock = buffer.slice(offset, headerEnd).toString('utf8')
  const [statusLine, ...headerLines] = headerBlock.split('\r\n')
  const statusCode = Number(statusLine.split(' ')[1])
  const headers = {}
  for (const line of headerLines) {
    const colon = line.indexOf(':')
    if (colon === -1) continue
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
  }

  const bodyStart = headerEnd + 4
  const contentLength = Number(headers['content-length'] ?? 0)
  if (bodyExpected && buffer.length < bodyStart + contentLength) return null

  const body = bodyExpected
    ? buffer.slice(bodyStart, bodyStart + contentLength).toString('utf8')
    : ''

  return {
    statusCode,
    headers,
    body,
    nextOffset: bodyExpected ? bodyStart + contentLength : bodyStart
  }
}

/**
 * Drive requests through the real HTTP server while the instance is closing.
 *
 * Node.js 24 reaps idle keep-alive sockets when `server.close()` runs, so
 * each target gets its own socket that first sends a request to `/__anchor`;
 * the anchor handler stays in flight on a shared gate, keeping the connection
 * active across the shutdown start. Once the instance is flagged closing, the
 * target request is pipelined on the same socket. HTTP/1.1 delivers the
 * responses in request order (anchor first, target second); releasing the
 * anchor gate flushes both, and the target response is parsed from the buffer.
 *
 * `setup(fastify)` registers all application routes and hooks. `targets` is a
 * list of `{ path, method }`; the resolved `results` mirror that order with
 * the parsed target response.
 */
async function runClosingScenario ({ setup, targets, factoryOptions = {} }) {
  const fastify = Fastify({ forceCloseConnections: false, ...factoryOptions })

  let releaseAnchors
  const anchorGate = new Promise(resolve => { releaseAnchors = resolve })
  let anchorStarted = 0
  let anchorsReadyResolve
  const anchorsReady = new Promise(resolve => { anchorsReadyResolve = resolve })

  fastify.get('/__anchor', async () => {
    anchorStarted += 1
    if (anchorStarted === targets.length) anchorsReadyResolve()
    await anchorGate
    return { anchor: true }
  })

  await setup(fastify)
  await fastify.listen({ port: 0, host: HOST })
  const port = fastify.server.address().port

  const sockets = []
  const collectors = []
  let closePromise
  let closeWaitMs = -1

  try {
    for (const target of targets) {
      const socket = net.createConnection({ port, host: HOST })
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve)
        socket.once('error', reject)
      })

      const collector = { target, raw: Buffer.alloc(0), closed: false }
      socket.on('data', chunk => {
        collector.raw = Buffer.concat([collector.raw, chunk])
      })
      socket.on('close', () => { collector.closed = true })
      socket.on('error', () => { /* the scenario drives teardown */ })

      // The anchor request occupies the first pipelining slot.
      socket.write('GET /__anchor HTTP/1.1\r\nHost: localhost\r\n\r\n')
      sockets.push(socket)
      collectors.push(collector)
    }

    await anchorsReady

    const closeStartedAt = Date.now()
    closePromise = fastify.close()
    await waitForClosing(fastify)
    // Let the onClose hook reach server.close(); active anchor sockets survive.
    await wait(50)

    for (let i = 0; i < targets.length; i += 1) {
      const method = targets[i].method || 'GET'
      sockets[i].write(
        `${method} ${targets[i].path} HTTP/1.1\r\n` +
        'Host: localhost\r\n' +
        'Connection: keep-alive\r\n\r\n'
      )
    }

    // Allow the pipelined target requests to be parsed and pass the closing
    // decision before the anchor responses are released.
    await wait(200)
    releaseAnchors()

    const deadline = Date.now() + CLOSING_TIMEOUT_MS
    while (collectors.some(collector => !collector.closed) && Date.now() < deadline) {
      await wait(20)
    }

    const results = targets.map((target, i) => {
      const raw = collectors[i].raw
      const anchor = parseMessage(raw, 0, true)
      assert.ok(anchor, `anchor response missing for ${target.path}; raw: ${raw.toString('utf8').slice(0, 300)}`)
      const isHead = (target.method || 'GET') === 'HEAD'
      const targetResponse = parseMessage(raw, anchor.nextOffset, !isHead)
      assert.ok(targetResponse, `target response missing for ${target.method || 'GET'} ${target.path}; raw: ${raw.toString('utf8').slice(0, 300)}`)
      return targetResponse
    })

    // Every closing-phase response carries Connection: close (HTTP/1.1),
    // including routes exempted from the 503 short-circuit.
    for (const result of results) {
      assert.match(result.headers.connection || '', /close/i)
    }

    for (const socket of sockets) socket.destroy()
    const closeSettled = await settleWithin(closePromise, CLOSING_TIMEOUT_MS)
    closeWaitMs = Date.now() - closeStartedAt
    assert.ok(closeSettled, `fastify.close() did not settle within ${CLOSING_TIMEOUT_MS}ms for targets ${targets.map(t => t.path).join(', ')}`)

    return { results, closeWaitMs }
  } finally {
    releaseAnchors?.()
    for (const socket of sockets) socket.destroy()
    if (closePromise) {
      await settleWithin(closePromise.catch(() => {}), 1000)
    } else {
      await fastify.close().catch(() => {})
    }
  }
}

function settleWithin (promise, timeoutMs) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs)
    promise.then(
      () => { clearTimeout(timer); resolve(true) },
      () => { clearTimeout(timer); resolve(false) }
    )
  })
}

test('route option return503OnClosing:false exempts health probes and callbacks during drain while other routes are shed', async () => {
  const events = []
  const { results, closeWaitMs } = await runClosingScenario({
    setup: async (fastify) => {
      fastify.addHook('preClose', async () => { events.push('preClose') })
      fastify.addHook('onClose', async () => { events.push('onClose') })

      fastify.get('/health', { return503OnClosing: false }, async () => {
        return { status: 'ok' }
      })
      fastify.post('/callbacks/payment', { return503OnClosing: false }, async () => {
        return { received: true }
      })
      fastify.get('/things', async () => {
        return { things: [] }
      })
    },
    targets: [
      { path: '/health' },
      { path: '/callbacks/payment', method: 'POST' },
      { path: '/things' },
      { path: '/not-declared' }
    ]
  })

  assert.equal(results[0].statusCode, 200)
  assert.match(results[0].body, /"status":"ok"/)

  assert.equal(results[1].statusCode, 200)
  assert.match(results[1].body, /"received":true/)

  assert.equal(results[2].statusCode, 503)
  assert.equal(results[2].headers['content-type'], 'application/json')
  assert.match(results[2].body, /"statusCode":503/)

  // Unmatched requests have no route declaration: they inherit the instance
  // switch (default true) and are shed by the same fast path.
  assert.equal(results[3].statusCode, 503)
  assert.match(results[3].body, /Service Unavailable/)

  // Shutdown hooks still run on the original timeline and close settles.
  assert.ok(events.includes('preClose'))
  assert.ok(events.includes('onClose'))
  assert.ok(closeWaitMs < CLOSING_TIMEOUT_MS)
})

test('route-level return503OnClosing:true sheds a route even when the instance switch is false; unmatched requests follow the instance switch', async () => {
  const { results } = await runClosingScenario({
    factoryOptions: { return503OnClosing: false },
    setup: (fastify) => {
      fastify.get('/normal', async () => ({ ok: true }))
      fastify.get('/shed', { return503OnClosing: true }, async () => ({ should: 'never be sent' }))
    },
    targets: [
      { path: '/normal' },
      { path: '/shed' },
      { path: '/missing-route' }
    ]
  })

  // Instance switch false: declared routes are processed normally...
  assert.equal(results[0].statusCode, 200)
  assert.match(results[0].body, /"ok":true/)

  // ...but an explicit route-level true overrides it and sheds this route.
  assert.equal(results[1].statusCode, 503)
  assert.match(results[1].body, /"statusCode":503/)

  // Unmatched requests inherit the instance switch false and reach the 404
  // handler instead of the 503 fast path.
  assert.equal(results[2].statusCode, 404)
  assert.match(results[2].body, /Route GET:\/missing-route not found/)
})

test('the route declaration keeps its meaning inside encapsulated plugins with a prefix and on generated HEAD routes', async () => {
  const { results } = await runClosingScenario({
    setup: async (fastify) => {
      await fastify.register(async (app) => {
        app.get('/health', { return503OnClosing: false }, async () => ({ health: 'ok' }))
        app.post('/callback', { return503OnClosing: false }, async () => ({ received: true }))
        // exposeHeadRoutes defaults to true: a HEAD sibling is generated and
        // must inherit the route option (undefined -> instance default true).
        app.get('/items', async () => ({ items: [1, 2] }))
      }, { prefix: '/api' })
    },
    targets: [
      { path: '/api/health' },
      { path: '/api/health', method: 'HEAD' },
      { path: '/api/callback', method: 'POST' },
      { path: '/api/items' },
      { path: '/api/items', method: 'HEAD' }
    ]
  })

  // Exempt routes inside the encapsulated, prefixed plugin keep serving.
  assert.equal(results[0].statusCode, 200)
  assert.match(results[0].body, /"health":"ok"/)

  // The auto-generated HEAD sibling of the exempt GET inherits the exemption.
  assert.equal(results[1].statusCode, 200)

  assert.equal(results[2].statusCode, 200)
  assert.match(results[2].body, /"received":true/)

  // The plain GET and its generated HEAD both inherit the instance default.
  assert.equal(results[3].statusCode, 503)
  assert.equal(results[4].statusCode, 503)
})

test('an exempt route with a slow handler does not make close wait beyond the normal in-flight drain', async () => {
  const startedAt = Date.now()
  const { results, closeWaitMs } = await runClosingScenario({
    setup: (fastify) => {
      fastify.get('/slow-health', { return503OnClosing: false }, async () => {
        await wait(250)
        return { slow: true }
      })
    },
    targets: [
      { path: '/slow-health' }
    ]
  })

  assert.equal(results[0].statusCode, 200)
  assert.match(results[0].body, /"slow":true/)
  // The scenario releases the anchor after 200ms; the slow handler adds 250ms.
  // Closing must still settle promptly once the in-flight response is done.
  assert.ok(Date.now() - startedAt < CLOSING_TIMEOUT_MS * 2)
  assert.ok(closeWaitMs < CLOSING_TIMEOUT_MS)
})
