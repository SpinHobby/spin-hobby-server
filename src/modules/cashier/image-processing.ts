import { Logger } from '@nestjs/common';
import sharp from 'sharp';
import { AppError } from '../../common/errors.js';
import { oneAtATime } from '../../common/photo-queue.js';
import { DEFAULT_PHOTO_SIDE, PHOTO_SIDES, type PhotoSide } from '../../common/photo-side.js';
import { forwardJpegPhotos } from '../../config/storage.config.js';
import { fitUnderLimit } from '../../integrations/storage/storage.service.js';
import { finishedPhoto, type PhotoFile } from './finished-photo.js';

const logger = new Logger('ImageProcessing');
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The largest file Square takes for a catalog photo ("The maximum file size is 15MB", CreateCatalogImage); it states no limit in pixels. */
export const SQUARE_PHOTO_BYTES = 15_000_000;
/**
 * The longest side of a see-through photo that has to be saved again, also when the shop keeps bigger ones. Square takes no WebP, and as a
 * PNG one of 4096 px is about 20 MB: it would be packed several times to get it under Square's limit, holding up every other photo.
 */
const MAX_RESAVED_PNG_SIDE = 3072;
// Matches the storefront's off-white page background ($neutral-50) so product
// photos blend into the page instead of showing a hard white/gray box edge.
const BACKGROUND = { r: 250, g: 250, b: 250, alpha: 1 };
// A slightly damaged photo is still a usable one: it is read as far as it goes.
const READ_DAMAGED = { failOn: 'none' } as const;

/** The original is never sent in place of a photo that cannot be read: it would take along all the camera wrote into it, its location too. */
function unreadable(error: unknown): AppError {
  logger.error(`Error processing photo: ${errorText(error)}`);
  return new AppError('That photo cannot be read. Save it as a JPEG or PNG and try again.');
}

// Cleans up a cashier-captured photo for the storefront: auto-orients from
// EXIF, trims uniform-color table/background edges where present, and
// composites onto a consistent square canvas so cards look uniform instead
// of like random phone snapshots of wildly different sizes and crops. This
// only reframes the photo - it never alters the item itself, so it stays
// accurate to what actually ships.
//
// Deliberately does NOT auto-adjust brightness/contrast: sharp's normalize()
// was tried and rejected here - on photos with any real lighting gradient
// (i.e. most phone photos under directional light, not a lightbox) it
// crushes shadows toward black rather than helping, which looked worse than
// the original. A real lighting fix needs proper white-balance/exposure
// logic, not a blind histogram stretch - not worth the risk for now.
export interface ArtworkCrop {
  x: number; // fraction of width, 0-1
  y: number; // fraction of height, 0-1
  width: number; // fraction of width, 0-1
  height: number; // fraction of height, 0-1
  rotationDegrees: number; // clockwise, to straighten after cropping
}

// Extracts a sub-region of a photo (the AI-located artwork panel on a sealed
// box, e.g.) and straightens it. Crops BEFORE rotating - the box coordinates
// come from the model looking at the original, unrotated photo, so cropping
// first with a small margin (already baked into the coordinates upstream)
// keeps the panel fully inside the frame even after the straightening
// rotation nudges it. Falls back to the original buffer on any failure,
// so a best-effort cleanup step never fails the whole save.
export async function cropToArtworkRegion(buffer: Buffer, crop: ArtworkCrop): Promise<Buffer> {
  return oneAtATime(() => artworkRegion(buffer, crop));
}

async function artworkRegion(buffer: Buffer, crop: ArtworkCrop): Promise<Buffer> {
  try {
    const oriented = sharp(buffer).rotate();
    const meta = await oriented.metadata();
    const width = meta.width;
    const height = meta.height;
    if (!width || !height) return buffer;

    const left = Math.round(crop.x * width);
    const top = Math.round(crop.y * height);
    const extractWidth = Math.max(1, Math.min(width - left, Math.round(crop.width * width)));
    const extractHeight = Math.max(1, Math.min(height - top, Math.round(crop.height * height)));

    let working = sharp(await oriented.toBuffer()).extract({
      left,
      top,
      width: extractWidth,
      height: extractHeight,
    });

    if (Math.abs(crop.rotationDegrees) >= 0.5) {
      working = sharp(await working.toBuffer()).rotate(crop.rotationDegrees, {
        background: BACKGROUND,
      });
    }

    return await working.toBuffer();
  } catch (error) {
    logger.error(`Error cropping artwork region, using original photo: ${errorText(error)}`);
    return buffer;
  }
}

/** The longest side of a photo the AI looks at. It is paid by the size of the picture, and the prices on the admin's buttons are for this one. */
export const AI_PHOTO_SIDE = 1200;

/**
 * The photo as the AI is shown it: upright and at most AI_PHOTO_SIDE on the long side. Boxes it answers with are fractions of the photo, so
 * they fit the full-size one too. One that is already so goes as it is, and so does one that cannot be read (the AI then says so).
 */
export async function photoForAi(photo: {
  buffer: Buffer;
  mimetype: string;
}): Promise<{ buffer: Buffer; mimetype: string }> {
  try {
    const { width, height, orientation = 1 } = await sharp(photo.buffer).metadata();
    if (Math.max(width, height) <= AI_PHOTO_SIDE && orientation === 1) return photo;
    const buffer = await oneAtATime(() =>
      sharp(photo.buffer, READ_DAMAGED)
        .rotate()
        .resize({
          width: AI_PHOTO_SIDE,
          height: AI_PHOTO_SIDE,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 90 })
        .toBuffer(),
    );
    return { buffer, mimetype: 'image/jpeg' };
  } catch {
    return photo;
  }
}

/** The largest size a shop can keep its photos at. eBay's copies are never made smaller, so the shop's own choice does not matter to them. */
const LARGEST_PHOTO_SIDE = Math.max(...PHOTO_SIDES);

/**
 * eBay's own copy of a photo: upright, on white (eBay shows no transparency), at its full size. A finished JPEG is all that already, so it
 * goes as it is, without being unpacked. Anything else is made again, which also takes out what the camera wrote into it.
 */
export async function ebayCopy(photo: Buffer): Promise<Buffer> {
  return plainJpeg(photo);
}

/** A photo as an upright JPEG at its full size that holds the picture and nothing else: as it is when it is one already, else made again. */
export async function plainJpeg(photo: Buffer): Promise<Buffer> {
  const finished = await finishedPhoto(photo, LARGEST_PHOTO_SIDE);
  if (finished?.contentType === 'image/jpeg') return finished.data;
  return oneAtATime(() =>
    sharp(photo).rotate().flatten({ background: '#ffffff' }).jpeg({ quality: 92 }).toBuffer(),
  );
}

/**
 * A product photo for the shop: upright, its plain background edges trimmed, at most `maxSide` on the long side (never enlarged), in its own
 * shape. No square canvas: the storefront frames each photo itself (a tall photo starts at the figure's face and can be dragged), so
 * bars round it only cost resolution. Throws when it cannot be read.
 */
export async function processProductPhoto(
  buffer: Buffer,
  maxSide: PhotoSide = DEFAULT_PHOTO_SIDE,
): Promise<Buffer> {
  return oneAtATime(() => trimmedJpeg(buffer, maxSide));
}

async function trimmedJpeg(buffer: Buffer, maxSide: PhotoSide): Promise<Buffer> {
  try {
    let working = sharp(buffer, READ_DAMAGED).rotate();
    try {
      working = sharp(await working.trim({ threshold: 24 }).toBuffer());
    } catch {
      // Trim can fail on near-uniform or already-tightly-cropped photos -
      // fall back to the oriented original rather than failing the save.
    }

    return await working
      .resize({
        width: maxSide,
        height: maxSide,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .flatten({ background: BACKGROUND })
      .jpeg({ quality: 90 })
      .toBuffer();
  } catch (error) {
    throw unreadable(error);
  }
}

/**
 * Prepares a photo the admin edited for Square: upright, at most `maxSide` on the long side, nothing cropped or
 * recoloured (the admin already framed it). One that is already so goes as it is, whatever its transparency. Of the
 * others, a picture with a transparent background stays a PNG; anything else becomes a high-quality JPEG. A small
 * WebP can become a PNG too big for Square, which is then made smaller until it fits. Throws when it cannot be read.
 */
export async function processEditedPhoto(
  buffer: Buffer,
  maxSide: PhotoSide = DEFAULT_PHOTO_SIDE,
): Promise<PhotoFile> {
  const finished = await finishedPhoto(buffer, maxSide);
  if (finished) return finished;
  return oneAtATime(async () => {
    const photo = await savedAgain(buffer, maxSide);
    const data = await fitUnderLimit(photo.data, photo.contentType, SQUARE_PHOTO_BYTES);
    if (!data) throw new AppError('That photo is too big for Square, even made smaller.');
    return { ...photo, data };
  });
}

async function savedAgain(buffer: Buffer, maxSide: PhotoSide): Promise<PhotoFile> {
  try {
    const image = sharp(buffer, READ_DAMAGED).rotate();
    const { hasAlpha } = await image.metadata();
    const seeThrough = hasAlpha && !(await sharp(buffer, READ_DAMAGED).stats()).isOpaque;
    const side = seeThrough ? Math.min(maxSide, MAX_RESAVED_PNG_SIDE) : maxSide;
    const resized = image.resize({
      width: side,
      height: side,
      fit: 'inside',
      withoutEnlargement: true,
    });
    if (seeThrough) return { data: await resized.png().toBuffer(), contentType: 'image/png' };
    return {
      data: await resized.flatten({ background: BACKGROUND }).jpeg({ quality: 92 }).toBuffer(),
      contentType: 'image/jpeg',
    };
  } catch (error) {
    throw unreadable(error);
  }
}

/**
 * What Square receives for a new product's photo: a picture with a transparent background (a cut-out) stays a PNG, as it
 * is when it is already finished, and every other photo gets the usual tidy-up (plain edges trimmed, JPEG). That
 * includes a PNG that could be see-through but is not, such as a screenshot, so its pixels are looked at first. With
 * PHOTO_FORWARD_JPEGS=on a finished JPEG also goes as it is.
 */
export async function processForSquare(
  buffer: Buffer,
  maxSide: PhotoSide = DEFAULT_PHOTO_SIDE,
): Promise<PhotoFile> {
  const finished = await finishedPhoto(buffer, maxSide);
  if (finished?.contentType === 'image/jpeg' && forwardJpegPhotos()) return finished;
  return oneAtATime(async () => {
    try {
      const { hasAlpha } = await sharp(buffer).metadata();
      if (hasAlpha && !(await sharp(buffer, READ_DAMAGED).stats()).isOpaque)
        return finished ?? (await processEditedPhoto(buffer, maxSide));
    } catch {
      /* fall through to the usual processing */
    }
    return { data: await processProductPhoto(buffer, maxSide), contentType: 'image/jpeg' };
  });
}
