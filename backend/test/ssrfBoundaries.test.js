// Range edges and rule pieces of the SSRF guard: the first/last address of each blocked range, the address just outside it,
// and IPv6 prefixes that match only part of a rule (these are what a wrong comparison or && / || would get wrong).
import { describe, it, expect } from 'vitest';
import { isBlockedIp, assertPublicUrl, safeLookup } from '../src/lib/ssrf.js';

/** [first, last, justBefore, justAfter] of every IPv4 range the guard blocks. @type {Array<[string, string, string | null, string | null]>} */
const RANGES = [
  ['0.0.0.0', '0.255.255.255', null, '1.0.0.0'],
  ['10.0.0.0', '10.255.255.255', '9.255.255.255', '11.0.0.0'],
  ['100.64.0.0', '100.127.255.255', '100.63.255.255', '100.128.0.0'],
  ['127.0.0.0', '127.255.255.255', '126.255.255.255', '128.0.0.0'],
  ['169.254.0.0', '169.254.255.255', '169.253.255.255', '169.255.0.0'],
  ['172.16.0.0', '172.31.255.255', '172.15.255.255', '172.32.0.0'],
  ['192.0.0.0', '192.0.0.255', '191.255.255.255', '192.0.1.0'],
  ['192.0.2.0', '192.0.2.255', '192.0.1.255', '192.0.3.0'],
  ['192.168.0.0', '192.168.255.255', '192.167.255.255', '192.169.0.0'],
  ['198.18.0.0', '198.19.255.255', '198.17.255.255', '198.20.0.0'],
  ['198.51.100.0', '198.51.100.255', '198.51.99.255', '198.51.101.0'],
  ['203.0.113.0', '203.0.113.255', '203.0.112.255', '203.0.114.0'],
  ['224.0.0.0', '239.255.255.255', '223.255.255.255', null],
  ['240.0.0.0', '255.255.255.255', '239.255.255.255', null],
];

describe('IPv4 range edges', () => {
  it.each(RANGES)(
    '%s - %s is blocked inside and open just outside',
    (first, last, before, after) => {
      expect(isBlockedIp(first)).toBe(true);
      expect(isBlockedIp(last)).toBe(true);
      // The neighbours of one range can be another blocked range (224/4 sits next to 240/4), so only check the open ones.
      for (const outside of [before, after])
        if (outside && !RANGES.some(([a, b]) => inRange(outside, a, b)))
          expect(isBlockedIp(outside)).toBe(false);
    },
  );

  it('ordinary public addresses are allowed', () => {
    for (const ip of ['1.1.1.1', '8.8.8.8', '52.1.2.3', '172.32.0.1', '100.128.0.1'])
      expect(isBlockedIp(ip)).toBe(false);
  });
});

/** @param {string} ip */
const toInt = (ip) => ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
/** @param {string} ip @param {string} a @param {string} b */
const inRange = (ip, a, b) => toInt(ip) >= toInt(a) && toInt(ip) <= toInt(b);

/** Builds an IPv6 literal from 16 bytes. @param {number[]} bytes */
const v6 = (bytes) => {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return groups.join(':');
};
/** @param {number[]} head @param {number[]} tail */
const bytes = (head, tail) => [
  ...head,
  ...new Array(16 - head.length - tail.length).fill(0),
  ...tail,
];

describe('IPv6 rules', () => {
  it('blocks loopback, unspecified, unique-local, link-local, multicast and documentation ranges', () => {
    for (const ip of [
      '::',
      '::1',
      'fc00::1',
      'fdff::1',
      'fe80::1',
      'febf::1',
      'ff02::1',
      '2001:db8::1',
      '2001:db8:ffff::1',
    ])
      expect(isBlockedIp(ip)).toBe(true);
  });

  it('allows addresses that only partly match a blocked rule', () => {
    for (const ip of [
      'fec0::1',
      'fe7f::1',
      'fb00::1',
      'fe00::1',
      '2001:db9::1',
      '2001:1:d::1',
      '2002:db8::1',
      '2600:db8::1',
      '2001:4860:4860::8888',
    ])
      expect(isBlockedIp(ip)).toBe(false);
  });

  it('judges IPv4-mapped and NAT64 addresses by the IPv4 inside them', () => {
    expect(isBlockedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedIp('::ffff:10.1.2.3')).toBe(true);
    expect(isBlockedIp('::ffff:8.8.8.8')).toBe(false);
    expect(isBlockedIp('64:ff9b::127.0.0.1')).toBe(true);
    expect(isBlockedIp('64:ff9b::8.8.8.8')).toBe(false);
  });

  it('treats an address as mapped/NAT64 only when every prefix byte matches', () => {
    const MAPPED = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff];
    const NAT64 = [0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0];
    const loopback = [127, 0, 0, 1];
    for (const prefix of [MAPPED, NAT64]) {
      for (let i = 0; i < prefix.length; i++) {
        const broken = [...prefix];
        broken[i] = broken[i] === 1 ? 2 : 1; // perturb a single prefix byte
        // No longer an embedded IPv4, so the loopback in the tail is just the last 32 bits of an ordinary IPv6 address.
        expect(
          isBlockedIp(v6([...broken, ...loopback])),
          `byte ${i} of ${prefix === MAPPED ? 'mapped' : 'nat64'}`,
        ).toBe(false);
      }
      expect(isBlockedIp(v6([...prefix, ...loopback]))).toBe(true);
    }
    expect(bytes([0xfe], [1])).toHaveLength(16);
  });

  it('anything that is not an IP is blocked (fail closed)', () => {
    for (const bad of ['', 'localhost', '1.2.3', '1.2.3.4.5', '256.1.1.1', 'gggg::1'])
      expect(isBlockedIp(bad)).toBe(true);
  });
});

describe('assertPublicUrl pieces', () => {
  const never = () => Promise.reject(new Error('must not resolve an IP literal'));
  const fails = (/** @type {string} */ url, deps = {}) =>
    expect(assertPublicUrl(url, deps)).rejects.toMatchObject({ code: 'INVALID_URL' });

  it('a username alone or a password alone is rejected', async () => {
    await fails('https://user@example.com/', {
      lookup: () => Promise.resolve([{ address: '8.8.8.8', family: 4 }]),
    });
    await fails('https://:pw@example.com/', {
      lookup: () => Promise.resolve([{ address: '8.8.8.8', family: 4 }]),
    });
  });

  it('IP literals are judged without a DNS lookup, bracketed IPv6 included', async () => {
    await expect(
      assertPublicUrl('https://8.8.8.8/hook', { lookup: never }),
    ).resolves.toBeUndefined();
    await expect(
      assertPublicUrl('https://[2001:4860:4860::8888]/hook', { lookup: never }),
    ).resolves.toBeUndefined();
    await fails('https://10.0.0.1/', { lookup: never });
    await fails('https://[::1]/', { lookup: never });
    await fails('https://[2001:db8::1]/', { lookup: never });
  });

  it('a host that resolves to nothing, or to any private address, is rejected', async () => {
    await fails('https://example.com/', { lookup: () => Promise.resolve([]) });
    await fails('https://example.com/', {
      lookup: () =>
        Promise.resolve([
          { address: '8.8.8.8', family: 4 },
          { address: '10.0.0.1', family: 4 },
        ]),
    });
    await fails('https://example.com/', { lookup: () => Promise.reject(new Error('NXDOMAIN')) });
    await expect(
      assertPublicUrl('https://example.com/', {
        lookup: () => Promise.resolve([{ address: '8.8.8.8', family: 4 }]),
      }),
    ).resolves.toBeUndefined();
  });
});

describe('safeLookup', () => {
  /** @param {Array<{address: string}>} found @param {any} options @returns {Promise<any[]>} */
  const run = (found, options) =>
    new Promise((resolve) =>
      safeLookup(() => Promise.resolve(found))('example.com', options, (...args) => resolve(args)),
    );

  it('refuses an empty answer and any answer that contains a private address', async () => {
    expect((await run([], {}))[0]).toBeInstanceOf(Error);
    expect((await run([{ address: '8.8.8.8' }, { address: '10.0.0.1' }], {}))[0]).toBeInstanceOf(
      Error,
    );
  });

  it('answers with one address and its family, or with the whole list when asked for all', async () => {
    expect(await run([{ address: '8.8.8.8' }, { address: '1.1.1.1' }], {})).toEqual([
      null,
      '8.8.8.8',
      4,
    ]);
    expect(await run([{ address: '2001:4860:4860::8888' }], { all: false })).toEqual([
      null,
      '2001:4860:4860::8888',
      6,
    ]);
    expect(await run([{ address: '8.8.8.8' }, { address: '1.1.1.1' }], { all: true })).toEqual([
      null,
      [
        { address: '8.8.8.8', family: 4 },
        { address: '1.1.1.1', family: 4 },
      ],
    ]);
  });

  it('passes a resolver failure through to the caller', async () => {
    const boom = new Error('resolver down');
    const args = await new Promise((resolve) =>
      safeLookup(() => Promise.reject(boom))('x.com', {}, (...a) => resolve(a)),
    );
    // Node's lookup type requires an address and family even on error; on error it ignores them, so they are empty.
    expect(args).toEqual([boom, '', 0]);
  });
});
