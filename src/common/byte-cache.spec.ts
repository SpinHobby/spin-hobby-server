import { describe, expect, it } from 'vitest';
import { ByteCache } from './byte-cache.js';

describe('a cache limited by the bytes it holds', () => {
  it('drops the oldest files until a new one fits, and never holds more than its limit', () => {
    const cache = new ByteCache(100);
    for (const [key, size] of Object.entries({ a: 40, b: 40, c: 20, d: 70 })) {
      cache.set(key, Buffer.alloc(size));
      expect(cache.bytes).toBeLessThanOrEqual(100);
    }
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('c')).toHaveLength(20);
    expect(cache.get('d')).toHaveLength(70);
    expect(cache.bytes).toBe(90);
  });

  it('does not keep a file bigger than the limit, and keeps the others', () => {
    const cache = new ByteCache(100);
    cache.set('small', Buffer.alloc(10));
    cache.set('huge', Buffer.alloc(101));
    expect(cache.get('huge')).toBeUndefined();
    expect(cache.get('small')).toHaveLength(10);
  });

  it('counts a file saved again under the same key once', () => {
    const cache = new ByteCache(100);
    cache.set('a', Buffer.alloc(60));
    cache.set('a', Buffer.alloc(50));
    expect(cache.bytes).toBe(50);
  });

  it('is empty after clear', () => {
    const cache = new ByteCache(100);
    cache.set('a', Buffer.alloc(100));
    cache.clear();
    expect(cache.bytes).toBe(0);
    cache.set('b', Buffer.alloc(100));
    expect(cache.get('b')).toHaveLength(100);
  });
});
