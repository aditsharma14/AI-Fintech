// Lightweight HTTP fault-injection proxy used by local game-day scenarios when Toxiproxy/Docker are absent.
import http from 'node:http';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Reads full request body as a Buffer. @param {http.IncomingMessage} req */
async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Forwards one request to the target server and copies status, headers, and body. */
async function forward(req, res, targetUrl) {
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
  const headers = { ...req.headers };
  delete headers.host;
  const upstream = await fetch(`${targetUrl}${req.url}`, {
    method: req.method,
    headers,
    body,
    redirect: 'manual',
  });
  const buf = Buffer.from(await upstream.arrayBuffer());
  res.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()));
  res.end(buf);
}

/**
 * Starts an HTTP proxy whose fault mode can be changed mid-test.
 * Modes: normal | latency | blackhole | error503.
 * @param {string} targetUrl
 */
export async function startFaultProxy(targetUrl) {
  const state = { mode: 'normal', latencyMs: 1200, requests: 0, faulted: 0 };
  const server = http.createServer(async (req, res) => {
    state.requests += 1;
    if (state.mode === 'blackhole') {
      state.faulted += 1;
      req.socket.destroy();
      return;
    }
    if (state.mode === 'error503') {
      state.faulted += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'injected fault 503' }));
      return;
    }
    if (state.mode === 'latency') {
      state.faulted += 1;
      await sleep(state.latencyMs);
    }
    await forward(req, res, targetUrl).catch(() => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${addr.port}`,
    state,
    setFault: (mode, latencyMs = 1200) => {
      state.mode = mode;
      state.latencyMs = latencyMs;
    },
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r(undefined));
      }),
  };
}
