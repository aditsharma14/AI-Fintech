// SSRF guard: every resolved IP is checked (table-driven), at endpoint save time and again at connect time (DNS rebinding).
import http from 'node:http';
import { describe, it, expect } from 'vitest';
import { isBlockedIp, assertPublicUrl, safeLookup, safeFetch } from '../src/lib/ssrf.js';

describe('isBlockedIp', () => {
  it.each([
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.127.255.255',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.255',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'febf::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::7f00:1',
    '2001:db8::1',
  ])('blocks %s', (ip) => {
    expect(isBlockedIp(ip)).toBe(true);
  });

  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '172.15.255.255',
    '172.32.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '169.253.1.1',
    '193.0.0.1',
    '2606:4700:4700::1111',
    '2a00:1450:4001:81b::200e',
    '::ffff:8.8.8.8',
    '64:ff9b::808:808',
  ])('allows %s', (ip) => {
    expect(isBlockedIp(ip)).toBe(false);
  });

  it('treats anything that is not an IP as blocked (fail closed)', () => {
    expect(isBlockedIp('not-an-ip')).toBe(true);
  });
});

/** @param {string[]} addresses */
const lookupReturning = (addresses) => async () => addresses.map((address) => ({ address }));

describe('assertPublicUrl', () => {
  it.each([
    ['decimal IP', 'http://2130706433/'],
    ['hex IP', 'http://0x7f000001/'],
    ['shortened IP', 'http://127.1/'],
    ['octal-ish IP', 'http://0177.0.0.1/'],
    ['IPv6 loopback', 'https://[::1]/'],
    ['IPv4-mapped IPv6', 'https://[::ffff:127.0.0.1]/'],
    ['metadata service', 'http://169.254.169.254/latest/meta-data'],
    ['userinfo', 'https://user:pw@example.com/'],
    ['file scheme', 'file:///etc/passwd'],
  ])('rejects %s', async (_name, url) => {
    await expect(
      assertPublicUrl(url, { lookup: lookupReturning(['8.8.8.8']) }),
    ).rejects.toMatchObject({ code: 'INVALID_URL' });
  });

  it('rejects a hostname that resolves to a private address', async () => {
    await expect(
      assertPublicUrl('https://evil.example/', { lookup: lookupReturning(['10.1.2.3']) }),
    ).rejects.toMatchObject({ code: 'INVALID_URL' });
  });

  it('rejects when ANY resolved address is private (mixed A records)', async () => {
    await expect(
      assertPublicUrl('https://evil.example/', {
        lookup: lookupReturning(['8.8.8.8', '127.0.0.1']),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_URL' });
  });

  it('rejects a name that does not resolve', async () => {
    await expect(
      assertPublicUrl('https://nx.example/', {
        lookup: async () => {
          throw new Error('ENOTFOUND');
        },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_URL' });
  });

  it('accepts a public https URL', async () => {
    await expect(
      assertPublicUrl('https://hooks.example.com/aegis', {
        lookup: lookupReturning(['93.184.216.34']),
      }),
    ).resolves.toBeUndefined();
  });

  it('rejects plain http even to a public address', async () => {
    await expect(
      assertPublicUrl('http://hooks.example.com/', { lookup: lookupReturning(['93.184.216.34']) }),
    ).rejects.toMatchObject({ code: 'INVALID_URL' });
  });
});

describe('connect-time protection (DNS rebinding)', () => {
  it('safeLookup refuses to hand out a private address even though the name looked public when saved', async () => {
    // First answer public (save time), second private (connect time): the check must happen on every connect.
    const answers = [['93.184.216.34'], ['127.0.0.1']];
    const lookup = async () => (answers.shift() ?? []).map((address) => ({ address }));
    await expect(assertPublicUrl('https://rebind.example/', { lookup })).resolves.toBeUndefined();
    const err = await new Promise((resolve) =>
      safeLookup(lookup)('rebind.example', {}, (e) => resolve(e)),
    );
    expect(err).toBeInstanceOf(Error);
  });

  it('safeFetch never connects to a loopback server', async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.end('ok');
    });
    await new Promise((r) => server.listen(0, () => r(undefined)));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    try {
      await expect(
        safeFetch(`http://localhost:${port}/hook`, { method: 'POST', body: '{}' }),
      ).rejects.toThrow();
      await expect(
        safeFetch(`http://127.0.0.1:${port}/hook`, { method: 'POST', body: '{}' }),
      ).rejects.toThrow();
      expect(hits).toBe(0);
    } finally {
      server.close();
    }
  });
});
