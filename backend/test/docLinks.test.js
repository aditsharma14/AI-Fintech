import { describe, expect, it } from 'vitest';
import { problemsIn } from '../../scripts/check-doc-links.mjs';

describe('doc link checker', () => {
  it('accepts a real file and a line inside it', () => {
    expect(
      problemsIn('docs/x.md', '[a](../backend/package.json) [b](../backend/package.json#L1)'),
    ).toEqual([]);
  });
  it('flags a missing file, a line past the end, and ignores external links', () => {
    const text =
      '[a](../nope/missing.js) [b](../backend/package.json#L99999) [c](https://example.com/x) [d](#local)';
    const out = problemsIn('docs/x.md', text);
    expect(out).toHaveLength(2);
    expect(out[0]).toContain('missing');
    expect(out[1]).toContain('past the end');
  });
});
