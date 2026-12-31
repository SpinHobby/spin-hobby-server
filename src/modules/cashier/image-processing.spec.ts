import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { DEFAULT_PHOTO_SIDE, PHOTO_SIDES } from '../../common/photo-side.js';
import { oneAtATime } from '../../common/photo-queue.js';
import {
  ebayCopy,
  photoForAi,
  processEditedPhoto,
  processForSquare,
  processProductPhoto,
  SQUARE_PHOTO_BYTES,
} from './image-processing.js';

/** A photo of a tall product: a coloured block on a plain off-white table, like a figure's photo from Gleamshelf. */
const tallPhoto = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: { r: 250, g: 250, b: 250 } } })
    .composite([
      {
        input: {
          create: {
            width: Math.round(width * 0.6),
            height: Math.round(height * 0.8),
            channels: 3,
            background: { r: 200, g: 40, b: 90 },
          },
        },
        left: Math.round(width * 0.2),
        top: Math.round(height * 0.1),
      },
    ])
    .jpeg()
    .toBuffer();

describe('product photos keep their resolution (spin-hobby#110)', () => {
  it('keeps a tall photo tall, not on a square, and big: the longest side up to DEFAULT_PHOTO_SIDE', async () => {
    const out = await sharp(await processProductPhoto(await tallPhoto(3864, 4832))).metadata();
    // the plain edges are trimmed, so the product's own shape is left: about 0.6 x 0.8 of the photo, scaled to fit 3072
    expect(out.height).toBe(DEFAULT_PHOTO_SIDE);
    expect(out.width).toBeGreaterThan(DEFAULT_PHOTO_SIDE * 0.55);
    expect(out.width).toBeLessThan(DEFAULT_PHOTO_SIDE * 0.65);
  });

  it('never enlarges a small photo', async () => {
    const out = await sharp(await processProductPhoto(await tallPhoto(500, 800))).metadata();
    expect(Math.max(out.width, out.height)).toBeLessThanOrEqual(800);
  });

  it('keeps an edited photo up to DEFAULT_PHOTO_SIDE (it was 1600), in its own shape', async () => {
    const edited = await processEditedPhoto(await tallPhoto(2400, 4000));
    const out = await sharp(edited.data).metadata();
    expect(out.height).toBe(DEFAULT_PHOTO_SIDE);
    expect(out.width).toBe(Math.round((2400 / 4000) * DEFAULT_PHOTO_SIDE));
  });

  it('sends Square a large JPEG for a finished photo', async () => {
    const sent = await processForSquare(await tallPhoto(3000, 4000));
    const out = await sharp(sent.data).metadata();
    expect(sent.contentType).toBe('image/jpeg');
    expect(Math.max(out.width, out.height)).toBeGreaterThan(2000);
  });
});

describe('the photo size the shop chose', () => {
  const longest = async (photo: Buffer) => {
    const { width, height } = await sharp(photo).metadata();
    return Math.max(width, height);
  };

  it.each(PHOTO_SIDES)('keeps a bigger photo at %i px, in its own shape', async (side) => {
    const photo = await tallPhoto(500, 5000);
    const edited = await sharp((await processEditedPhoto(photo, side)).data).metadata();
    expect([edited.width, edited.height]).toEqual([Math.round(side / 10), side]);
    // the plain edges are trimmed first, which leaves a product of 300 x 4000
    expect(await longest((await processForSquare(photo, side)).data)).toBe(Math.min(side, 4000));
  });

  it('never enlarges a small photo, and forwards a finished one, whatever the size', async () => {
    const small = await tallPhoto(600, 800);
    for (const side of PHOTO_SIDES) {
      expect((await processEditedPhoto(small, side)).data).toBe(small);
      expect(await longest(await processProductPhoto(small, side))).toBeLessThanOrEqual(800);
    }
  });

  it('is High when nothing was chosen', async () => {
    const photo = await tallPhoto(500, 5000);
    expect(await processEditedPhoto(photo)).toEqual(await processEditedPhoto(photo, 3072));
    expect(await processForSquare(photo)).toEqual(await processForSquare(photo, 3072));
  });

  it('keeps a see-through photo it has to save again at 3072 px at most, and forwards a finished one', async () => {
    const clear = sharp({
      create: {
        width: 4000,
        height: 100,
        channels: 4,
        background: { r: 9, g: 9, b: 9, alpha: 0 },
      },
    });
    const webp = await clear.clone().webp().toBuffer();
    expect(await longest((await processEditedPhoto(webp, 4096)).data)).toBe(3072);
    expect(await longest((await processEditedPhoto(webp, 2048)).data)).toBe(2048);
    const png = await clear.clone().png().toBuffer();
    expect((await processForSquare(png, 4096)).data).toBe(png);
  });

  it('makes a see-through picture smaller when its PNG is more than Square takes', async () => {
    const side = 2400;
    const grain = await sharp(randomBytes(side * side * 4), {
      raw: { width: side, height: side, channels: 4 },
    })
      .webp({ quality: 40 })
      .toBuffer();
    const sent = await processEditedPhoto(grain, 4096);
    expect(sent.contentType).toBe('image/png');
    expect(sent.data.length).toBeLessThanOrEqual(SQUARE_PHOTO_BYTES);
    expect(await longest(sent.data)).toBeLessThan(side);
  }, 60_000);
});

describe('photos that are already finished reach Square as they are', () => {
  afterEach(() => vi.unstubAllEnvs());

  /** A block on a see-through picture: a cut-out, as the photo computer sends it. */
  const cutout = (side = 400) =>
    sharp({
      create: {
        width: side,
        height: side,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    }).composite([
      {
        input: {
          create: { width: 200, height: 200, channels: 3, background: { r: 200, g: 40, b: 90 } },
        },
        left: 100,
        top: 100,
      },
    ]);
  /** A PNG with an alpha channel in which nothing is see-through, and plain edges: a screenshot, for example. */
  const opaqueWithAlpha = async () =>
    sharp(await tallPhoto(600, 800))
      .ensureAlpha()
      .png()
      .toBuffer();
  const carriesNothing = async (photo: Buffer) => {
    const { exif, xmp, iptc, orientation } = await sharp(photo).metadata();
    return [exif, xmp, iptc, orientation].every((part) => part === undefined);
  };
  /** A phone's GPS position, as sharp writes it into a file. */
  const GPS = { IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 2/1 0/1' } };

  it('forwards an edited JPEG and an edited PNG, see-through or not', async () => {
    const jpeg = await tallPhoto(1500, 2000);
    expect(await processEditedPhoto(jpeg)).toEqual({ data: jpeg, contentType: 'image/jpeg' });
    for (const png of [await cutout().png().toBuffer(), await opaqueWithAlpha()]) {
      const sent = await processEditedPhoto(png);
      expect(sent.data).toBe(png);
      expect(sent.contentType).toBe('image/png');
    }
  });

  it("forwards a new product's see-through PNG", async () => {
    const png = await cutout().png().toBuffer();
    const sent = await processForSquare(png);
    expect(sent.data).toBe(png);
    expect(sent.contentType).toBe('image/png');
  });

  it("trims a new product's PNG that has an alpha channel but nothing see-through, as before", async () => {
    const sent = await processForSquare(await opaqueWithAlpha());
    const out = await sharp(sent.data).metadata();
    expect(sent.contentType).toBe('image/jpeg');
    expect(out.width).toBeLessThan(400);
  });

  it("trims a new product's JPEG unless PHOTO_FORWARD_JPEGS is on", async () => {
    const jpeg = await tallPhoto(600, 800);
    vi.stubEnv('PHOTO_FORWARD_JPEGS', '');
    const trimmed = await processForSquare(jpeg);
    expect(trimmed.data).toEqual(await processProductPhoto(jpeg));
    expect((await sharp(trimmed.data).metadata()).width).toBeLessThan(400);

    vi.stubEnv('PHOTO_FORWARD_JPEGS', 'on');
    expect((await processForSquare(jpeg)).data).toBe(jpeg);
    const withPlace = await sharp(jpeg).withExif(GPS).toBuffer();
    const sent = await processForSquare(withPlace);
    expect((await sharp(sent.data).metadata()).width).toBeLessThan(400);
    expect(await carriesNothing(sent.data)).toBe(true);
  });

  it('makes a photo with a place in it again, without the place', async () => {
    for (const photo of [
      await sharp(await tallPhoto(600, 800))
        .withExif(GPS)
        .toBuffer(),
      await cutout().withExif(GPS).png().toBuffer(),
    ]) {
      expect((await sharp(photo).metadata()).exif).toBeDefined();
      for (const send of [processEditedPhoto, processForSquare]) {
        const sent = await send(photo);
        expect(sent.data).not.toEqual(photo);
        expect(await carriesNothing(sent.data)).toBe(true);
      }
    }
  });

  it('makes a photo that was cut short again too, without the place in it', async () => {
    const whole = await sharp(await tallPhoto(600, 800))
      .withExif(GPS)
      .toBuffer();
    const damaged = whole.subarray(0, Math.round(whole.length * 0.6));
    expect((await sharp(damaged).metadata()).exif).toBeDefined();
    for (const send of [processEditedPhoto, processForSquare])
      expect(await carriesNothing((await send(damaged)).data)).toBe(true);
  });

  it('refuses a photo it cannot read instead of sending the original, and goes on with the next', async () => {
    const withPlace = await sharp(await tallPhoto(600, 800))
      .withExif(GPS)
      .toBuffer();
    const headerOnly = withPlace.subarray(0, 400);
    for (const send of [processEditedPhoto, processForSquare])
      await expect(send(headerOnly)).rejects.toThrow('cannot be read');
    expect((await processForSquare(withPlace)).contentType).toBe('image/jpeg');
  });

  it('turns a photo upright, scales a big one down and saves a WebP as a JPEG', async () => {
    const lying = await sharp(await tallPhoto(800, 600))
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const upright = await sharp((await processEditedPhoto(lying)).data).metadata();
    expect([upright.width, upright.height, upright.orientation]).toEqual([600, 800, undefined]);

    const big = await processEditedPhoto(
      await cutout(DEFAULT_PHOTO_SIDE + 100)
        .png()
        .toBuffer(),
    );
    expect((await sharp(big.data).metadata()).width).toBe(DEFAULT_PHOTO_SIDE);

    const webp = await sharp(await tallPhoto(600, 800))
      .webp()
      .toBuffer();
    const saved = await processEditedPhoto(webp);
    expect(saved.contentType).toBe('image/jpeg');
    expect((await sharp(saved.data).metadata()).format).toBe('jpeg');
  });

  it('handles several photos at once without any waiting for itself', async () => {
    const png = await opaqueWithAlpha();
    const jpeg = await tallPhoto(600, 800);
    const sent = await Promise.all([png, jpeg, png, jpeg].map((photo) => processForSquare(photo)));
    expect(sent.map((s) => s.contentType)).toEqual(Array(4).fill('image/jpeg'));
  });
});

describe("eBay's copy of a photo", () => {
  const corner = async (photo: Buffer) => [
    ...(await sharp(photo).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer()),
  ];

  it('is a finished JPEG as it is, byte for byte', async () => {
    const jpeg = await tallPhoto(1500, 2000);
    expect(await ebayCopy(jpeg)).toBe(jpeg);
  });

  it('is made again, on white, for a PNG, see-through or not', async () => {
    const clear = await sharp({
      create: { width: 40, height: 60, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();
    const opaque = await sharp(await tallPhoto(600, 800))
      .png()
      .toBuffer();
    for (const png of [clear, opaque])
      expect((await sharp(await ebayCopy(png)).metadata()).format).toBe('jpeg');
    expect(await corner(await ebayCopy(clear))).toEqual([255, 255, 255]);
  });

  it('is turned upright', async () => {
    const lying = await sharp(await tallPhoto(800, 600))
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const { width, height, orientation } = await sharp(await ebayCopy(lying)).metadata();
    expect([width, height, orientation]).toEqual([600, 800, undefined]);
  });

  it('never carries the place a photo was taken', async () => {
    const withPlace = await sharp(await tallPhoto(600, 800))
      .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 2/1 0/1' } })
      .toBuffer();
    expect((await sharp(withPlace).metadata()).exif).toBeDefined();
    const copy = await ebayCopy(withPlace);
    expect(copy).not.toEqual(withPlace);
    expect((await sharp(copy).metadata()).exif).toBeUndefined();
  });

  it('is made again, at its full size, for a photo bigger than any the shop keeps', async () => {
    const big = await tallPhoto(200, 5000);
    const copy = await ebayCopy(big);
    expect(copy).not.toEqual(big);
    expect((await sharp(copy).metadata()).height).toBe(5000);
  });
});

describe('photoForAi', () => {
  const size = async (photo: Buffer) => {
    const { width, height } = await sharp(photo).metadata();
    return [width, height];
  };

  it('shows the AI a big photo at 1200 px, in its own shape', async () => {
    const shown = await photoForAi({
      buffer: await tallPhoto(2304, 3072),
      mimetype: 'image/webp',
    });
    expect(shown.mimetype).toBe('image/jpeg');
    expect(await size(shown.buffer)).toEqual([900, 1200]);
  });

  it('turns a photo upright, as the picture its boxes are painted on is', async () => {
    const buffer = await sharp(await tallPhoto(800, 600))
      .withMetadata({ orientation: 6 })
      .toBuffer();
    expect(await size((await photoForAi({ buffer, mimetype: 'image/jpeg' })).buffer)).toEqual([
      600, 800,
    ]);
  });

  it('leaves a small photo, and one it cannot read, as they are', async () => {
    const small = { buffer: await tallPhoto(900, 1200), mimetype: 'image/jpeg' };
    expect(await photoForAi(small)).toBe(small);
    const broken = { buffer: Buffer.from('x'), mimetype: 'image/png' };
    expect(await photoForAi(broken)).toBe(broken);
  });
});

describe('the photo queue', () => {
  it.each([
    ['the copy for the AI', (photo: Buffer) => photoForAi({ buffer: photo, mimetype: '' })],
    ['the copy for eBay', ebayCopy],
  ])('%s waits for the photo being worked on', async (_name, make) => {
    // a PNG: a finished JPEG goes to eBay as it is, without waiting
    const photo = await sharp(await tallPhoto(1500, 2000))
      .png()
      .toBuffer();
    const order: string[] = [];
    let finish = () => {};
    const working = oneAtATime(() => new Promise<void>((done) => (finish = done))).then(() =>
      order.push('working'),
    );
    const copy = make(photo).then(() => order.push('copy'));
    await new Promise((r) => setTimeout(r, 500));
    finish();
    await Promise.all([working, copy]);
    expect(order).toEqual(['working', 'copy']);
  });
});
