import { AppError } from '../../../common/errors.js';
import { OptionalText, Rule, Text } from '../../../common/validation/decorators.js';
import { MAX_PART_BYTES } from '../release-files.js';

export const TAG = /^\d{4}\.\d{2}\.\d{2}\.\d{4}-[0-9a-f]{7,40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_PARTS = 20;

/** A new shop's update key: the shop's name, to know which key to revoke later. */
export class NewKeyDto {
  @Text('shop', 120)
  shop!: string;
}

export interface PartInput {
  sha256: string;
  size: number;
}

const sha = (value: unknown, what: string) => {
  if (typeof value !== 'string' || !SHA256.test(value))
    throw new AppError(`The ${what} must be a SHA-256 in hex.`);
  return value;
};
const bytes = (value: unknown, what: string, max = Number.MAX_SAFE_INTEGER) => {
  if (!Number.isSafeInteger(value) || (value as number) <= 0 || (value as number) > max)
    throw new AppError(`The ${what} must be a whole number of bytes from 1 to ${max}.`);
  return value as number;
};

/** A release to upload: the zip's checksum and size, and each part's, in order (installer/updates.mjs sends it). */
export class NewReleaseDto {
  @Rule((v) => {
    if (typeof v !== 'string' || !TAG.test(v))
      throw new AppError('The tag must look like 2026.12.01.1803-1b63871 (npm run pack:app).');
    return v;
  })
  tag!: string;

  @Rule((v) => sha(v, 'sha256'))
  sha256!: string;

  @Rule((v) => bytes(v, 'size'))
  size!: number;

  @Rule((v) => {
    if (!Array.isArray(v) || !v.length || v.length > MAX_PARTS)
      throw new AppError(`A release has from 1 to ${MAX_PARTS} parts.`);
    return v.map((p: unknown, i) => {
      const part = (p ?? {}) as Record<string, unknown>;
      return {
        sha256: sha(part.sha256, `part ${i + 1}'s sha256`),
        size: bytes(part.size, `part ${i + 1}'s size`, MAX_PART_BYTES),
      };
    });
  })
  parts!: PartInput[];

  @OptionalText(2000)
  notes: string | null = null;
}
