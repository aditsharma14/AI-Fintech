// A small linearizability checker (Wing & Gong search with memoisation) for one payment's history.
// Operations carry real-time intervals; a history is linearizable when the operations can be put in one order that
// (a) never puts an operation before another that finished before it started and (b) is accepted by the sequential model.

/** @typedef {{ id: string, start: number, end: number }} Interval */

/**
 * @template S
 * @param {Array<Interval & Record<string, unknown>>} ops
 * @param {S} initial
 * @param {(state: S, op: any) => S | null} step the sequential spec: the next state, or null when the op's observed result is impossible here
 * @param {(state: S) => string} key
 * @returns {boolean}
 */
export function linearizable(ops, initial, step, key) {
  const seen = new Set();
  /** @param {Set<number>} done @param {S} state @returns {boolean} */
  function search(done, state) {
    if (done.size === ops.length) return true;
    const memo = `${[...done].sort().join(',')}|${key(state)}`;
    if (seen.has(memo)) return false;
    seen.add(memo);
    for (let i = 0; i < ops.length; i++) {
      if (done.has(i)) continue;
      // i may go next only if no other pending op finished before i started.
      const blocked = ops.some((o, j) => j !== i && !done.has(j) && o.end < ops[i].start);
      if (blocked) continue;
      const next = step(state, ops[i]);
      if (next === null) continue;
      if (search(new Set([...done, i]), next)) return true;
    }
    return false;
  }
  return search(new Set(), initial);
}
