// IPv6 parsing in the SSRF guard: embedded IPv4 tails with multi-digit octets in every position, "::" expansion and the two
// reserved ranges. Written from Stryker survivors in ssrf.js (docs/sde3/mutation.md).
import net from 'node:net';
import { describe, it, expect } from 'vitest';
import { isBlockedIp } from '../src/lib/ssrf.js';

describe('isBlockedIp, IPv4-mapped IPv6', () => {
  it.each([
    ['::ffff:10.200.30.40', true], // private 10/8, multi-digit in every octet
    ['::ffff:192.168.100.200', true],
    ['::ffff:127.0.0.100', true],
    ['::ffff:100.200.30.40', false], // public: the tail must be read in full, not as its last digits
    ['::ffff:8.8.8.8', false],
    ['::ffff:172.16.200.100', true],
  ])('%s -> blocked=%s', (ip, blocked) => {
    expect(isBlockedIp(ip)).toBe(blocked);
  });
});

describe('isBlockedIp, "::" expansion and reserved ranges', () => {
  it.each([
    ['::1', true],
    ['::', true],
    ['fe80::1', true], // link-local fe80::/10
    ['febf::1', true], // top of fe80::/10
    ['fec0::1', false], // just outside it
    ['2001:db8::1', true], // documentation
    ['2001:db9::1', false], // next block is not documentation
    ['2001:db8:0:0:0:0:0:1', true], // no "::": written out in full
    ['2606:4700::1111', false],
    ['2101:db8::1', false], // documentation prefix with the first byte off
    ['2000:db8::1', false], // second byte off
    ['2001:cb8::1', false], // third byte off
    ['ee80::1', false], // link-local pattern with the first byte off
  ])('%s -> blocked=%s', (ip, blocked) => {
    expect(isBlockedIp(ip)).toBe(blocked);
  });
});

describe('isBlockedIp never parses a malformed literal as IPv6', () => {
  // v6Bytes is reached only when net.isIP(ip) === 6 (ssrf.js, isBlockedIp), so it only ever sees valid IPv6 text. These inputs
  // are what a parser could choke on; net.isIP rejects every one, and isBlockedIp then fails closed.
  it.each([
    '::ffff:1.2.3.4.5',
    '::ffff:999.1.1.1',
    '1::2::3',
    'gggg::1',
    '::ffff:1.2.3',
    '1.2.3.4:80',
    '[::1]',
    '',
    ' ::1',
    '::1 ',
    '12345::1',
  ])('%j is not an IP and is blocked', (ip) => {
    expect(net.isIP(ip)).toBe(0);
    expect(isBlockedIp(ip)).toBe(true);
  });

  it('a zone id is stripped before the embedded IPv4 tail is read, so the tail is always last', () => {
    expect(net.isIP('::ffff:10.0.0.1%eth0')).toBe(6);
    expect(isBlockedIp('::ffff:10.0.0.1%eth0')).toBe(true);
    expect(isBlockedIp('::ffff:8.8.8.8%eth0')).toBe(false);
  });
});
