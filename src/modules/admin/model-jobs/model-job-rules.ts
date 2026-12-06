import { AppError } from '../../../common/errors.js';
import { heightMm, modelLabel } from '../products/product-model.js';

/**
 * The plain rules of a 3D model job (gleamshelf-runs MODEL-JOBS-CONTRACT): its states, what the photo computer may send, and what
 * staff may ask it to make. Kept apart from the database so each rule is tested on its own (model-job-rules.spec.ts).
 */

export const MODEL_JOB_STATUSES = [
  'queued',
  'finding',
  'found',
  'make_queued',
  'making',
  'made',
  'failed',
  'cancelled',
] as const;
export type ModelJobStatus = (typeof MODEL_JOB_STATUSES)[number];

/** Waiting for, or with, the photo computer: Start returns such a job instead of starting another. */
export const WORKING: readonly ModelJobStatus[] = ['queued', 'finding', 'make_queued', 'making'];
/** A photo computer holds the job (leased, reports progress). */
export const HELD: readonly ModelJobStatus[] = ['finding', 'making'];
/** Start replaces a job in one of these states. */
export const REPLACEABLE: readonly ModelJobStatus[] = ['found', 'made', 'failed', 'cancelled'];
/** Staff can cancel a job that is not finished. */
export const CANCELLABLE: readonly ModelJobStatus[] = [
  'queued',
  'finding',
  'found',
  'make_queued',
  'making',
  'failed',
];

export const LEASE_MINUTES = 60;
export const MAX_ATTEMPTS = 3;
export const MAX_SOURCE_PHOTOS = 14;
export const MIN_CHOSEN = 2;
export const MAX_CHOSEN = 6;
export const MAX_MODEL_BYTES = 30 * 1024 * 1024;
export const MAX_THUMB_BYTES = 300 * 1024;
export const MAX_THUMB_PX = 512;
/** Small copies one job may keep while finding: twice the photos it may send back, so it can look at more than it keeps. */
export const MAX_THUMBS = 2 * MAX_SOURCE_PHOTOS;
export const MODEL_FEATURE = 'model3d';

/** The state a job claimed now is put in, and the phase the photo computer is told. */
export const claimedAs = (s: ModelJobStatus) =>
  s === 'queued'
    ? ({ status: 'finding', phase: 'find' } as const)
    : s === 'make_queued'
      ? ({ status: 'making', phase: 'make' } as const)
      : null;

/** Where a held job goes back to when its photo computer gives up or vanishes (before its third failure). */
export const requeuedAs = (s: ModelJobStatus): ModelJobStatus =>
  s === 'making' ? 'make_queued' : 'queued';

/** Where staff's Retry puts a failed job: making again when staff had asked to make it, otherwise looking again. */
export const retriedAs = (request: unknown): ModelJobStatus => (request ? 'make_queued' : 'queued');

// ---- the product's page staff give (A4) ---------------------------------------------------------------------------------------------

/** The longest page address staff may give, counted after trimming. */
export const MAX_PAGE_CHARS = 500;
/**
 * The longest page address kept, once parsed: characters outside plain ASCII are written as %XX and can make it longer. It is the column's
 * own check (migration 20261205110000_model_jobs_page.sql), and an address longer than this once parsed is refused, never cut. PROVISIONAL:
 * a Japanese character becomes nine characters (%XX three times), so 2000 holds a 500-character address with up to 187 Japanese characters
 * in it; the product pages seen so far have short ASCII addresses. Chosen, not measured.
 */
export const MAX_PAGE_STORED = 2000;
export const PAGE_REFUSED = "Give the full address of the product's page, starting with https://.";
export const PAGE_WHILE_WORKING =
  'A 3D job is already running for this product. Cancel it first, then give the page.';

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const NOT_PUBLIC_HOST = /localhost$|\.local$|\.internal$/;

/**
 * Start's optional body `{ page?: string | null }`: the address of the product's page, from which the photo computer takes the photos
 * without searching. Null when no page was given. A page must be a public https address: at most 500 characters after trimming, the
 * `https:` protocol, no user name or password, a host name with a dot that is not an IP address and does not end in localhost, .local or
 * .internal, and no port other than 443. It is kept as parsed, without its fragment. Anything else is refused in plain words.
 */
export function parsePage(body: unknown): string | null {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.page === undefined || b.page === null) return null;
  const refused = () => new AppError(PAGE_REFUSED);
  if (typeof b.page !== 'string') throw refused();
  const raw = b.page.trim();
  if (!raw || raw.length > MAX_PAGE_CHARS) throw refused();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw refused();
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw refused();
  // the parser has already written a port of 443 as none, lower-cased the host and turned number hosts such as 0x7f.1 into 127.0.0.1
  if (url.port) throw refused();
  const host = url.hostname.replace(/\.$/, '');
  if (!host.includes('.') || host.startsWith('[') || IPV4.test(host) || NOT_PUBLIC_HOST.test(host))
    throw refused();
  url.hash = '';
  if (url.href.length > MAX_PAGE_STORED) throw refused();
  return url.href;
}

// ---- the photo computer's words -----------------------------------------------------------------------------------------------------

const text = (v: unknown, max: number): string | null =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) || null : null;
const texts = (v: unknown, n: number, max: number, what: string): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new AppError(`"${what}" must be a list of sentences.`);
  return v
    .map((x) => text(x, max))
    .filter((x): x is string => !!x)
    .slice(0, n);
};
const yesNo = (v: unknown, what: string): boolean => {
  if (typeof v !== 'boolean') throw new AppError(`"${what}" must be true or false.`);
  return v;
};
const yesNoOrNull = (v: unknown, what: string): boolean | null =>
  v === undefined || v === null ? null : yesNo(v, what);
/** A sentence of at most `max` characters, or null: a longer one is refused rather than cut, since staff read and act on it. */
const sentenceOrNull = (v: unknown, max: number, what: string): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new AppError(`"${what}" must be a sentence or null.`);
  const t = v.replace(/\s+/g, ' ').trim();
  if ([...t].length > max) throw new AppError(`"${what}" must be at most ${max} characters.`);
  return t || null;
};

/** A photo's id within its job: the first 16 hex characters of the picture's sha256. */
export const PHOTO_ID = /^[0-9a-f]{16}$/;
export function photoId(v: unknown): string {
  if (typeof v !== 'string' || !PHOTO_ID.test(v))
    throw new AppError('A photo id is the first 16 characters of its sha256, in lowercase hex.');
  return v;
}

/** How far the photo computer has got: a whole percentage 0 to 100 and a short step in plain words. */
export function parseProgress(body: unknown): { progress: number; step: string | null } {
  const b = (body ?? {}) as Record<string, unknown>;
  const p = Number(b.progress);
  if (b.progress === undefined || b.progress === null || !Number.isFinite(p))
    throw new AppError('"progress" must be a number from 0 to 100.');
  return { progress: Math.max(0, Math.min(100, Math.round(p))), step: text(b.step, 120) };
}

export interface ModelSourcePhoto {
  id: string;
  thumbUrl: string;
  address: string | null;
  site: string | null;
  from: 'maker' | 'web' | 'shop';
  several: boolean | null;
  side: 'front' | 'back' | null;
  scene: boolean | null;
  cutOff: boolean | null;
  samePose: boolean | null;
  sure: boolean;
  usable: boolean;
  why: string | null;
}
export interface ModelEngine {
  id: string;
  name: string;
  photos: number;
  ready: boolean;
  why: string | null;
  /** The sentence a model from this engine would carry for Gleamshelf's own choice of photos (A3). */
  wouldSay: string | null;
}
export interface ModelSources {
  photos: ModelSourcePhoto[];
  ready: boolean;
  chosen: string[];
  missing: string[];
  notes: string[];
  wouldSay: string | null;
  engines: ModelEngine[];
  heightMm: number | null;
  heightFrom: string | null;
  /** Plain words staff must agree to before Generate (photos from a shop's page matched by its title only); null when none (A2). */
  confirm: string | null;
}

/** The longest `confirm` and engine `wouldSay` sentence. */
export const MAX_SENTENCE = 400;

const FROM = ['maker', 'web', 'shop'] as const;

function webAddressOrNull(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > 2000) throw new AppError('A photo address is too long.');
  try {
    const url = new URL(v);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error();
  } catch {
    throw new AppError(`"${v.slice(0, 80)}" is not a web address.`);
  }
  return v;
}

/**
 * What the photo computer found, checked: at most 14 photos, each with an id and the small copy it sent through the thumb route for
 * this job (`thumbs`, by photo id), the engines this photo computer can run, and its verdict. A height it read that is not 5 to 3000 mm is
 * dropped (a misread page should not lose the whole search).
 */
export function parseSources(body: unknown, thumbs: Record<string, string>): ModelSources {
  const b = (body ?? {}) as Record<string, unknown>;
  if (!Array.isArray(b.photos)) throw new AppError('"photos" must be a list.');
  if (b.photos.length > MAX_SOURCE_PHOTOS)
    throw new AppError(`Send at most ${MAX_SOURCE_PHOTOS} photos.`);
  const seen = new Set<string>();
  const photos = b.photos.map((raw): ModelSourcePhoto => {
    const p = (raw ?? {}) as Record<string, unknown>;
    const id = photoId(p.id);
    if (seen.has(id)) throw new AppError(`Photo ${id} is in the list twice.`);
    seen.add(id);
    if (!thumbs[id] || p.thumbUrl !== thumbs[id])
      throw new AppError(
        `Photo ${id} has no small copy from this job: send it to the thumb route first.`,
      );
    if (!FROM.includes(p.from as (typeof FROM)[number]))
      throw new AppError(`Photo ${id}: "from" must be maker, web or shop.`);
    if (p.side !== undefined && p.side !== null && p.side !== 'front' && p.side !== 'back')
      throw new AppError(`Photo ${id}: "side" must be front, back or null.`);
    return {
      id,
      thumbUrl: thumbs[id],
      address: webAddressOrNull(p.address),
      site: text(p.site, 200),
      from: p.from as ModelSourcePhoto['from'],
      several: yesNoOrNull(p.several, 'several'),
      side: p.side ?? null,
      scene: yesNoOrNull(p.scene, 'scene'),
      cutOff: yesNoOrNull(p.cutOff, 'cutOff'),
      samePose: yesNoOrNull(p.samePose, 'samePose'),
      sure: yesNo(p.sure, 'sure'),
      usable: yesNo(p.usable, 'usable'),
      why: text(p.why, 300),
    };
  });
  if (!Array.isArray(b.chosen)) throw new AppError('"chosen" must be a list of photo ids.');
  const chosen = b.chosen.map(photoId);
  const stray = chosen.find((id) => !seen.has(id));
  if (stray) throw new AppError(`Chosen photo ${stray} is not one of the photos sent.`);
  if (!Array.isArray(b.engines) || b.engines.length > 10)
    throw new AppError('"engines" must be a list of at most 10 engines.');
  const engines = b.engines.map((raw): ModelEngine => {
    const e = (raw ?? {}) as Record<string, unknown>;
    const id = typeof e.id === 'string' && /^[\w.-]{1,40}$/.test(e.id) ? e.id : null;
    if (!id) throw new AppError('Each engine needs an id (letters, digits, - _ or ., at most 40).');
    const photosNeeded = Number(e.photos);
    if (!Number.isInteger(photosNeeded) || photosNeeded < 1 || photosNeeded > MAX_SOURCE_PHOTOS)
      throw new AppError(`Engine ${id}: "photos" must be a whole number from 1 to 14.`);
    return {
      id,
      name: text(e.name, 80) ?? id,
      photos: photosNeeded,
      ready: yesNo(e.ready, `engines.${id}.ready`),
      why: text(e.why, 300),
      wouldSay: sentenceOrNull(e.wouldSay, MAX_SENTENCE, `engines.${id}.wouldSay`),
    };
  });
  let height: number | null;
  try {
    height = heightMm(b.heightMm);
  } catch {
    height = null;
  }
  const wouldSay = text(b.wouldSay, 300);
  return {
    photos,
    ready: yesNo(b.ready, 'ready'),
    chosen,
    missing: texts(b.missing, 20, 300, 'missing'),
    notes: texts(b.notes, 20, 300, 'notes'),
    wouldSay,
    engines,
    heightMm: height,
    heightFrom: height === null ? null : text(b.heightFrom, 200),
    confirm: sentenceOrNull(b.confirm, MAX_SENTENCE, 'confirm'),
  };
}

// ---- what staff ask to make ---------------------------------------------------------------------------------------------------------

export interface ModelRequest {
  photoIds: string[];
  engine: string;
  heightMm: number | null;
  /** Staff ticked the job's `sources.confirm` sentence (false when there was none to tick, or on jobs from before it existed). */
  confirmed: boolean;
}

/**
 * Staff's Generate, checked against what the job found: only when it found enough; an engine this photo computer offered as ready; 2 to 6
 * different usable photos of this job, or for a one-photo engine a usable front alone or followed by ONE usable back (the back is laid
 * over the shape, not used to make it); the real height 5 to 3000 mm, or null; and, when the photos need a person's word
 * (`sources.confirm`), `confirmed` true.
 */
export function parseRequest(body: unknown, sources: ModelSources | null): ModelRequest {
  if (!sources?.ready)
    throw new AppError(
      'There are not enough photos of this item from enough sides to make a model.',
      409,
    );
  const b = (body ?? {}) as Record<string, unknown>;
  const engine = sources.engines.find((e) => e.id === b.engine);
  if (!engine)
    throw new AppError(
      `Choose an engine this photo computer offered: ${sources.engines.map((e) => e.id).join(', ') || 'none'}.`,
    );
  if (!engine.ready)
    throw new AppError(
      `${engine.name} is not ready on the photo computer${engine.why ? `: ${engine.why}` : '.'}`,
    );
  if (b.confirmed !== undefined && b.confirmed !== null && typeof b.confirmed !== 'boolean')
    throw new AppError('"confirmed" must be true or false.');
  const confirmed = b.confirmed === true;
  if (sources.confirm && !confirmed)
    throw new AppError(
      `Tick the box to say these photos show this exact product, then press Generate: ${sources.confirm}`,
    );
  if (!Array.isArray(b.photoIds)) throw new AppError('Choose the photos to make the model from.');
  const ids = b.photoIds as unknown[];
  const one = engine.photos === 1;
  const [min, max] = one ? [1, 2] : [MIN_CHOSEN, MAX_CHOSEN];
  if (ids.length < min || ids.length > max)
    throw new AppError(
      one
        ? `${engine.name} makes a model from 1 photo of the front; you may add 1 photo of the back to lay over it.`
        : `Choose ${min} to ${max} photos.`,
    );
  const photoIds = ids.map(photoId);
  if (new Set(photoIds).size !== photoIds.length)
    throw new AppError('Choose each photo only once.');
  for (const id of photoIds) {
    const photo = sources.photos.find((p) => p.id === id);
    if (!photo) throw new AppError(`Photo ${id} is not one of the photos this job found.`);
    if (!photo.usable)
      throw new AppError(
        `Photo ${id} cannot be used${photo.why ? `: ${photo.why}` : '.'} Choose another.`,
      );
  }
  if (one) {
    const side = (i: number) => sources.photos.find((p) => p.id === photoIds[i])?.side;
    if (side(0) !== 'front')
      throw new AppError(
        `${engine.name} makes the shape from a photo of the front: choose a photo of the front first.`,
      );
    if (photoIds.length === 2 && side(1) !== 'back')
      throw new AppError(
        `The second photo for ${engine.name} must be a photo of the back (it is laid over the back of the shape).`,
      );
  }
  return { photoIds, engine: engine.id, heightMm: heightMm(b.heightMm), confirmed };
}

// ---- the made model -----------------------------------------------------------------------------------------------------------------

export const SHA256 = /^[0-9a-f]{64}$/;

/** The model file the photo computer is about to upload: its size (a GLB of at most 30 MB) and its sha256. */
export function parseUpload(body: unknown): { bytes: number; sha256: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.bytes !== 'number' || !Number.isInteger(b.bytes) || b.bytes < 1)
    throw new AppError('"bytes" must be the file size, a whole number of bytes.');
  if (b.bytes > MAX_MODEL_BYTES) throw new AppError('A model file must be at most 30 MB.', 413);
  if (typeof b.sha256 !== 'string' || !SHA256.test(b.sha256))
    throw new AppError('"sha256" must be the file\'s sha256 in lowercase hex.');
  return { bytes: b.bytes, sha256: b.sha256 };
}

export interface MadeModel {
  url: string;
  label: string;
  engine: string;
  photoIds: string[];
  heightMm: number | null;
  seconds: number;
  bytes: number;
  /** Which real photos were laid over the shape (the "photo skin"); null when none was (A3). */
  laid: { front: boolean; back: boolean } | null;
  /** Worked out when the job is read, never stored: the product's stored model is this one (the same url) (A1). */
  onProduct?: boolean;
}

function laidOrNull(v: unknown): MadeModel['laid'] {
  if (v === undefined || v === null) return null;
  const l = v as Record<string, unknown>;
  if (typeof v !== 'object' || typeof l.front !== 'boolean' || typeof l.back !== 'boolean')
    throw new AppError('"laid" must be { front: true or false, back: true or false } or null.');
  return { front: l.front, back: l.back };
}

/** The photo computer's report of the model it made and uploaded; the file itself is checked by the service. */
export function parseResult(body: unknown): MadeModel & { sha256: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const { bytes, sha256 } = parseUpload(b);
  if (typeof b.url !== 'string' || !b.url) throw new AppError('Send the model file\'s "url".');
  if (typeof b.engine !== 'string' || !b.engine) throw new AppError('Send the "engine" used.');
  if (!Array.isArray(b.photoIds)) throw new AppError('"photoIds" must be the photos used.');
  const seconds = Number(b.seconds);
  if (!Number.isFinite(seconds) || seconds < 0)
    throw new AppError('"seconds" must be how long it took, in seconds.');
  return {
    url: b.url,
    label: modelLabel(b.label),
    engine: b.engine.slice(0, 40),
    photoIds: (b.photoIds as unknown[]).map(photoId).slice(0, MAX_SOURCE_PHOTOS),
    heightMm: heightMm(b.heightMm),
    seconds: Math.round(seconds),
    bytes,
    laid: laidOrNull(b.laid),
    sha256,
  };
}
