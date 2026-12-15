import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalogueThumbnail, isOwnPhotoUrl } from './catalogue-photos.js';

const SAVED = { ...process.env };
const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  process.env.SUPABASE_URL = 'https://proj.supabase.co';
  process.env.NODE_ENV = 'test';
  delete process.env.PUBLIC_API_URL;
  delete process.env.PORT;
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...SAVED };
});

const SQUARE = 'https://items-images-production.s3.us-west-2.amazonaws.com/files/abc/original.jpeg';
const STORAGE = 'https://proj.supabase.co/storage/v1/object/public/product-images/products/a.webp';

describe('isOwnPhotoUrl', () => {
  it("allows Square's picture host, our storage bucket and, in development, local uploads", () => {
    expect(isOwnPhotoUrl(SQUARE)).toBe(true);
    expect(isOwnPhotoUrl(STORAGE)).toBe(true);
    expect(isOwnPhotoUrl('http://localhost:8080/uploads/products/a.webp')).toBe(true);
  });

  it('refuses anything else', () => {
    for (const url of [
      'https://evil.example/storage/v1/object/public/product-images/a.webp',
      'https://evil.example/uploads/a.webp',
      'http://169.254.169.254/latest/meta-data',
      'https://proj.supabase.co/storage/v1/object/public/other-bucket/a.webp',
      'not a url',
    ])
      expect(isOwnPhotoUrl(url)).toBe(false);
    process.env.NODE_ENV = 'production';
    expect(isOwnPhotoUrl('http://localhost:8080/uploads/products/a.webp')).toBe(false);
  });
});

describe('catalogueThumbnail', () => {
  it('makes a 100 x 100 JPEG of the whole photo', async () => {
    const wide = await sharp({
      create: { width: 400, height: 200, channels: 4, background: '#00ff0080' },
    })
      .png()
      .toBuffer();
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(wide), { status: 200 }));
    const thumb = await catalogueThumbnail(SQUARE);
    const meta = await sharp(thumb!).metadata();
    expect(meta).toMatchObject({ format: 'jpeg', width: 100, height: 100 });
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
  });

  it('gives nothing, without throwing, for a foreign, missing, oversized or broken photo', async () => {
    expect(await catalogueThumbnail('https://evil.example/a.jpg')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(new Response('gone', { status: 404 }));
    expect(await catalogueThumbnail(SQUARE)).toBeNull();
    fetchMock.mockResolvedValueOnce(
      new Response('x', { status: 200, headers: { 'content-length': String(11 * 1024 * 1024) } }),
    );
    expect(await catalogueThumbnail(SQUARE)).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(11 * 1024 * 1024)));
    expect(await catalogueThumbnail(SQUARE)).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response('not an image', { status: 200 }));
    expect(await catalogueThumbnail(SQUARE)).toBeNull();
    fetchMock.mockRejectedValueOnce(new Error('timeout'));
    expect(await catalogueThumbnail(STORAGE)).toBeNull();
  });
});
