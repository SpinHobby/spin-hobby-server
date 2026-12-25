import sharp from 'sharp';
import { MAX_IMAGE_BYTES } from '../../integrations/storage/storage.service.js';

export interface PhotoFile {
  data: Buffer;
  contentType: string;
}

const PNG_SIGNATURE_BYTES = 8;
/** The parts of a PNG that hold the picture and its colours. Text, dates and EXIF have parts of their own, which are not here. */
const PNG_PICTURE_PARTS = new Set([
  'IHDR',
  'PLTE',
  'tRNS',
  'sRGB',
  'iCCP',
  'sBIT',
  'bKGD',
  'pHYs',
  'IDAT',
]);

/** Whether a PNG holds a picture and nothing else, up to its last byte. */
function isBarePng(png: Buffer): boolean {
  let at = PNG_SIGNATURE_BYTES;
  while (at + 12 <= png.length) {
    const type = png.toString('latin1', at + 4, at + 8);
    if (type === 'IEND') return at + 12 === png.length;
    if (!PNG_PICTURE_PARTS.has(type)) return false;
    at += 12 + png.readUInt32BE(at);
  }
  return false;
}

const JPEG_END = 0xd9;
const JPEG_SCAN = 0xda;
/** Frame headers (baseline, extended, progressive), Huffman tables, the scan, quantisation tables, the restart interval. */
const JPEG_PICTURE_PARTS = new Set([0xc0, 0xc1, 0xc2, 0xc4, JPEG_SCAN, 0xdb, 0xdd]);
/** Application parts are told apart by the name they start with: APP1, for one, holds EXIF or XMP. */
const JPEG_NAMED_PARTS: Record<number, string> = { 0xe0: 'JFIF\0', 0xe2: 'ICC_PROFILE\0' };

/** Where the packed pixels that start at `from` end: at the first marker that is not an escaped 0xff or a restart. */
function endOfScan(jpeg: Buffer, from: number): number {
  let at = jpeg.indexOf(0xff, from);
  while (at >= 0) {
    const next = jpeg[at + 1];
    if (next !== 0 && !(next >= 0xd0 && next <= 0xd7)) return at;
    at = jpeg.indexOf(0xff, at + 2);
  }
  return jpeg.length;
}

/** Whether a JPEG holds a picture and nothing else, up to its last byte (phones add a second picture or a video after the first one). */
function isBareJpeg(jpeg: Buffer): boolean {
  let at = 2;
  while (at + 2 <= jpeg.length && jpeg[at] === 0xff) {
    const marker = jpeg[at + 1];
    if (marker === JPEG_END) return at + 2 === jpeg.length;
    if (at + 4 > jpeg.length) return false;
    const name = JPEG_NAMED_PARTS[marker];
    const isPicture = name
      ? jpeg.toString('latin1', at + 4, at + 4 + name.length) === name
      : JPEG_PICTURE_PARTS.has(marker);
    if (!isPicture) return false;
    at += 2 + jpeg.readUInt16BE(at + 2);
    if (marker === JPEG_SCAN) at = endOfScan(jpeg, at);
  }
  return false;
}

/** The red of sRGB as a colour profile writes it (X, in the profile's own D50 white). Wider colours have a clearly larger one. */
const SRGB_RED_X = 0.436;

/** Whether an embedded colour profile is sRGB, whatever its name: read from its red. */
function isSrgbProfile(icc: Buffer): boolean {
  const TAGS_AT = 128;
  const tags = icc.readUInt32BE(TAGS_AT);
  for (let i = 0; i < tags; i++) {
    const tag = TAGS_AT + 4 + i * 12;
    if (tag + 12 > icc.length) return false; // a damaged profile: its list is longer than the file
    if (icc.toString('latin1', tag, tag + 4) !== 'rXYZ') continue;
    const redX = icc.readInt32BE(icc.readUInt32BE(tag + 4) + 8) / 65536;
    return Math.abs(redX - SRGB_RED_X) < 0.01;
  }
  return false;
}

/**
 * The photo as it is, when nothing is left to do to it: a JPEG or PNG within `maxSide` and the shop's size limit, in sRGB, that holds the
 * picture and nothing else. Null for any other, which must be made again: that is also what takes out everything a camera wrote into the file
 * (EXIF, XMP and IPTC can all say where the photo was taken), so a part this does not know counts as one. Only the file's header is read and
 * its parts are listed; the picture is not unpacked.
 */
export async function finishedPhoto(photo: Buffer, maxSide: number): Promise<PhotoFile | null> {
  if (photo.length > MAX_IMAGE_BYTES) return null;
  try {
    const { format, width, height, space, icc } = await sharp(photo).metadata();
    if (Math.max(width, height) > maxSide || space === 'cmyk') return null;
    if (icc && !isSrgbProfile(icc)) return null;
    if (format === 'png' && isBarePng(photo)) return { data: photo, contentType: 'image/png' };
    if (format === 'jpeg' && isBareJpeg(photo)) return { data: photo, contentType: 'image/jpeg' };
  } catch {
    /* not a picture sharp can read */
  }
  return null;
}
