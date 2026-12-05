import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelFiles } from './model-files.js';

const PATH = '0b5f6a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b/cdcdcdcdcdcdcdcd.glb';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('model files in Supabase Storage', () => {
  const supabase = () => {
    vi.stubEnv('SUPABASE_URL', 'https://proj.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
  };

  it('gives a signed upload address in the public product-models bucket that cannot replace a file', async () => {
    supabase();
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ url: `/object/upload/sign/product-models/${PATH}?token=t` }),
    );
    vi.stubGlobal('fetch', fetch);
    const files = new ModelFiles();
    expect(await files.uploadUrl(PATH)).toEqual({
      uploadUrl: `https://proj.supabase.co/storage/v1/object/upload/sign/product-models/${PATH}?token=t`,
      headers: { 'Content-Type': 'model/gltf-binary' },
    });
    expect(fetch.mock.calls[0][0]).toBe(
      `https://proj.supabase.co/storage/v1/object/upload/sign/product-models/${PATH}`,
    );
    expect(fetch.mock.calls[0][1]!.headers as Record<string, string>).not.toHaveProperty(
      'x-upsert',
    );
    expect(files.publicUrl(PATH)).toBe(
      `https://proj.supabase.co/storage/v1/object/public/product-models/${PATH}`,
    );
  });

  it("reads the stored file's first bytes with a ranged read of its public address", async () => {
    supabase();
    const fetch = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(Buffer.from('glTF'), { status: 206 }),
    );
    vi.stubGlobal('fetch', fetch);
    const files = new ModelFiles();
    expect((await files.head(PATH, 4))!.toString()).toBe('glTF');
    expect(fetch.mock.calls[0][0]).toBe(files.publicUrl(PATH));
    expect(fetch.mock.calls[0][1]!.headers).toEqual({ Range: 'bytes=0-3' });
    vi.stubGlobal('fetch', async () => new Response('', { status: 400 }));
    expect(await files.head(PATH, 4)).toBeNull();
  });

  it('deletes a stored file, and takes a missing one as already gone', async () => {
    supabase();
    const fetch = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response('', { status: 404 }),
    );
    vi.stubGlobal('fetch', fetch);
    const files = new ModelFiles();
    await files.remove(PATH);
    expect(fetch.mock.calls[0][0]).toBe(
      `https://proj.supabase.co/storage/v1/object/product-models/${PATH}`,
    );
    expect(fetch.mock.calls[0][1]!.method).toBe('DELETE');
    // nothing but a model file name is ever deleted
    await files.remove('../other-bucket/x.png');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reads the stored file's size from the bucket's list, null when it is not there", async () => {
    supabase();
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(JSON.parse(String(init!.body))).toEqual({
        prefix: '0b5f6a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b/',
        search: expect.stringMatching(/^[0-9a-f]{16}\.glb$/),
        limit: 100,
      });
      return Response.json([{ name: 'cdcdcdcdcdcdcdcd.glb', metadata: { size: 2048 } }]);
    });
    vi.stubGlobal('fetch', fetch);
    const files = new ModelFiles();
    expect(await files.size(PATH)).toBe(2048);
    expect(await files.size(PATH.replace('cdcd', 'abab'))).toBeNull();
  });

  it('says plainly when storage answers with an error', async () => {
    supabase();
    vi.stubGlobal('fetch', async () => new Response('no', { status: 500 }));
    await expect(new ModelFiles().uploadUrl(PATH)).rejects.toThrow(/Model storage answered 500/);
  });

  it('accepts only its own signed local addresses, and none when Supabase is set up', () => {
    vi.stubEnv('SUPABASE_URL', '');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
    const files = new ModelFiles();
    expect(
      files.localFile(PATH, String(Math.floor(Date.now() / 1000) + 60), 'f'.repeat(64)),
    ).toBeNull();
    expect(files.localFile('../x.glb', '9999999999', 'x')).toBeNull();
  });
});
