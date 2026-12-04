import { AppError } from '../../../common/errors.js';
import { isProduction } from '../../../config/app.config.js';

/**
 * What a product's 3D model is, said to shoppers with it: built from photos of the box's faces, measured from many photos (a scan), or made
 * by AI from photos.
 */
export const MODEL_KINDS = ['box', 'scan', 'ai'] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];

export const MAX_MODEL_URL = 2000;
export const MIN_MODEL_LABEL = 10;
export const MAX_MODEL_LABEL = 300;
export const MIN_HEIGHT_MM = 5;
export const MAX_HEIGHT_MM = 3000;

/**
 * A web address the shop will hand to shoppers' browsers: https, at most 2,000 characters, no name or password in it. Outside production
 * an address on this computer (http://localhost, http://127.0.0.1) is accepted too, for local testing. The address is never fetched here.
 */
function webAddress(value: unknown, what: string): URL {
  if (typeof value !== 'string' || !value.trim()) throw new AppError(`Send the ${what}'s address.`);
  const text = value.trim();
  if (text.length > MAX_MODEL_URL)
    throw new AppError(`The ${what}'s address is longer than ${MAX_MODEL_URL} characters.`);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new AppError(`The ${what}'s address is not a web address.`);
  }
  const localDev =
    !isProduction() &&
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  if (url.protocol !== 'https:' && !localDev)
    throw new AppError(`The ${what}'s address must start with https://`);
  if (url.username || url.password)
    throw new AppError(`The ${what}'s address must not hold a name or password.`);
  return url;
}

/** The model file's address: a .glb file (the path ends in .glb; a query after it is fine). */
export function modelUrl(value: unknown): string {
  const url = webAddress(value, 'model file');
  if (!/\.glb$/i.test(url.pathname))
    throw new AppError("The model file's address must end in .glb.");
  return (value as string).trim();
}

/** An optional still picture of the model, shown before it loads; blank or missing is none. */
export function posterUrl(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  webAddress(value, 'picture');
  return (value as string).trim();
}

export function modelKind(value: unknown): ModelKind {
  if (typeof value !== 'string' || !(MODEL_KINDS as readonly string[]).includes(value))
    throw new AppError(`"kind" must be one of: ${MODEL_KINDS.join(', ')}.`);
  return value as ModelKind;
}

/**
 * The sentence shown to shoppers with the model, saying what it is: 10 to 300 characters, counted as the database counts them (an emoji
 * is one character, not two UTF-16 units).
 */
export function modelLabel(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  const chars = [...text].length;
  if (chars < MIN_MODEL_LABEL || chars > MAX_MODEL_LABEL)
    throw new AppError(
      `Write the sentence shown with the model (${MIN_MODEL_LABEL} to ${MAX_MODEL_LABEL} characters).`,
    );
  return text;
}

/** The item's real height in millimetres, a whole number from 5 to 3000; null (or left out) when it is not known. */
export function heightMm(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_HEIGHT_MM ||
    value > MAX_HEIGHT_MM
  )
    throw new AppError(
      `"heightMm" must be a whole number of millimetres from ${MIN_HEIGHT_MM} to ${MAX_HEIGHT_MM}, or null.`,
    );
  return value;
}
