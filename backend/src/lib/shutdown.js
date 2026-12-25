// Graceful shutdown: stop accepting connections, let in-flight requests finish, then run closers (db, flush), all under a deadline.

/** @type {WeakMap<object, Promise<{ clean: boolean }>>} one shutdown per server, however many signals arrive */
const started = new WeakMap();

/**
 * @param {{ server: import('node:http').Server, closers?: Array<() => Promise<unknown>>, timeoutMs?: number }} opts
 * @returns {Promise<{ clean: boolean }>} clean=false when the deadline forced the exit
 */
export function gracefulShutdown({ server, closers = [], timeoutMs = 10000 }) {
  const existing = started.get(server);
  if (existing) return existing;
  const run = (async () => {
    let clean = true;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    const drained = new Promise((resolve) => {
      server.close(() => resolve(undefined));
      // Keep-alive sockets become idle only after their last response, so sweep until the server reports closed.
      const sweep = setInterval(() => server.closeIdleConnections(), 25);
      // Stryker disable next-line CallExpression: only stops an idle timer from holding the event loop open; the 'close' listener below
      // clears it, so no in-process test can tell
      sweep.unref();
      server.once('close', () => clearInterval(sweep));
    });
    const timedOut = await Promise.race([drained.then(() => false), deadline.then(() => true)]);
    if (timedOut) {
      clean = false;
      server.closeAllConnections(); // the deadline passed: cut what is still open
    }
    for (const close of closers) {
      try {
        await Promise.race([close(), deadline.then(() => Promise.reject(new Error()))]);
      } catch {
        clean = false;
      }
    }
    clearTimeout(timer);
    return { clean };
  })();
  started.set(server, run);
  return run;
}
