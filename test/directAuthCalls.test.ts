import { describe, expect, it } from 'vitest';
// @ts-expect-error plain script without types
import { inRanges, outsiders, parseIp } from '../scripts/direct-auth-calls.mjs';

const RANGES = ['173.245.48.0/20', '104.16.0.0/13', '2606:4700::/32', '2a06:98c0::/29'];

describe('direct sign-in call check', () => {
  it('reads IPv4 and IPv6 addresses and rejects other text', () => {
    expect(parseIp('1.2.3.4')).toMatchObject({ bits: 32 });
    expect(parseIp('2606:4700::1')).toMatchObject({ bits: 128 });
    expect(parseIp('999.1.1.1')).toBeNull();
    expect(parseIp('not an address')).toBeNull();
  });
  it('knows which addresses are inside the ranges', () => {
    expect(inRanges('173.245.48.10', RANGES)).toBe(true);
    expect(inRanges('104.20.5.5', RANGES)).toBe(true);
    expect(inRanges('2606:4700:10::6814:1', RANGES)).toBe(true);
    expect(inRanges('203.0.113.9', RANGES)).toBe(false);
    expect(inRanges('2001:db8::1', RANGES)).toBe(false);
  });
  it('flags rows from outside Cloudflare and rows with no address', () => {
    const rows = [
      { at: 't1', path: '/auth/v1/verify', ip: '104.16.1.1' },
      { at: 't2', path: '/auth/v1/verify', ip: '198.51.100.7' },
      { at: 't3', path: '/auth/v1/verify', ip: '' },
    ];
    expect(outsiders(rows, RANGES).map((r: { at: string }) => r.at)).toEqual(['t2', 't3']);
  });
});
