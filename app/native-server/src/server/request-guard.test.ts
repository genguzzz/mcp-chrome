import { describe, expect, test } from '@jest/globals';
import { isHostAllowed, isOriginAllowed } from './request-guard';
import { SERVER_CONFIG } from '../constant';

describe('isOriginAllowed', () => {
  const allow = (o: string) => isOriginAllowed(o, SERVER_CONFIG.CORS_ORIGIN);

  test('allows configured origins', () => {
    expect(allow('http://127.0.0.1')).toBe(true);
    expect(allow('http://127.0.0.1:5173')).toBe(true);
    expect(allow('chrome-extension://abcdefghijklmnopabcdefghijklmnop')).toBe(true);
  });

  test('rejects prefix / scheme / malformed tricks', () => {
    expect(allow('http://127.0.0.1.evil.com')).toBe(false);
    expect(allow('https://127.0.0.1')).toBe(false);
    expect(allow('http://attacker.example')).toBe(false);
    expect(allow('null')).toBe(false);
    expect(allow('not-a-url')).toBe(false);
  });
});

describe('isHostAllowed', () => {
  const allow = (h?: string) => isHostAllowed(h, SERVER_CONFIG.ALLOWED_HOSTNAMES);

  test('allows loopback names with any port', () => {
    expect(allow('127.0.0.1:12306')).toBe(true);
    expect(allow('localhost:12306')).toBe(true);
    expect(allow('[::1]:12306')).toBe(true);
    expect(allow(undefined)).toBe(true);
  });

  test('rejects rebinding hosts', () => {
    expect(allow('evil.com:12306')).toBe(false);
    expect(allow('127.0.0.1.evil.com')).toBe(false);
  });
});
