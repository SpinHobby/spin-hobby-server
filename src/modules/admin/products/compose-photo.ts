import sharp, { type OutputInfo, type Sharp } from 'sharp';
import { AppError } from '../../../common/errors.js';
import { oneAtATime } from '../../../common/photo-queue.js';
import { photoBlendOn } from '../../../config/storage.config.js';
import { MAX_IMAGE_BYTES } from '../../../integrations/storage/storage.service.js';
import { finishedPhoto } from '../../cashier/finished-photo.js';
import { plainJpeg } from '../../cashier/image-processing.js';
import { blendOnBackground } from './blend-photo.js';

/** The finished photo is a square this many pixels wide (it was 1600: spin-hobby#110), whatever photo size the shop chose: the product is
 *  scaled to fill the square, so a bigger one would only enlarge it, and this work already needs the most memory of all photo steps. */
export const PHOTO_SIZE = 3072;
/** Space left around the product on each side, as a share of the square (the admin's preview uses the same). */
export const PHOTO_PADDING = 0.08;
/**
 * The soft shadow: the product's outline at this strength, blurred and moved down by these shares of the square.
 *
 * The photo computer makes the transparent photo with the same numbers (gleamshelf `apps/local/src/finishedphoto.ts`): change both together,
 * with the example both repositories test (`test/fixtures/finished-photo`).
 */
export const PHOTO_SHADOW = { strength: 0.22, blur: 1 / 80, offset: 1 / 100 };

/**
 * A product photo made from Gleamshelf's cut-out (the product alone on a transparent background): the product, scaled to fit inside the padding and
 * centred, with a soft shadow below it, on white; or blended into the shop's background (scaled to fill the square, cropped from the centre) the
 * way the website shows it (blend-photo.ts: standing low on the table, contact and cast shadows, light gently matched). The product's own pixels
 * are only scaled, placed and (on a background) gently tinted, never redrawn.
 */
export async function composeOnBackground(
  cutout: Buffer,
  background: Buffer | null,
  size = PHOTO_SIZE,
): Promise<Buffer> {
  return oneAtATime(() => placeCutout(cutout, background, size, false));
}

/**
 * The product photo as the shop keeps it: the cut-out placed the same way (scaled into the padding, centred, with its soft shadow) on a transparent
 * square, as a PNG. Wherever it is shown, the shop's background shows through, so one setting changes the background of every such photo.
 */
export async function transparentPhoto(cutout: Buffer, size = PHOTO_SIZE): Promise<Buffer> {
  return oneAtATime(() => placeCutout(cutout, null, size, true));
}

/**
 * The blended look (blend-photo.ts) is made only where PHOTO_BLEND=on. It works on the whole 2000 px square as numbers and needs several
 * hundred MB for one photo, more than a small server has: the live server restarted out of memory the day it arrived (2026-12-11). Without
 * the switch a product is placed on the background the plain way below (centred, with its soft outline shadow), as before.
 */
const blendIsOn = (): boolean => photoBlendOn();

async function placeCutout(
  cutout: Buffer,
  background: Buffer | null,
  size: number,
  transparent: boolean,
): Promise<Buffer> {
  const inner = Math.round(size * (1 - 2 * PHOTO_PADDING));
  let product: { data: Buffer; info: OutputInfo };
  try {
    product = await sharp(cutout)
      .ensureAlpha()
      .trim({ threshold: 0 })
      .resize({ width: inner, height: inner, fit: 'inside' })
      .png()
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw new AppError('The cut-out of this photo could not be read.', 422);
  }
  const { width, height } = product.info;
  const left = Math.round((size - width) / 2);
  const top = Math.round((size - height) / 2);
  if (background && !transparent && blendIsOn())
    return blendedOnBackground(product.data, left, top, background, size);

  // the shadow: the product's outline, faint and blurred, a little lower (as on Gleamshelf's own studio square)
  const blur = Math.max(2, Math.round(size * PHOTO_SHADOW.blur));
  const offset = Math.round(size * PHOTO_SHADOW.offset);
  const pad = blur * 3;
  // the outline is padded and faded here, not with sharp's own steps: those run in sharp's fixed order (the alpha would be taken out after the
  // border was added, so the border would be opaque)
  const alpha = await sharp(product.data).extractChannel('alpha').raw().toBuffer();
  const sw = width + 2 * pad;
  const sh = height + 2 * pad;
  const faded = Buffer.alloc(sw * sh);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      faded[(y + pad) * sw + x + pad] = Math.round(alpha[y * width + x] * PHOTO_SHADOW.strength);
  // (blurring gives back three channels even for one)
  const blurred = await sharp(faded, { raw: { width: sw, height: sh, channels: 1 } })
    .blur(blur)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const stride = blurred.info.channels;
  // black pixels whose see-through-ness is the blurred outline
  const rgba = Buffer.alloc(sw * sh * 4);
  for (let i = 0; i < sw * sh; i++) rgba[i * 4 + 3] = blurred.data[i * stride]!;
  const shadow = await sharp(rgba, { raw: { width: sw, height: sh, channels: 4 } })
    .png()
    .toBuffer();

  let base: Sharp;
  if (transparent) {
    base = sharp({
      create: {
        width: size,
        height: size,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    });
  } else if (background) {
    try {
      base = sharp(
        await sharp(background)
          .rotate()
          .resize(size, size, { fit: 'cover' })
          .flatten({ background: '#ffffff' })
          .toBuffer(),
      );
    } catch {
      throw new AppError('The background picture could not be read.', 422);
    }
  } else {
    base = sharp({ create: { width: size, height: size, channels: 3, background: '#ffffff' } });
  }
  const placed = base.composite([
    { input: shadow, left: left - pad, top: top - pad + offset },
    { input: product.data, left, top },
  ]);
  return transparent ? placed.png().toBuffer() : placed.jpeg({ quality: 92 }).toBuffer();
}

/**
 * The product blended into a background, as the website shows it (blend-photo.ts): standing low on the table with a contact and a cast shadow, its
 * light matched to the background, no outline shadow.
 */
async function blendedOnBackground(
  product: Buffer,
  left: number,
  top: number,
  background: Buffer,
  size: number,
): Promise<Buffer> {
  const square = await sharp({
    create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([{ input: product, left, top }])
    .raw()
    .toBuffer();
  let back: Buffer;
  try {
    back = await sharp(background)
      .rotate()
      .resize(size, size, { fit: 'cover' })
      .flatten({ background: '#ffffff' })
      .ensureAlpha()
      .raw()
      .toBuffer();
  } catch {
    throw new AppError('The background picture could not be read.', 422);
  }
  const pixels = (b: Buffer) => ({ w: size, h: size, d: new Uint8ClampedArray(b) });
  const out = blendOnBackground(pixels(square), pixels(back));
  if (!out)
    return sharp(back, { raw: { width: size, height: size, channels: 4 } })
      .jpeg({ quality: 92 })
      .toBuffer();
  return sharp(Buffer.from(out.d.buffer), { raw: { width: size, height: size, channels: 4 } })
    .removeAlpha()
    .jpeg({ quality: 92 })
    .toBuffer();
}

/** Whether a picture has see-through pixels: a cut-out must (a photo on its white square is not one). */
export async function hasTransparency(bytes: Buffer): Promise<boolean> {
  try {
    const image = sharp(bytes);
    const { hasAlpha } = await image.metadata();
    return !!hasAlpha && !(await oneAtATime(() => image.stats())).isOpaque;
  } catch {
    return false;
  }
}

/**
 * The finished transparent photo, already made by the photo computer (`transparent` with a result): what `transparentPhoto` would make from the
 * cut-out sent with it, kept and used exactly as it was sent. Only the file's header and its list of parts are read, never the pixels: unpacking
 * them is the memory this saves. Anything else is refused: a wrong one would go to the shop as it is.
 */
export async function receivedTransparent(
  file: { buffer: Buffer; mimetype: string } | null,
  cutout: unknown,
): Promise<Buffer | null> {
  if (!file) return null;
  const refuse = (why: string) => new AppError(`The transparent photo ${why}.`);
  if (!cutout) throw refuse('must come with its cut-out');
  if (file.buffer.length > MAX_IMAGE_BYTES) throw refuse('must be under 5 MB');
  const meta =
    file.mimetype === 'image/png' && file.buffer.length > 0
      ? await sharp(file.buffer)
          .metadata()
          .catch(() => null)
      : null;
  if (meta?.format !== 'png') throw refuse('must be a PNG image');
  if (meta.width !== PHOTO_SIZE || meta.height !== PHOTO_SIZE)
    throw refuse(`must be ${PHOTO_SIZE} by ${PHOTO_SIZE} pixels`);
  if (!meta.hasAlpha) throw refuse('has no transparent background');
  if (!(await finishedPhoto(file.buffer, PHOTO_SIZE)))
    throw refuse('must be a whole sRGB PNG file with the picture only, no text or camera details');
  return file.buffer;
}

/** A crop smaller than this on either side, in pixels, shows nothing. */
const MIN_CROP_SIDE = 16;

/**
 * The same crop, already made by the photo computer (`cropped` with a listing result): a JPEG, kept as it was sent when it holds the picture
 * and nothing else, so it is not unpacked here. Any other JPEG is made again, which takes out what the camera wrote into it (its place too).
 */
export async function receivedCrop(file: { buffer: Buffer; mimetype: string }): Promise<Buffer> {
  // (sharp throws at once on an empty file, before there is a promise to catch)
  const meta =
    file.mimetype === 'image/jpeg' && file.buffer.length > 0
      ? await sharp(file.buffer)
          .metadata()
          .catch(() => null)
      : null;
  if (meta?.format !== 'jpeg') throw new AppError('The cropped photo must be a JPEG image.');
  if (Math.min(meta.width, meta.height) < MIN_CROP_SIDE)
    throw new AppError(`The cropped photo must be at least ${MIN_CROP_SIDE} pixels a side.`);
  try {
    return await plainJpeg(file.buffer);
  } catch {
    throw new AppError('The cropped photo cannot be read.');
  }
}

/**
 * The photo as it was taken, cropped to the product with a little room around it: no AI, no repainting, nothing taken off. `rect` is where the
 * product is, as fractions of the (upright) photo; `margin` is added on each side as a fraction of the product's own size.
 */
export async function cropToProduct(
  photo: Buffer,
  rect: { x: number; y: number; width: number; height: number },
  margin = 0.04,
): Promise<Buffer> {
  return oneAtATime(() => cropped(photo, rect, margin));
}

async function cropped(
  photo: Buffer,
  rect: { x: number; y: number; width: number; height: number },
  margin: number,
): Promise<Buffer> {
  const upright = await sharp(photo).rotate().toBuffer({ resolveWithObject: true });
  const { width: W, height: H } = upright.info;
  const left = Math.max(0, Math.floor((rect.x - rect.width * margin) * W));
  const top = Math.max(0, Math.floor((rect.y - rect.height * margin) * H));
  const right = Math.min(W, Math.ceil((rect.x + rect.width * (1 + margin)) * W));
  const bottom = Math.min(H, Math.ceil((rect.y + rect.height * (1 + margin)) * H));
  if (right - left < MIN_CROP_SIDE || bottom - top < MIN_CROP_SIDE)
    throw new AppError('The product is too small in this photo to crop.', 422);
  return sharp(upright.data)
    .extract({ left, top, width: right - left, height: bottom - top })
    .jpeg({ quality: 92 })
    .toBuffer();
}
