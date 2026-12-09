// Every model file must be imported by models/index.js, or its collection and indexes are never set up with the app role (found in CI, B2).
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';

const dir = new URL('../src/models/', import.meta.url);
describe('models barrel', () => {
  it('imports every model file', () => {
    const barrel = readFileSync(new URL('index.js', dir), 'utf8');
    const files = readdirSync(dir).filter((f) => f.endsWith('.js') && f !== 'index.js');
    const missing = files.filter((f) => !barrel.includes(`'./${f}'`));
    expect(missing).toEqual([]);
  });
});
