import { describe, expect, it } from 'vitest';
import sharp, { type Sharp } from 'sharp';
import { MAX_IMAGE_BYTES } from '../../integrations/storage/storage.service.js';
import { finishedPhoto } from './finished-photo.js';

const MAX_SIDE = 100;
const picture = (width = MAX_SIDE, height = 60) =>
  sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 90 } } });
const jpeg = () => picture().jpeg().toBuffer();
const png = () => picture().png().toBuffer();
const isFinished = async (photo: Buffer) => (await finishedPhoto(photo, MAX_SIDE)) !== null;

/** The JPEG with one more part right after its start marker. */
const withJpegPart = (photo: Buffer, marker: number, content: string) => {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(content.length + 2, 2);
  const part = Buffer.concat([head, Buffer.from(content, 'latin1')]);
  return Buffer.concat([photo.subarray(0, 2), part, photo.subarray(2)]);
};
/** The PNG with one more part right after its header (the readers here do not check the part's checksum when they skip it). */
const withPngPart = (photo: Buffer, type: string, content: string) => {
  const headerEnd = 8 + 25;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(content.length);
  return Buffer.concat([
    photo.subarray(0, headerEnd),
    length,
    Buffer.from(type + content, 'latin1'),
    Buffer.alloc(4),
    photo.subarray(headerEnd),
  ]);
};

describe('which photos are finished', () => {
  it('takes a JPEG (plain or progressive) or PNG that holds only the picture, unchanged', async () => {
    const photo = await jpeg();
    expect(await finishedPhoto(photo, MAX_SIDE)).toEqual({
      data: photo,
      contentType: 'image/jpeg',
    });
    expect(await isFinished(await picture().jpeg({ mozjpeg: true }).toBuffer())).toBe(true);
    const flat = await png();
    expect(await finishedPhoto(flat, MAX_SIDE)).toEqual({ data: flat, contentType: 'image/png' });
    expect(await isFinished(await picture().ensureAlpha(0.5).png().toBuffer())).toBe(true);
    expect(await isFinished(await picture().png({ palette: true }).toBuffer())).toBe(true);
  });

  it('refuses one side over the limit, too many bytes, and any other type', async () => {
    expect(
      await isFinished(
        await picture(MAX_SIDE + 1)
          .jpeg()
          .toBuffer(),
      ),
    ).toBe(false);
    expect(
      await isFinished(
        await picture(60, MAX_SIDE + 1)
          .png()
          .toBuffer(),
      ),
    ).toBe(false);
    expect(await isFinished(await picture().webp().toBuffer())).toBe(false);
    expect(await isFinished(Buffer.from('not a picture'))).toBe(false);
    const side = 1400;
    const noise = Buffer.from(Array.from({ length: side * side * 3 }, (_, i) => (i * i * 31) >> 5));
    const heavy = await sharp(noise, { raw: { width: side, height: side, channels: 3 } })
      .png({ compressionLevel: 0 })
      .toBuffer();
    expect(heavy.length).toBeGreaterThan(MAX_IMAGE_BYTES);
    expect(await finishedPhoto(heavy, side)).toBeNull();
  });

  it('refuses EXIF (and a rotation mark), XMP and IPTC', async () => {
    const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"></x:xmpmeta>';
    for (const format of ['jpeg', 'png'] as const) {
      const made = (image: Sharp) => image.toFormat(format).toBuffer();
      expect(await isFinished(await made(picture().withExif({ IFD0: { Make: 'x' } })))).toBe(false);
      expect(await isFinished(await made(picture().withMetadata({ orientation: 6 })))).toBe(false);
      expect(await isFinished(await made(picture().withXmp(xmp)))).toBe(false);
    }
    // IPTC lives in APP13
    expect(await isFinished(withJpegPart(await jpeg(), 0xed, 'Photoshop 3.0\0'))).toBe(false);
  });

  it('refuses comments, text and parts it does not know, wherever a place could be written', async () => {
    expect(await isFinished(withJpegPart(await jpeg(), 0xfe, 'a comment'))).toBe(false);
    // an index of more pictures in the same file, in a part that otherwise holds the colour profile
    expect(await isFinished(withJpegPart(await jpeg(), 0xe2, 'MPF\0'))).toBe(false);
    for (const type of ['tEXt', 'iTXt', 'zTXt', 'eXIf'])
      expect(await isFinished(withPngPart(await png(), type, 'Comment\0text'))).toBe(false);
  });

  it('refuses a file cut short, or with anything after the picture', async () => {
    for (const photo of [await jpeg(), await png()]) {
      expect(await isFinished(photo.subarray(0, -1))).toBe(false);
      expect(await isFinished(Buffer.concat([photo, photo]))).toBe(false);
    }
  });

  it('takes an sRGB profile, and refuses wider colours and CMYK, which are turned into sRGB', async () => {
    const withProfile = (profile: string) => picture().withIccProfile(profile).jpeg().toBuffer();
    expect((await sharp(await withProfile('srgb')).metadata()).icc).toBeDefined();
    expect(await isFinished(await withProfile('srgb'))).toBe(true);
    expect(await isFinished(await withProfile('p3'))).toBe(false);
    expect(await isFinished(await picture().toColourspace('cmyk').jpeg().toBuffer())).toBe(false);
  });
});
