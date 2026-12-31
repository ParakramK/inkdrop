import { describe, expect, it } from 'vitest';
import { generateCredentialCode, hashCredential, verifyCredential } from './credentials';

describe('credential codes', () => {
  it('generates distinct 144-bit base64url codes', () => {
    const codes = Array.from({ length: 50 }, () => generateCredentialCode());

    for (const code of codes) {
      expect(code).toMatch(/^[A-Za-z0-9_-]{24}$/);
    }
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe('credential hashes', () => {
  it('stores salted scrypt hashes and verifies matching codes', async () => {
    const code = generateCredentialCode();
    const [firstHash, secondHash] = await Promise.all([hashCredential(code), hashCredential(code)]);

    expect(firstHash).toMatch(/^scrypt\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(firstHash).not.toBe(secondHash);
    expect(firstHash).not.toContain(code);
    expect(await verifyCredential(code, firstHash)).toBe(true);
    expect(await verifyCredential(`${code}x`, firstHash)).toBe(false);
    expect(await verifyCredential(generateCredentialCode(), firstHash)).toBe(false);
  });

  it('returns false for malformed or empty hashes', async () => {
    expect(await verifyCredential('code', '')).toBe(false);
    expect(await verifyCredential('code', 'plain')).toBe(false);
    expect(await verifyCredential('code', 'scrypt$$')).toBe(false);
    expect(await verifyCredential('code', 'scrypt$bad$bad')).toBe(false);
  });
});
