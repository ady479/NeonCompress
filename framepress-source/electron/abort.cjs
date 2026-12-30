function abortable(signal, operation) {
  signal?.throwIfAborted()
  if (!signal) return operation()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    // Filesystem promises do not consistently support AbortSignal. Do not
    // make an interactive cancel wait for an outstanding native disk read.
    Promise.resolve().then(() => {
      signal.throwIfAborted()
      return operation()
    }).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort))
  })
}

module.exports = { abortable }
