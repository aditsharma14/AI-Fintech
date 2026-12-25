// One form submission, one request: a click while one is running is dropped, and a retry of the same thing carries the same
// Idempotency-Key.
import { useMemo, useRef } from 'react';

/**
 * Held by a form for its lifetime. `start()` is synchronous (a second click in the same moment is refused before any state has updated),
 * `keyFor(payload)` gives the key for what is being sent (the same while the person resubmits the same thing, a new one when it changed),
 * and `finish(ok)` ends the submission; after a success the next one gets a new key.
 */
export function useSubmission() {
  const state = useRef({
    busy: false,
    key: crypto.randomUUID(),
    body: /** @type {string | null} */ (null),
  });
  return useMemo(
    () => ({
      /** @returns {boolean} false when a submission is already running */
      start() {
        if (state.current.busy) return false;
        state.current.busy = true;
        return true;
      },
      /** @param {unknown} payload */
      keyFor(payload) {
        const body = JSON.stringify(payload ?? null);
        if (state.current.body !== null && state.current.body !== body)
          state.current.key = crypto.randomUUID();
        state.current.body = body;
        return state.current.key;
      },
      /** @param {boolean} ok */
      finish(ok) {
        state.current.busy = false;
        if (ok) state.current = { busy: false, key: crypto.randomUUID(), body: null };
      },
    }),
    [],
  );
}
