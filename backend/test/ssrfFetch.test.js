// safeFetch and the messages of the URL checks, with the network replaced by fakes: what is sent, what is read back,
// and that nothing is sent to a blocked literal address. (The real socket path cannot be reached from a test: the guard
// refuses every loopback and private destination a local server could use.)
import { EventEmitter } from 'node:events';
import https from 'node:https';
import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertPublicUrl, safeFetch, safeLookup } from '../src/lib/ssrf.js';

afterEach(() => vi.restoreAllMocks());

/**
 * Replaces `lib.request`; `reply(res, req)` plays the server. Returns what the client asked for.
 * @param {typeof https | typeof http} lib @param {(res: EventEmitter & { statusCode?: number }, req: EventEmitter) => void} reply
 */
function fakeServer(lib, reply) {
  const seen = /** @type {{ url?: any, options?: any, body?: any, ended: boolean }} */ ({
    ended: false,
  });
  vi.spyOn(lib, 'request').mockImplementation(
    /** @type {any} */ (
      (/** @type {any} */ url, /** @type {any} */ options, /** @type {any} */ onResponse) => {
        const req = Object.assign(new EventEmitter(), {
          end: (/** @type {any} */ body) => {
            seen.body = body;
            seen.ended = true;
            const res = Object.assign(new EventEmitter(), { statusCode: undefined });
            onResponse(res);
            reply(res, req);
          },
        });
        seen.url = url;
        seen.options = options;
        return req;
      }
    ),
  );
  return seen;
}
const send = (
  /** @type {any} */ res,
  /** @type {number} */ status,
  /** @type {string[]} */ ...parts
) => {
  res.statusCode = status;
  for (const p of parts) res.emit('data', Buffer.from(p));
  res.emit('end');
};

describe('safeFetch', () => {
  it('sends method, headers, body and the safe lookup, and returns status and body', async () => {
    const seen = fakeServer(https, (res) => send(res, 201, 'hel', 'lo'));
    const signal = new AbortController().signal;
    const out = await safeFetch('https://hooks.example.com/x', {
      method: 'POST',
      headers: { 'x-a': '1' },
      body: '{"a":1}',
      signal,
    });
    expect(out.status).toBe(201);
    expect(await out.text()).toBe('hello');
    expect(seen.body).toBe('{"a":1}');
    expect(seen.options.method).toBe('POST');
    expect(seen.options.headers).toEqual({ 'x-a': '1' });
    expect(seen.options.signal).toBe(signal);
    expect(typeof seen.options.lookup).toBe('function');
  });

  it('defaults to GET with no headers, no signal and no body', async () => {
    const seen = fakeServer(https, (res) => send(res, 200, 'ok'));
    await safeFetch('https://hooks.example.com/x');
    expect(seen.options.method).toBe('GET');
    expect(seen.options.headers).toEqual({});
    expect(seen.options.signal).toBeUndefined();
    expect(seen.body).toBeUndefined();
  });

  it('does not send a non-string body', async () => {
    const seen = fakeServer(https, (res) => send(res, 200));
    await safeFetch('https://hooks.example.com/x', { body: new Uint8Array([1]) });
    expect(seen.body).toBeUndefined();
  });

  it('uses http only for an http URL and https otherwise', async () => {
    const h = fakeServer(http, (res) => send(res, 200, 'plain'));
    const s = fakeServer(https, (res) => send(res, 200, 'tls'));
    expect(await (await safeFetch('http://hooks.example.com/')).text()).toBe('plain');
    expect(await (await safeFetch('https://hooks.example.com/')).text()).toBe('tls');
    expect(h.ended && s.ended).toBe(true);
  });

  it.each([204, 304])('status %i has no body', async (status) => {
    fakeServer(https, (res) => send(res, status));
    const out = await safeFetch('https://hooks.example.com/');
    expect(out.status).toBe(status);
    expect(out.body).toBeNull();
  });

  it.each([200, 203, 206, 404, 500])('status %i keeps its body', async (status) => {
    fakeServer(https, (res) => send(res, status, 'x'));
    expect(await (await safeFetch('https://hooks.example.com/')).text()).toBe('x');
  });

  it('reads at most 64 KiB and keeps a chunk that ends exactly on the limit', async () => {
    const limit = 64 * 1024;
    fakeServer(https, (res) => send(res, 200, 'a'.repeat(limit - 1), 'b', 'c'));
    const out = await safeFetch('https://hooks.example.com/');
    expect(await out.text()).toBe('a'.repeat(limit - 1) + 'b');
  });

  it('a missing status code becomes 0 and is rejected by Response, not treated as success', async () => {
    fakeServer(https, (res) => res.emit('end'));
    await expect(safeFetch('https://hooks.example.com/')).rejects.toThrow();
  });

  it('rejects on a request error and on a response error', async () => {
    fakeServer(https, (_res, req) => req.emit('error', new Error('boom')));
    await expect(safeFetch('https://hooks.example.com/')).rejects.toThrow('boom');
    fakeServer(https, (res) => res.emit('error', new Error('cut')));
    await expect(safeFetch('https://hooks.example.com/')).rejects.toThrow('cut');
  });

  it.each([
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://169.254.169.254/',
    'https://[fe80::1]/',
  ])('refuses the blocked literal %s without sending anything', async (url) => {
    const seen = fakeServer(https, (res) => send(res, 200));
    await expect(safeFetch(url)).rejects.toThrow('destination address is not allowed');
    expect(seen.ended).toBe(false);
  });

  it('connects to a public literal', async () => {
    fakeServer(https, (res) => send(res, 200, 'x'));
    expect((await safeFetch('https://[2606:4700::1111]/')).status).toBe(200);
    expect((await safeFetch('https://8.8.8.8/')).status).toBe(200);
  });
});

/** @param {any} lookup @param {any} options @returns {Promise<any[]>} */
const callLookup = (lookup, options) =>
  new Promise((resolve) => lookup('h', options, (/** @type {any[]} */ ...args) => resolve(args)));

describe('safeLookup', () => {
  it('works without options, with a message on refusal, and passes resolver errors on', async () => {
    const lookup = /** @type {any} */ (safeLookup(async () => [{ address: '8.8.8.8' }]));
    expect(await callLookup(lookup, undefined)).toEqual([null, '8.8.8.8', 4]);
    expect(await callLookup(lookup, { all: true })).toEqual([
      null,
      [{ address: '8.8.8.8', family: 4 }],
    ]);
    const blocked = /** @type {any} */ (safeLookup(async () => [{ address: '10.0.0.1' }]));
    const [err] = /** @type {any[]} */ (await callLookup(blocked, {}));
    expect(err.message).toBe('destination address is not allowed');
    const failing = /** @type {any} */ (safeLookup(() => Promise.reject(new Error('dns down'))));
    const [e2] = /** @type {any[]} */ (await callLookup(failing, {}));
    expect(e2.message).toBe('dns down');
  });
});

describe('assertPublicUrl messages and codes', () => {
  /** @param {string} url @param {any} [deps] */
  const fail = async (url, deps) => {
    try {
      await assertPublicUrl(url, deps);
    } catch (e) {
      return /** @type {any} */ (e);
    }
    throw new Error('did not throw');
  };
  it('names the reason and carries INVALID_URL', async () => {
    expect(await fail('not a url')).toMatchObject({
      code: 'INVALID_URL',
      message: 'URL is not valid',
    });
    expect(await fail('http://example.com/')).toMatchObject({
      code: 'INVALID_URL',
      message: 'URL must be https',
    });
    expect(await fail('https://u:p@example.com/')).toMatchObject({
      code: 'INVALID_URL',
      message: 'URL must not contain credentials',
    });
    expect(
      await fail('https://example.com/', {
        lookup: async () => {
          throw new Error('x');
        },
      }),
    ).toMatchObject({
      code: 'INVALID_URL',
      message: 'URL host does not resolve',
    });
    expect(await fail('https://[::1]/')).toMatchObject({
      code: 'INVALID_URL',
      message: 'URL must be a public https address',
    });
    expect(await fail('https://example.com/', { lookup: async () => [] })).toMatchObject({
      message: 'URL must be a public https address',
    });
  });
  it('accepts a public IPv6 literal in brackets', async () => {
    await expect(assertPublicUrl('https://[2606:4700::1111]/')).resolves.toBeUndefined();
  });
});
