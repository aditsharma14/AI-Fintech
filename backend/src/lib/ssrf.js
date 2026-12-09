// SSRF guard for merchant webhook URLs: resolve-then-check every address, and re-check at connect time (DNS rebinding).
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { badRequest } from './errors.js';

/** IPv4 blocks that are never a legitimate public webhook target: [base, prefix length]. */
const BLOCKED_V4 = /** @type {Array<[string, number]>} */ ([
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24], // documentation
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
]);

/** @param {string} ip @returns {number} */
const v4ToInt = (ip) => ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);

/** @param {string} ip */
function isBlockedV4(ip) {
  const n = v4ToInt(ip);
  return BLOCKED_V4.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    const start = v4ToInt(base);
    return n >= start && n < start + size;
  });
}

/** Expands an IPv6 literal (with optional embedded IPv4 tail) into 16 bytes. @param {string} ip @returns {number[]} */
function v6Bytes(ip) {
  let text = ip.split('%')[0];
  const tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const n = v4ToInt(tail[1]);
    text =
      text.slice(0, -tail[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, rest] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = rest === undefined ? [] : rest ? rest.split(':') : [];
  const fill = rest === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array(fill).fill('0'), ...right].map((g) => parseInt(g, 16));
  return groups.flatMap((g) => [g >> 8, g & 0xff]);
}

/**
 * True when the address must not be contacted. Anything that is not a valid IP is treated as blocked (fail closed).
 * @param {string} ip
 */
export function isBlockedIp(ip) {
  const kind = net.isIP(ip);
  if (kind === 4) return isBlockedV4(ip);
  if (kind !== 6) return true;
  const b = v6Bytes(ip);
  const v4 = `${b[12]}.${b[13]}.${b[14]}.${b[15]}`;
  if (b.slice(0, 12).every((x) => x === 0)) return true; // ::, ::1 and IPv4-compatible
  if (b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff)
    return isBlockedV4(v4); // ::ffff:a.b.c.d
  if (
    b[0] === 0 &&
    b[1] === 0x64 &&
    b[2] === 0xff &&
    b[3] === 0x9b &&
    b.slice(4, 12).every((x) => x === 0)
  )
    return isBlockedV4(v4); // 64:ff9b::/96 NAT64
  if ((b[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (b[0] === 0xff) return true; // multicast
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // documentation
  return false;
}

/** @typedef {(host: string) => Promise<Array<{ address: string }>>} Resolver */
/** @type {Resolver} */
const defaultResolver = (host) => dns.promises.lookup(host, { all: true });

/**
 * Throws INVALID_URL unless the URL is https, has no credentials and every address its host resolves to is public.
 * @param {string} url @param {{ lookup?: Resolver }} [deps]
 */
export async function assertPublicUrl(url, deps = {}) {
  /** @type {URL} */
  let u;
  try {
    u = new URL(url);
  } catch {
    throw badRequest('URL is not valid', 'INVALID_URL');
  }
  if (u.protocol !== 'https:') throw badRequest('URL must be https', 'INVALID_URL');
  if (u.username || u.password) throw badRequest('URL must not contain credentials', 'INVALID_URL');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  // The WHATWG parser already turns decimal/hex/octal/short IPv4 forms into dotted quads, so isIP sees the real address.
  /** @type {string[]} */
  let addresses;
  if (net.isIP(host)) addresses = [host];
  else {
    try {
      addresses = (await (deps.lookup ?? defaultResolver)(host)).map((a) => a.address);
    } catch {
      throw badRequest('URL host does not resolve', 'INVALID_URL');
    }
  }
  if (addresses.length === 0 || addresses.some(isBlockedIp))
    throw badRequest('URL must be a public https address', 'INVALID_URL');
}

/**
 * A `lookup` for http(s).request that fails the connection if ANY address is non-public. The check runs on every
 * connect, so a name that changed its DNS answer after being saved (rebinding) is still refused.
 * @param {Resolver} [resolver]
 */
export function safeLookup(resolver = defaultResolver) {
  /** @type {(host: string, options: any, cb: (err: Error | null, address?: any, family?: number) => void) => void} */
  return (host, options, cb) => {
    resolver(host).then(
      (found) => {
        if (found.length === 0 || found.some((a) => isBlockedIp(a.address))) {
          cb(new Error('destination address is not allowed'));
          return;
        }
        const withFamily = found.map((a) => ({ address: a.address, family: net.isIP(a.address) }));
        if (options?.all) cb(null, withFamily);
        else cb(null, withFamily[0].address, withFamily[0].family);
      },
      (err) => cb(err),
    );
  };
}

const MAX_RESPONSE_BYTES = 64 * 1024;

/**
 * fetch-compatible POST for webhook delivery that connects only to public addresses (never follows redirects).
 * @param {string | URL | Request} input @param {RequestInit} [init] @returns {Promise<Response>}
 */
export function safeFetch(input, init = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(input instanceof Request ? input.url : input);
    // Node does not call `lookup` for IP-literal hosts, so those are checked here.
    const literal = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(literal) && isBlockedIp(literal)) {
      reject(new Error('destination address is not allowed'));
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      {
        method: init.method ?? 'GET',
        headers: /** @type {Record<string, string>} */ (init.headers ?? {}),
        lookup: safeLookup(),
        signal: init.signal ?? undefined,
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size <= MAX_RESPONSE_BYTES) chunks.push(c);
        });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const empty = status === 204 || status === 304 || (status >= 100 && status < 200);
          resolve(new Response(empty ? null : Buffer.concat(chunks), { status }));
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(typeof init.body === 'string' ? init.body : undefined);
  });
}
