'use strict'

const {
  FST_ERR_REP_RESPONSE_BODY_CONSUMED
} = require('./errors')
const { kLogController } = require('./symbols')

const toString = Object.prototype.toString

function isWebResponse (payload) {
  return payload != null &&
    typeof payload === 'object' &&
    toString.call(payload) === '[object Response]'
}

function headRouteOnSendHandler (req, reply, payload, done) {
  // A Web Response carries its own status code, headers and body. Apply the
  // status code and headers to the reply so the HEAD response exposes the
  // same metadata as the corresponding GET, then release the body without
  // consuming it as business data.
  if (isWebResponse(payload)) {
    if (typeof payload.status === 'number') {
      reply.code(payload.status)
    }

    if (typeof payload.headers === 'object' && typeof payload.headers.forEach === 'function') {
      for (const [headerName, headerValue] of payload.headers) {
        reply.header(headerName, headerValue)
      }
    }

    const body = payload.body

    if (body === null) {
      done(null, null)
      return
    }

    if (payload.bodyUsed) {
      done(new FST_ERR_REP_RESPONSE_BODY_CONSUMED())
      return
    }

    // node:stream/web: cancelling tells the producer to stop emitting and
    // releases the underlying resources without reading a single chunk.
    body.cancel('Stream cancelled by HEAD route').catch((err) => {
      reply.server[kLogController].headStreamError(err, req, reply)
    })

    done(null, null)
    return
  }

  // If payload is undefined
  if (payload === undefined) {
    reply.header('content-length', '0')
    done(null, null)
    return
  }

  // node:stream
  if (typeof payload.resume === 'function') {
    payload.on('error', (err) => {
      reply.server[kLogController].headStreamError(err, req, reply)
    })
    payload.resume()
    done(null, null)
    return
  }

  // node:stream/web
  if (typeof payload.getReader === 'function') {
    payload.cancel('Stream cancelled by HEAD route').catch((err) => {
      reply.server[kLogController].headStreamError(err, req, reply)
    })
    done(null, null)
    return
  }

  const size = '' + Buffer.byteLength(payload)

  reply.header('content-length', size)

  done(null, null)
}

function parseHeadOnSendHandlers (onSendHandlers) {
  if (onSendHandlers == null) return headRouteOnSendHandler
  return Array.isArray(onSendHandlers)
    ? [...onSendHandlers, headRouteOnSendHandler]
    : [onSendHandlers, headRouteOnSendHandler]
}

module.exports = {
  parseHeadOnSendHandlers
}
