import { describe, expect, it } from 'vitest';
import { holdToken, holdTokenHash, newHoldToken } from './own-hold.js';

describe('the proof of a buyer’s own checkout', () => {
  it('is a fresh 43-character token whose hash alone is kept', () => {
    const a = newHoldToken();
    const b = newHoldToken();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.hash).toBe(holdTokenHash(a.token));
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).not.toContain(a.token);
  });

  it('accepts only the token’s own shape and treats anything else as no proof', () => {
    const { token, hash } = newHoldToken();
    expect(holdToken(token)).toBe(token);
    for (const wrong of [
      undefined,
      null,
      '',
      42,
      {},
      token.slice(1),
      `${token}x`,
      hash,
      'a b'.repeat(15),
    ])
      expect(holdToken(wrong)).toBeNull();
  });
});
