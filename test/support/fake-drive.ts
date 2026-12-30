import { exportPKCS8, generateKeyPair } from 'jose';
import { createHash } from 'node:crypto';

const FOLDER = 'application/vnd.google-apps.folder';

export interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parent: string;
  bytes?: Buffer;
  revision: number;
  trashed?: boolean;
  /** Drive gives the checksum only "if available". */
  noChecksum?: boolean;
}

/**
 * A pretend Google Drive for `mockFetch`: folders, files, a bin, new versions, and a folder that stops being shared, which answers the way
 * the real one does (an empty list, and 404 for the folder and everything in it).
 */
export class FakeDrive {
  readonly files = new Map<string, FakeFile>();
  /** The folder is no longer shared with the shop's Google account. */
  shared = true;
  /** Google is down. */
  down = false;
  downloads: string[] = [];
  /** How many downloads of a file still go wrong: refused by Google, or cut off halfway. */
  readonly refuses = new Map<string, number>();
  readonly cuts = new Map<string, number>();
  /** What Google answers instead of a refused download. */
  refusal = () => new Response('{}', { status: 503 });
  private next = 1;

  constructor(readonly root = 'RECEIPTS') {
    this.files.set(root, { id: root, name: 'Receipts', mimeType: FOLDER, parent: '', revision: 1 });
  }

  /** The settings that connect the server to it. */
  static async account() {
    const { privateKey } = await generateKeyPair('RS256', { extractable: true });
    return JSON.stringify({
      client_email: 'receipts@shop.iam.gserviceaccount.com',
      private_key: await exportPKCS8(privateKey),
    });
  }

  folder(name: string, parent = this.root) {
    return this.put(name, undefined, { parent, mimeType: FOLDER });
  }

  put(name: string, bytes?: Buffer, more: Partial<FakeFile> = {}) {
    const id = `drive-${this.next++}`;
    const mimeType = 'application/pdf';
    this.files.set(id, { id, name, bytes, mimeType, parent: this.root, revision: 1, ...more });
    return id;
  }

  /** Puts other content in the same file, as "Manage versions" does. */
  replace(id: string, bytes: Buffer) {
    const file = this.files.get(id)!;
    Object.assign(file, { bytes, revision: file.revision + 1 });
  }

  private meta(f: FakeFile) {
    return {
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      parents: [f.parent],
      modifiedTime: '2026-03-04T00:00:00Z',
      trashed: !!f.trashed,
      ...(f.bytes && {
        size: String(f.bytes.length),
        headRevisionId: `rev-${f.revision}`,
        ...(!f.noChecksum && {
          sha256Checksum: createHash('sha256').update(f.bytes).digest('hex'),
        }),
      }),
    };
  }

  private takes(from: Map<string, number>, id: string) {
    const left = from.get(id) ?? 0;
    from.set(id, Math.max(0, left - 1));
    return left > 0;
  }

  handlers() {
    const gone = () => new Response('{}', { status: 404 });
    const broken = () => new Response('{}', { status: 500 });
    return {
      'https://oauth2.googleapis.com/token': () => ({ access_token: 'drive', expires_in: 3600 }),
      'https://www.googleapis.com/drive/v3/files?': (_: unknown, url: string) => {
        if (this.down) return broken();
        const parent = /^'(.+)' in parents/.exec(new URL(url).searchParams.get('q') ?? '')?.[1];
        const files = [...this.files.values()].filter((f) => f.parent === parent && !f.trashed);
        return { files: this.shared ? files.map((f) => this.meta(f)) : [] };
      },
      'https://www.googleapis.com/drive/v3/files/': (_: unknown, url: string) => {
        if (this.down) return broken();
        const { pathname, searchParams } = new URL(url);
        const file = this.files.get(decodeURIComponent(pathname.split('/').pop()!));
        if (!file || !this.shared) return gone();
        if (searchParams.get('alt') !== 'media') return this.meta(file);
        this.downloads.push(file.id);
        const bytes = new Uint8Array(file.bytes!);
        if (this.takes(this.refuses, file.id)) return this.refusal();
        return new Response(this.takes(this.cuts, file.id) ? cutOff(bytes) : bytes);
      },
    };
  }
}

/** The first bytes, and then the connection breaks. */
function cutOff(bytes: Uint8Array) {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) controller.error(new TypeError('terminated'));
      else controller.enqueue(bytes.slice(0, 5));
      sent = true;
    },
  });
}
