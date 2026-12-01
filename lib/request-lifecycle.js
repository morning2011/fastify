'use strict'

const {
  kRequestSignal,
  kTimeoutTimer,
  kOnAbort,
  kRouteContext,
  kReplyIsError
} = require('./symbols')
const { FST_ERR_HANDLER_TIMEOUT } = require('./errors')

/**
 * Determines whether a response 'close' event represents a real client abort
 * rather than the normal end of a completed request.
 *
 * The request 'close' event cannot be used for this: once the request body has
 * been consumed the request stream is auto-destroyed, emitting 'close' while
 * the response is still being produced and even while the keep-alive socket
 * stays open. The response 'close' event fires in every terminal state, so its
 * outcome has to be classified:
 * - `writableFinished === true`: the full response was delivered — a normal
 *   completion, including keep-alive socket recycling.
 * - `writableFinished !== true`: the response ended early. When the request
 *   was aborted or the underlying socket is gone, the client disconnected.
 *
 * HTTP/2 `Http2ServerResponse` reports `writableFinished === true` even when
 * the stream was reset, so HTTP/2 aborts are covered separately through the
 * request 'aborted' event wired up in `attachAbortListeners`.
 *
 * light-my-request (used by `fastify.inject`) does not implement
 * `writableFinished`, but its fake response always ends through `end()`, so
 * `writableEnded` is the equivalent signal there.
 */
function isResponseAborted (req, res) {
  const responseFinished = res.writableFinished === true ||
    (res.isLightMyRequest === true && res.writableEnded === true)
  if (responseFinished) {
    return false
  }
  return req.aborted === true || req.socket == null || req.socket.destroyed === true
}

/**
 * Subscribes the per-request AbortController to the connection lifecycle so
 * that `request.signal` reflects whether the client is actually still
 * connected. Two complementary events are needed to cover every disconnect:
 * - the request 'aborted' event fires when the request side is terminated
 *   early (an HTTP/1 upload abort and an HTTP/2 stream reset);
 * - the response 'close' event fires when an HTTP/1 client leaves while the
 *   response is streaming, in which case the request already ended normally
 *   and `req.aborted` stays `false`.
 *
 * Normal completion never raises either abort path, so the signal stays
 * un-aborted on reusable keep-alive connections. The listeners are removed
 * once the response lifecycle ends, keeping subsequent requests independent.
 */
function attachAbortListeners (request, reply) {
  const ac = request[kRequestSignal]

  const abort = () => {
    if (!ac.signal.aborted) {
      ac.abort()
    }
    clearTimeout(request[kTimeoutTimer])
  }

  const onRequestAborted = () => abort()
  const onResponseClose = () => {
    if (isResponseAborted(request.raw, reply.raw)) {
      abort()
    }
  }

  request.raw.on('aborted', onRequestAborted)
  reply.raw.on('close', onResponseClose)
  request[kOnAbort] = { onRequestAborted, onResponseClose }
}

/**
 * Starts the handler timeout timer and the associated abort signal. This is
 * invoked immediately before the route handler runs, i.e. after the request
 * body (if any) has been fully received and parsed, so time spent uploading
 * the body does not count against the handler budget.
 */
function setupHandlerTimeout (request, reply, handlerTimeout) {
  const context = request[kRouteContext]
  const ac = new AbortController()
  request[kRequestSignal] = ac

  request[kTimeoutTimer] = setTimeout(() => {
    // If the reply has already ended (or was hijacked) the response
    // lifecycle is managed elsewhere and there is nothing left to do.
    if (reply.sent === true) {
      return
    }

    const err = new FST_ERR_HANDLER_TIMEOUT(handlerTimeout, context.config?.url)
    ac.abort(err)

    // Aborting runs any request.signal listener synchronously; if a
    // listener sent or hijacked the response, leave it intact rather than
    // destroying it, which would reset the connection.
    if (reply.sent === true) {
      return
    }

    if (reply.raw.headersSent === true) {
      // The response has already started transmitting, e.g. an active
      // stream that has written its headers/body before the timeout.
      // Sending an error response now would raise an uncaught
      // ERR_HTTP_HEADERS_SENT and terminate the process, so abort the
      // in-flight response instead.
      reply[kReplyIsError] = true
      reply.raw.destroy(err)
      return
    }

    reply[kReplyIsError] = true
    reply.send(err)
  }, handlerTimeout)

  attachAbortListeners(request, reply)
}

module.exports = {
  isResponseAborted,
  setupHandlerTimeout
}
