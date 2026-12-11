// Times password hash and verify for a bcrypt implementation at cost 10 (usage: node bench/bcrypt-bench.mjs bcryptjs|bcrypt).
import { createRequire } from 'node:module';

const name = process.argv[2] ?? 'bcryptjs';
const require = createRequire(new URL('../backend/package.json', import.meta.url));
const bcrypt = require(name);
const N = 20;
const pw = 'correct horse battery staple';

/** @param {() => Promise<unknown>} fn */
async function time(fn) {
  const xs = [];
  for (let i = 0; i < N; i += 1) {
    const t = process.hrtime.bigint();
    await fn();
    xs.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  xs.sort((a, b) => a - b);
  return { p50: xs[N >> 1].toFixed(1), max: xs[N - 1].toFixed(1) };
}

const hash = await bcrypt.hash(pw, 10);
const h = await time(() => bcrypt.hash(pw, 10));
const v = await time(() => bcrypt.compare(pw, hash));
// Event-loop stall while 4 hashes run concurrently: pure JS blocks the loop, native runs on the libuv pool.
let worst = 0;
let last = performance.now();
const tick = setInterval(() => {
  const now = performance.now();
  worst = Math.max(worst, now - last - 5);
  last = now;
}, 5);
const t0 = performance.now();
await Promise.all([1, 2, 3, 4].map(() => bcrypt.hash(pw, 10)));
const wall = performance.now() - t0;
clearInterval(tick);
console.log(
  JSON.stringify({
    lib: name,
    node: process.version,
    hashMs: h,
    verifyMs: v,
    fourConcurrentWallMs: wall.toFixed(0),
    worstLoopStallMs: worst.toFixed(0),
  }),
);
