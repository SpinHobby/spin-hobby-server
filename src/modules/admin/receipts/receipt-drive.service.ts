import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import { AppError } from '../../../common/errors.js';
import { googleServiceAccountJson, receiptsDriveFolderId } from '../../../config/google.config.js';
import {
  FOLDER_MIME,
  GoogleDriveClient,
  type DriveFile,
} from '../../../integrations/google-drive/google-drive.client.js';
import { MAX_RECEIPT_BYTES, sniffReceipt } from './file-type.js';

/** `missing`: deleted, moved out of the folder, in the bin, or no longer shared with us. `changed`: other content than when it was added. */
export type FileState = 'ok' | 'missing' | 'changed';

/** What is kept about a file when it is added, to know later that it is still the same one. */
export interface KnownFile {
  drive_id: string;
  drive_revision: string | null;
  sha256: string;
  bytes: number;
}

export interface Fingerprint {
  sha256: string;
  crc32: number;
  bytes: number;
  mimeType: string;
}

/** More than this is a wrong folder, not a few years of receipts. */
const MAX_FILES = 10_000;
const MAX_FOLDERS = 500;
const WRONG_KIND = 'This kind of file is not taken. Use a PDF, JPG, PNG, WebP or HEIC.';
const OTHER_KINDS =
  /^(video|audio|text)\/|^application\/(zip|json|msword|rtf|vnd\.(ms-|openxmlformats|oasis))/;
const TOO_LARGE = `This file is larger than ${MAX_RECEIPT_BYTES / 1024 / 1024} MB.`;

/**
 * The original receipt files. They stay in one private folder of the shop's Google Drive; this server only reads them (its Google account
 * is a Viewer there and asks for read-only access), and it only ever asks Google, never an address somebody typed. Files pass through as
 * streams, so none sits whole in the server's memory (it has 512 MB).
 */
@Injectable()
export class ReceiptDrive {
  /** Before the second and the third try of a file for the package. */
  waits = [1000, 4000];

  constructor(private readonly drive: GoogleDriveClient) {}

  isConnected() {
    return !!receiptsDriveFolderId() && this.drive.isConfigured();
  }

  /** Who the folder must be shared with, and whether the key itself can't be read, for the steps on the page. */
  account() {
    const email = this.drive.accountEmail();
    return { email, badKey: !email && !!googleServiceAccountJson() };
  }

  folderUrl() {
    return this.isConnected()
      ? `https://drive.google.com/drive/folders/${encodeURIComponent(receiptsDriveFolderId()!)}`
      : null;
  }

  /**
   * Every file in the folder and the folders inside it. All or nothing: any trouble is an error, never a shorter list, because a file that
   * is not in the list is shown as missing.
   */
  async list(): Promise<DriveFile[]> {
    const root = receiptsDriveFolderId();
    if (!root || !this.isConnected())
      throw new AppError('The Google Drive folder for receipts is not connected yet.', 503);
    // Drive answers an empty list, not an error, for a folder we may not see
    const folder = await this.find(root);
    if (!folder || folder.trashed || folder.mimeType !== FOLDER_MIME)
      throw new AppError(
        `The receipts folder in Google Drive can't be opened. Check that it still exists and is shared with ${this.drive.accountEmail()}.`,
        502,
      );
    const files: DriveFile[] = [];
    const seen = new Set([root]);
    const folders = [root];
    for (let at = folders.shift(); at; at = folders.shift()) {
      for (const item of await this.drive.list(at)) {
        if (item.mimeType !== FOLDER_MIME) files.push(item);
        else if (!seen.has(item.id)) {
          seen.add(item.id);
          folders.push(item.id);
        }
      }
      if (files.length > MAX_FILES || seen.size > MAX_FOLDERS)
        throw new AppError(
          'There are too many files in the receipts folder. Is it the right folder?',
          502,
        );
    }
    return files;
  }

  /** The file as Drive has it now; null when it is gone or no longer shared (Drive does not say which). */
  async find(driveId: string): Promise<DriveFile | null> {
    return this.drive.get(driveId).catch((error: unknown) => {
      if (error instanceof AppError && error.status === 404) return null;
      throw error;
    });
  }

  /** Is what Drive has now the file that was added? */
  stateOf(known: KnownFile, now: DriveFile | null | undefined): FileState {
    if (!now || now.trashed) return 'missing';
    if (now.sha256Checksum) return now.sha256Checksum === known.sha256 ? 'ok' : 'changed';
    // Drive gives the checksum "if available"; without it, any new version counts as a change
    const same =
      Number(now.size) === Number(known.bytes) &&
      (now.headRevisionId ?? null) === known.drive_revision;
    return same ? 'ok' : 'changed';
  }

  /** The original as a stream, or why it can't be given. Content that is not what was added is never passed on as the receipt. */
  async open(known: KnownFile): Promise<{ state: FileState; body: Readable | null }> {
    const now = await this.find(known.drive_id);
    const state = this.stateOf(known, now);
    return { state, body: state === 'ok' ? await this.drive.open(now!) : null };
  }

  /**
   * The whole original, checked against its fingerprint, for the accountant's package: one passing trouble at Google must not spoil a
   * download of hundreds of files, so it is tried again. In memory, but only one file (20 MB at most) at a time. No bytes: why not.
   */
  async whole(known: KnownFile): Promise<{ state: FileState | 'unread'; bytes: Buffer | null }> {
    for (const wait of [...this.waits, null]) {
      try {
        const { state, body } = await this.open(known);
        if (!body) return { state, bytes: null };
        const bytes = await buffer(body);
        if (createHash('sha256').update(bytes).digest('hex') === known.sha256)
          return { state, bytes };
      } catch {
        // logged by the Drive client
      }
      if (wait !== null) await sleep(wait);
    }
    return { state: 'unread', bytes: null };
  }

  /** Why a file in the folder can't be a receipt, from what Drive says about it; null when it is worth opening. */
  refusal(file: DriveFile): string | null {
    if (file.mimeType === 'application/vnd.google-apps.shortcut')
      return 'This is a shortcut. Put the file itself in the folder.';
    if (file.mimeType.startsWith('application/vnd.google-apps.'))
      return 'This is a Google document. Download it as PDF and put the PDF in the folder.';
    // clearly something else, by its name: not worth a download
    if (OTHER_KINDS.test(file.mimeType)) return WRONG_KIND;
    const size = Number(file.size ?? 0);
    if (!size) return 'This file is empty.';
    return size > MAX_RECEIPT_BYTES ? TOO_LARGE : null;
  }

  /** Reads the file once, piece by piece, for its fingerprint and its real kind (by its first bytes, never its name). */
  async fingerprint(file: DriveFile): Promise<Fingerprint> {
    const body = await this.drive.open(file);
    const hash = createHash('sha256');
    let crc = 0;
    let bytes = 0;
    let head: Buffer = Buffer.alloc(0);
    let mimeType: string | null = null;
    try {
      // leaving the loop early (an error) also closes the download
      for await (const chunk of body as AsyncIterable<Buffer>) {
        hash.update(chunk);
        crc = crc32(chunk, crc);
        bytes += chunk.length;
        if (bytes > MAX_RECEIPT_BYTES) throw new AppError(TOO_LARGE, 413);
        if (!mimeType) {
          head = Buffer.concat([head, chunk.subarray(0, 1024)]);
          if (head.length >= 1024) mimeType = kindOf(head);
        }
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        'Google Drive stopped before the whole file was read. It is tried again at the next look.',
        502,
      );
    }
    mimeType ??= kindOf(head);
    const sha256 = hash.digest('hex');
    if (file.sha256Checksum && file.sha256Checksum !== sha256)
      throw new AppError('This file changed while it was read. Look again.', 502);
    return { sha256, crc32: crc, bytes, mimeType };
  }
}

function kindOf(head: Buffer) {
  const mime = sniffReceipt(head);
  if (!mime) throw new AppError(WRONG_KIND, 415);
  return mime;
}
