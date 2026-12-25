import { describe, it, expect } from 'vitest';
import { belowFloor, inScope, scores } from '../../scripts/check-mutation-scores.mjs';

/** @param {string[]} statuses */
const file = (statuses) => ({ mutants: statuses.map((status) => ({ status })) });

describe('mutation score floor', () => {
  it('counts killed and timed-out as detected, ignores ignored and compile errors', () => {
    const r = {
      files: { 'a.js': file(['Killed', 'Timeout', 'Survived', 'Ignored', 'CompileError']) },
    };
    expect(scores(r)[0].score).toBeCloseTo(66.67, 1);
    expect(scores(r)[0].counted).toBe(3);
  });
  it('counts a mutant with no coverage against the file', () => {
    expect(scores({ files: { 'a.js': file(['Killed', 'NoCoverage']) } })[0].score).toBe(50);
  });
  it('names each file under the floor, and passes exactly 90', () => {
    const nine = Array(9).fill('Killed');
    const r = {
      files: {
        'ok.js': file([...nine, 'Survived']),
        'low.js': file([...nine, 'Survived', 'Survived']),
      },
    };
    const bad = belowFloor(r);
    expect(bad).toHaveLength(1);
    expect(bad[0]).toContain('low.js');
  });
  it('a file with no countable mutants does not fail', () => {
    expect(belowFloor({ files: { 'x.js': file(['Ignored']) } })).toEqual([]);
  });
  it('ignores a file the config no longer mutates, and still fails one it does', () => {
    const r = { files: { 'old.js': file(['Survived']), 'new.js': file(['Survived']) } };
    expect(belowFloor(inScope(r, ['new.js']))).toHaveLength(1);
    expect(belowFloor(inScope(r, ['new.js']))[0]).toContain('new.js');
    expect(belowFloor(inScope(r, []))).toEqual([]);
  });
});
