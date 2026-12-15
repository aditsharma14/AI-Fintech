// The deployed-stack smoke script, run against the real app on a local port (and against a broken one).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { startTestApp, stopTestApp } from './helpers/testApp.js';
import { runSmoke } from '../../scripts/deploy-smoke.mjs';

/** @type {http.Server} */
let server;
let base = '';
beforeAll(async () => {
  const { app } = await startTestApp();
  server = http.createServer(app).listen(0);
  base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
});
afterAll(async () => {
  server.close();
  await stopTestApp();
});

describe('deploy smoke', () => {
  it('passes every step against a healthy stack', async () => {
    expect(await runSmoke(base)).toEqual([
      'health',
      'register',
      'login',
      'authenticated read',
      'anonymous read is refused',
    ]);
  });

  it('fails with the name of the step that broke', async () => {
    const down = http.createServer((_req, res) => res.writeHead(503).end('{}')).listen(0);
    const downBase = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (down.address()).port}`;
    await expect(runSmoke(downBase)).rejects.toThrow('smoke: health failed');
    down.close();
  });
});
