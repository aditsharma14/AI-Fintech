// Job scheduler for the worker: no overlap per job, errors never escape, and stop() drains the running jobs before exit.

/**
 * @param
 *   {{ onError: (name: string, err: unknown) => void, wrap?: <T>(job: () => Promise<T>) => Promise<T>,
 *     onTick?: () => Promise<unknown> | void }}
 *   opts
 */
export function createScheduler({ onError, wrap = (job) => job(), onTick }) {
  /** @type {Set<ReturnType<typeof setInterval>>} */
  const timers = new Set();
  /** @type {Set<Promise<void>>} */
  const running = new Set();
  let stopped = false;

  /** @param {string} name @param {() => Promise<unknown>} job @param {number} everyMs */
  function every(name, job, everyMs) {
    let busy = false;
    const timer = setInterval(() => {
      if (busy || stopped) return;
      busy = true;
      const p = (async () => {
        try {
          await wrap(job);
        } catch (err) {
          onError(name, err);
        } finally {
          busy = false;
          await Promise.resolve(onTick?.()).catch(() => {});
        }
      })();
      running.add(p);
      p.finally(() => running.delete(p));
    }, everyMs);
    timers.add(timer);
  }

  /** @param {number} [timeoutMs] @returns {Promise<{ drained: boolean }>} */
  async function stop(timeoutMs = 10000) {
    stopped = true;
    for (const t of timers) clearInterval(t);
    timers.clear();
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const limit = new Promise((r) => {
      timer = setTimeout(() => r(false), timeoutMs);
    });
    const drained = await Promise.race([Promise.allSettled([...running]).then(() => true), limit]);
    clearTimeout(timer);
    return { drained };
  }

  return { every, stop, inFlight: () => running.size };
}
