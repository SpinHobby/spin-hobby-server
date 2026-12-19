import { afterEach, describe, expect, it, vi } from 'vitest';
import { heightMm, modelKind, modelLabel, modelUrl, posterUrl } from './product-model.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a product's 3D model", () => {
  it('takes an https address of a .glb file, a query after it included', () => {
    expect(modelUrl('https://files.example/models/box.glb')).toBe(
      'https://files.example/models/box.glb',
    );
    expect(modelUrl('  https://files.example/m/BOX.GLB?v=2 ')).toBe(
      'https://files.example/m/BOX.GLB?v=2',
    );
  });

  it('refuses an address that is not https, not a .glb, too long, or holds a password', () => {
    for (const bad of [
      undefined,
      null,
      '',
      42,
      'files.example/box.glb',
      'http://files.example/box.glb',
      'ftp://files.example/box.glb',
      'javascript:alert(1)//.glb',
      'https://files.example/box.gltf',
      'https://files.example/box.glb.zip',
      'https://files.example/box?f=.glb',
      'https://user:secret@files.example/box.glb',
      `https://files.example/${'a'.repeat(2000)}.glb`,
    ])
      expect(() => modelUrl(bad), String(bad)).toThrow();
  });

  it('accepts an address on this computer outside production only', () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect(modelUrl('http://localhost:3000/uploads/box.glb')).toBe(
      'http://localhost:3000/uploads/box.glb',
    );
    expect(modelUrl('http://127.0.0.1/box.glb')).toBe('http://127.0.0.1/box.glb');
    expect(() => modelUrl('http://192.168.1.5/box.glb')).toThrow();
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => modelUrl('http://localhost:3000/uploads/box.glb')).toThrow(/https/);
    expect(() => posterUrl('http://127.0.0.1/box.jpg')).toThrow(/https/);
  });

  it('takes an optional https picture of any type', () => {
    expect(posterUrl(undefined)).toBeNull();
    expect(posterUrl(null)).toBeNull();
    expect(posterUrl('')).toBeNull();
    expect(posterUrl('https://files.example/box.jpg')).toBe('https://files.example/box.jpg');
    expect(() => posterUrl('http://files.example/box.jpg')).toThrow();
    expect(() => posterUrl(`https://files.example/${'a'.repeat(2000)}.jpg`)).toThrow();
  });

  it('knows three kinds and refuses any other', () => {
    expect(modelKind('box')).toBe('box');
    expect(modelKind('scan')).toBe('scan');
    expect(modelKind('ai')).toBe('ai');
    for (const bad of ['photo', 'BOX', '', undefined, 1]) expect(() => modelKind(bad)).toThrow();
  });

  it('needs a sentence of 10 to 300 characters', () => {
    expect(modelLabel('  Built from photos of the box.  ')).toBe('Built from photos of the box.');
    expect(modelLabel('x'.repeat(10))).toBe('x'.repeat(10));
    expect(modelLabel('x'.repeat(300))).toBe('x'.repeat(300));
    for (const bad of [
      undefined,
      null,
      '',
      'too short',
      '         x',
      'x'.repeat(301),
      12345678901,
    ])
      expect(() => modelLabel(bad)).toThrow();
  });

  it('counts characters as the database does, so an emoji is one character', () => {
    expect(() => modelLabel('🎁'.repeat(5))).toThrow();
    expect(modelLabel('🎁'.repeat(10))).toBe('🎁'.repeat(10));
    expect(modelLabel('🎁'.repeat(300))).toBe('🎁'.repeat(300));
    expect(() => modelLabel('🎁'.repeat(301))).toThrow();
  });

  it('takes a real height of 5 to 3000 whole millimetres, or none', () => {
    expect(heightMm(undefined)).toBeNull();
    expect(heightMm(null)).toBeNull();
    expect(heightMm(5)).toBe(5);
    expect(heightMm(230)).toBe(230);
    expect(heightMm(3000)).toBe(3000);
    for (const bad of [4, 3001, 12.5, -1, '230', NaN, Infinity])
      expect(() => heightMm(bad)).toThrow();
  });
});
