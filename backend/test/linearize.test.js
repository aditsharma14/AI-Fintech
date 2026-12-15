import { describe, it, expect } from 'vitest';
import { linearizable } from './helpers/linearize.js';

/** A register: write(v) sets, read(v) must see the current value. */
const step = (/** @type {number} */ s, /** @type {any} */ op) => {
  if (op.kind === 'write') return op.value;
  return op.value === s ? s : null;
};
const run = (/** @type {any[]} */ ops) => linearizable(ops, 0, step, String);

describe('linearizability checker', () => {
  it('accepts a read that overlaps a write and sees either value', () => {
    const w = { id: 'w', kind: 'write', value: 1, start: 0, end: 10 };
    expect(run([w, { id: 'r', kind: 'read', value: 1, start: 5, end: 6 }])).toBe(true);
    expect(run([w, { id: 'r', kind: 'read', value: 0, start: 5, end: 6 }])).toBe(true);
  });
  it('rejects a read that starts after the write finished but sees the old value', () => {
    const w = { id: 'w', kind: 'write', value: 1, start: 0, end: 4 };
    expect(run([w, { id: 'r', kind: 'read', value: 0, start: 5, end: 6 }])).toBe(false);
  });
  it('rejects two reads that disagree about the order of writes', () => {
    const ops = [
      { id: 'w1', kind: 'write', value: 1, start: 0, end: 20 },
      { id: 'w2', kind: 'write', value: 2, start: 0, end: 20 },
      { id: 'r1', kind: 'read', value: 2, start: 1, end: 2 },
      { id: 'r2', kind: 'read', value: 1, start: 3, end: 4 },
      { id: 'r3', kind: 'read', value: 2, start: 5, end: 6 },
    ];
    expect(run(ops)).toBe(false);
  });
});
