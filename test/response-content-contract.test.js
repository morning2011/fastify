'use strict'

const { test } = require('node:test')
const Fastify = require('..')
const { getSchemaSerializer } = require('../lib/schemas')
const { kSchemaResponse } = require('../lib/symbols')

/**
 * Response contract tests for status-code and media-type selection.
 *
 * The public contract is documented in
 * `docs/Reference/Validation-and-Serialization.md`:
 *
 *  - Response schemas are selected by status code with the priority
 *    exact code (`200`) > status class (`2xx`/`4xx`) > `default`.
 *  - A status declaration may nest per-media-type schemas under `content`;
 *    the response `Content-Type` is matched against those keys, then the
 *    wildcard media type (star-slash-star).
 *  - When the media type is not declared and no wildcard catch-all exists,
 *    route serialization fails closed with
 *    `FST_ERR_MISSING_CONTENTTYPE_SERIALIZATION_FN` and a `500` response.
 *
 * Every priority level below declares its own marker field so the winning
 * declaration is identifiable from the serialized body: fast-json-stringify
 * only emits declared properties, so markers from losing levels and
 * undeclared payload fields are filtered out.
 */

const MARKERS = {
  exact200: 'EXACT_200',
  exact400: 'EXACT_400',
  category2xx: 'CATEGORY_2XX',
  category4xx: 'CATEGORY_4XX',
  defaultLevel: 'DEFAULT_LEVEL'
}

const HIDDEN_FIELD = 'UNDECLARED_CONTRACT_FIELD'

function jsonContent (schema) {
  return { 'application/json': { schema } }
}

function markerSchema (marker) {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      [marker]: { type: 'string' },
      statusCode: { type: 'number' },
      error: { type: 'string' },
      message: { type: 'string' }
    }
  }
}

// All three selection levels coexist in one contract, each as a per-media
// type `content` map. Error-status levels (`400`, `4xx`) are declared as
// well so the same priority chain can be exercised through the error
// pipeline.
const priorityContract = {
  200: { content: jsonContent(markerSchema('exact200')) },
  400: { content: jsonContent(markerSchema('exact400')) },
  '2xx': { content: jsonContent(markerSchema('category2xx')) },
  '4xx': { content: jsonContent(markerSchema('category4xx')) },
  default: { content: jsonContent(markerSchema('defaultLevel')) }
}

function buildPriorityApp () {
  const app = Fastify()

  app.get('/contract', { schema: { response: priorityContract } }, async (req, reply) => {
    const payload = { ...MARKERS, secret: HIDDEN_FIELD }

    switch (req.query.case) {
      case 'ok200':
        return payload

      case 'created201':
        reply.code(201)
        return payload

      case 'error400': {
        const error = new Error('exact-400-message')
        error.statusCode = 400
        Object.assign(error, MARKERS, { secret: HIDDEN_FIELD })
        throw error
      }

      case 'error404': {
        const error = new Error('category-4xx-message')
        error.statusCode = 404
        Object.assign(error, MARKERS, { secret: HIDDEN_FIELD })
        throw error
      }

      case 'error500': {
        const error = new Error('default-message')
        error.statusCode = 500
        Object.assign(error, MARKERS, { secret: HIDDEN_FIELD })
        throw error
      }

      default:
        reply.code(404)
        return { message: 'unknown contract case' }
    }
  })

  return app
}

test('priority: exact 200 content declaration wins over 2xx and default on a normal response', async t => {
  const app = buildPriorityApp()

  const res = await app.inject({ method: 'GET', url: '/contract?case=ok200' })

  t.assert.strictEqual(res.statusCode, 200)
  t.assert.match(res.headers['content-type'], /^application\/json/)
  // Only the exact `200` schema's marker survives; every other level's marker
  // and the undeclared `secret` field are filtered by the serializer.
  t.assert.deepStrictEqual(res.json(), { exact200: MARKERS.exact200 })
  t.assert.doesNotMatch(
    res.body,
    /EXACT_400|CATEGORY_2XX|CATEGORY_4XX|DEFAULT_LEVEL|UNDECLARED_CONTRACT_FIELD/
  )

  await app.close()
})

test('priority: 2xx class declaration wins for 201 when no exact 201 declaration exists', async t => {
  const app = buildPriorityApp()

  const res = await app.inject({ method: 'GET', url: '/contract?case=created201' })

  t.assert.strictEqual(res.statusCode, 201)
  // `201` has no exact key, so the `2xx` class (above `default`) is selected.
  t.assert.deepStrictEqual(res.json(), { category2xx: MARKERS.category2xx })
  t.assert.doesNotMatch(
    res.body,
    /EXACT_200|EXACT_400|CATEGORY_4XX|DEFAULT_LEVEL|UNDECLARED_CONTRACT_FIELD/
  )

  await app.close()
})

test('priority: exact 400 declaration filters a thrown error response ahead of 4xx and default', async t => {
  const app = buildPriorityApp()

  const res = await app.inject({ method: 'GET', url: '/contract?case=error400' })

  t.assert.strictEqual(res.statusCode, 400)
  // The default error pipeline feeds the route schema a synthetic error
  // object carrying `statusCode`/`error`/`message`; the exact `400` content
  // schema shapes it and keeps only its own marker.
  t.assert.deepStrictEqual(res.json(), {
    exact400: MARKERS.exact400,
    statusCode: 400,
    error: 'Bad Request',
    message: 'exact-400-message'
  })
  t.assert.doesNotMatch(
    res.body,
    /EXACT_200|CATEGORY_2XX|CATEGORY_4XX|DEFAULT_LEVEL|UNDECLARED_CONTRACT_FIELD/
  )

  await app.close()
})

test('priority: 4xx class declaration filters a thrown 404 when no exact 404 exists', async t => {
  const app = buildPriorityApp()

  const res = await app.inject({ method: 'GET', url: '/contract?case=error404' })

  t.assert.strictEqual(res.statusCode, 404)
  t.assert.deepStrictEqual(res.json(), {
    category4xx: MARKERS.category4xx,
    statusCode: 404,
    error: 'Not Found',
    message: 'category-4xx-message'
  })
  t.assert.doesNotMatch(
    res.body,
    /EXACT_200|EXACT_400|CATEGORY_2XX|DEFAULT_LEVEL|UNDECLARED_CONTRACT_FIELD/
  )

  await app.close()
})

test('priority: default declaration filters a thrown 500 when no exact or class match exists', async t => {
  const app = buildPriorityApp()

  const res = await app.inject({ method: 'GET', url: '/contract?case=error500' })

  t.assert.strictEqual(res.statusCode, 500)
  // The lowest-priority `default` content map is the only declaration that
  // matches status 500 and media type application/json.
  t.assert.deepStrictEqual(res.json(), {
    defaultLevel: MARKERS.defaultLevel,
    statusCode: 500,
    error: 'Internal Server Error',
    message: 'default-message'
  })
  t.assert.doesNotMatch(
    res.body,
    /EXACT_200|EXACT_400|CATEGORY_2XX|CATEGORY_4XX|UNDECLARED_CONTRACT_FIELD/
  )

  await app.close()
})

test('media type: the matching content map filters the same status code differently per media type', async t => {
  const app = Fastify()

  app.get('/media', {
    schema: {
      response: {
        200: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  jsonField: { type: 'string' },
                  shared: { type: 'string' }
                }
              }
            },
            'application/vnd.contract+json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  vendorField: { type: 'string' },
                  shared: { type: 'string' }
                }
              }
            }
          }
        }
      }
    }
  }, async (req, reply) => {
    if (req.query.vendor === '1') {
      reply.type('application/vnd.contract+json')
    }
    return {
      jsonField: 'JSON_VALUE',
      vendorField: 'VENDOR_VALUE',
      shared: 'SHARED_VALUE',
      secret: HIDDEN_FIELD
    }
  })

  const jsonRes = await app.inject({ method: 'GET', url: '/media' })
  t.assert.strictEqual(jsonRes.statusCode, 200)
  t.assert.match(jsonRes.headers['content-type'], /^application\/json(?:;|$)/)
  t.assert.deepStrictEqual(jsonRes.json(), { jsonField: 'JSON_VALUE', shared: 'SHARED_VALUE' })
  t.assert.doesNotMatch(jsonRes.body, /VENDOR_VALUE|UNDECLARED_CONTRACT_FIELD/)

  const vendorRes = await app.inject({ method: 'GET', url: '/media?vendor=1' })
  t.assert.strictEqual(vendorRes.statusCode, 200)
  t.assert.match(vendorRes.headers['content-type'], /^application\/vnd\.contract\+json(?:;|$)/)
  t.assert.deepStrictEqual(vendorRes.json(), { vendorField: 'VENDOR_VALUE', shared: 'SHARED_VALUE' })
  t.assert.doesNotMatch(vendorRes.body, /JSON_VALUE|UNDECLARED_CONTRACT_FIELD/)

  await app.close()
})

test('media mismatch (normal response): fails closed with FST_ERR_MISSING_CONTENTTYPE_SERIALIZATION_FN and leaks no payload', async t => {
  const app = Fastify()

  app.get('/contract', {
    schema: {
      response: {
        200: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { name: { type: 'string' } }
              }
            }
          }
        }
      }
    }
  }, async (req, reply) => {
    // The handler answers with a media type the route contract does not declare.
    reply.header('content-type', 'application/hal+json')
    return { name: 'alice', password: 'SUPER_SECRET_PAYLOAD_VALUE' }
  })

  const res = await app.inject({ method: 'GET', url: '/contract' })

  // Public contract (Validation-and-Serialization.md): mismatch without `*/*`
  // fails closed and the framework replies with `500` instead of bypassing
  // the schema via JSON.stringify.
  t.assert.strictEqual(res.statusCode, 500)
  t.assert.match(res.headers['content-type'], /^application\/json/)
  // The failure is exposed through the documented default error envelope,
  // including the exact `status:mediaType` contract key that could not be
  // resolved.
  t.assert.deepStrictEqual(res.json(), {
    statusCode: 500,
    code: 'FST_ERR_MISSING_CONTENTTYPE_SERIALIZATION_FN',
    error: 'Internal Server Error',
    message: 'Missing serialization function. Key "200:application/hal+json"'
  })
  // The original payload never reached serialization: its sensitive field and
  // the declared schema field are absent from the error response.
  t.assert.strictEqual(res.json().password, undefined)
  t.assert.strictEqual(res.json().name, undefined)
  t.assert.doesNotMatch(res.body, /SUPER_SECRET_PAYLOAD_VALUE/)

  await app.close()
})

test('media mismatch (error response): the framework discloses the fallback error envelope, not the declared content contract', async t => {
  const app = Fastify()

  // The route contracts only `application/problem+json` (with a `title`
  // field). The default error pipeline answers `application/json` and the
  // contract has neither that key nor a `*/*` catch-all.
  app.get('/problem', {
    schema: {
      response: {
        default: {
          content: {
            'application/problem+json': {
              schema: {
                type: 'object',
                properties: { title: { type: 'string' } }
              }
            }
          }
        }
      }
    }
  }, async () => {
    const error = new Error('reported failure detail: INTERNAL_TOKEN_VALUE')
    error.statusCode = 500
    throw error
  })

  const res = await app.inject({ method: 'GET', url: '/problem' })
  const body = res.json()

  // Reveal the framework's actual disposition on the error path: the error
  // handler resolves the serializer in non-fail-closed mode and falls back to
  // the public default error serializer (`lib/error-serializer.js`). This
  // pins the observable behavior; it is not an assertion that the fallback
  // envelope satisfies the route's per-media-type contract.
  t.assert.strictEqual(res.statusCode, 500)
  t.assert.strictEqual(res.headers['content-type'], 'application/json; charset=utf-8')
  t.assert.deepStrictEqual(body, {
    statusCode: 500,
    error: 'Internal Server Error',
    message: 'reported failure detail: INTERNAL_TOKEN_VALUE'
  })

  // The route's declared `application/problem+json` contract was not applied
  // to this error response: its media type is not the negotiated one, its
  // schema marker is absent, and the fail-closed error code from the
  // documented contract is not surfaced.
  t.assert.doesNotMatch(res.headers['content-type'], /problem\+json/)
  t.assert.strictEqual(body.title, undefined)
  t.assert.strictEqual(body.code, undefined)

  // Exposable content: the default error contract includes the thrown
  // `message` (documented in the Error Handling section), so the internal
  // detail attached to the error is visible to the client.
  t.assert.match(res.body, /reported failure detail: INTERNAL_TOKEN_VALUE/)

  // Contract gap pinned by this characterization: the fail-closed rule
  // documented for content maps is enforced by route serialization
  // (failClosed: true) but the error handler calls the selector without
  // failClosed and silently falls back to the default error envelope.
  await app.close()
})

test('getSchemaSerializer: exact > status class > default for plain response schemas', t => {
  const exact = () => 'exact-200'
  const category = () => 'class-2xx'
  const fallback = () => 'default'
  const context = {
    [kSchemaResponse]: {
      200: exact,
      '2xx': category,
      default: fallback
    }
  }

  t.assert.strictEqual(getSchemaSerializer(context, 200), exact)
  t.assert.strictEqual(getSchemaSerializer(context, 201), category)
  t.assert.strictEqual(getSchemaSerializer(context, 404), fallback)
})

test('getSchemaSerializer: content maps follow the same status priority and match media type then */*', t => {
  const exactJson = () => 'exact-json'
  const categoryJson = () => 'category-json'
  const defaultJson = () => 'default-json'
  const defaultCatchAll = () => 'default-catch-all'
  const context = {
    [kSchemaResponse]: {
      200: { 'application/json': exactJson },
      '2xx': { 'application/json': categoryJson },
      default: {
        'application/json': defaultJson,
        '*/*': defaultCatchAll
      }
    }
  }

  t.assert.strictEqual(getSchemaSerializer(context, 200, 'application/json'), exactJson)
  // Parameters (charset) are stripped before media-type lookup.
  t.assert.strictEqual(
    getSchemaSerializer(context, 201, 'application/json; charset=utf-8'),
    categoryJson
  )
  t.assert.strictEqual(getSchemaSerializer(context, 500, 'application/json'), defaultJson)

  // Media fallback (`*/*`) is scoped to the selected status declaration: the
  // exact `200` map has no `*/*`, so the `default` catch-all is not consulted
  // once the `200` status key was selected.
  t.assert.strictEqual(
    getSchemaSerializer(context, 200, 'application/hal+json'),
    false
  )

  const catchAllContext = {
    [kSchemaResponse]: {
      200: { '*/*': defaultCatchAll }
    }
  }
  t.assert.strictEqual(
    getSchemaSerializer(catchAllContext, 200, 'application/hal+json'),
    defaultCatchAll
  )
})

test('getSchemaSerializer: failClosed throws the contract error; error-handler mode returns false', t => {
  const jsonSerializer = () => 'json'
  const context = {
    [kSchemaResponse]: {
      200: { 'application/json': jsonSerializer }
    }
  }

  t.assert.strictEqual(
    getSchemaSerializer(context, 200, 'application/json', { failClosed: true }),
    jsonSerializer
  )

  t.assert.throws(
    () => getSchemaSerializer(context, 200, 'application/hal+json', { failClosed: true }),
    err => err.code === 'FST_ERR_MISSING_CONTENTTYPE_SERIALIZATION_FN' &&
      err.message === 'Missing serialization function. Key "200:application/hal+json"'
  )

  // The error handler invokes the selector without `failClosed`; a missing
  // media match resolves to `false`, which triggers the default error
  // serializer in `fallbackErrorHandler`.
  t.assert.strictEqual(
    getSchemaSerializer(
      { [kSchemaResponse]: { default: { 'application/problem+json': () => 'problem' } } },
      500,
      'application/json'
    ),
    false
  )
})
