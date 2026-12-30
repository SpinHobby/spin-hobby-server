import { categoryOf, isDocType, isPaymentMethod } from './receipt-categories.js';

// Turns what the shop's computer read off a receipt into values we may fill in. The model says what it saw twice: once as a plain copy of
// the text, once as separate values. A value counts only when the copied text backs it up; anything else is left blank and shown as
// "not sure", for a person to look at. Nothing is ever worked out or guessed here.

export type Level = 'high' | 'medium' | 'low';
export interface ReadValue {
  value: string | number | null;
  /** high: filled in. medium: filled in as a suggestion (kind of paper, category; never an amount or a date). low: left blank, only shown. */
  level: Level;
  /** Why it is not sure, in plain words. */
  note?: string;
  /** The dates an unclear date could be. */
  options?: string[];
}
export const READ_FIELDS = [
  'docType',
  'vendor',
  'receiptDate',
  'currency',
  'totalCents',
  'gstCents',
  'otherTaxCents',
  'paymentMethod',
  'category',
  'gstNumber',
  'reference',
] as const;
export type ReadField = (typeof READ_FIELDS)[number];
export interface Reading {
  model: string;
  pages: number;
  /** The words came from the PDF itself, not from looking at a picture. */
  textLayer: boolean;
  /** How many separate receipts the computer sees in the file. */
  receiptCount: number;
  fields: Partial<Record<ReadField, ReadValue>>;
}

const text = (v: unknown, max: number) =>
  typeof v === 'string'
    ? v
        .replace(/[\p{Cc}\s]+/gu, ' ')
        .trim()
        .slice(0, max)
    : '';

/** "$1,234.50" as cents; null for anything that is not clearly one amount. */
export function parseAmount(v: unknown): number | null {
  const s = (typeof v === 'number' ? v.toFixed(2) : text(v, 40)).replace(
    /^(CAD|CA|USD|US|JPY|C)?\s*[$¥€£]?\s*|\s*(CAD|USD|JPY|EUR)$/gi,
    '',
  );
  let n = s;
  if (/^\d{1,3}(,\d{3})+(\.\d{2})?$/.test(s)) n = s.replace(/,/g, '');
  else if (/^\d+,\d{2}$/.test(s)) n = s.replace(',', '.'); // 12,50 as written in Quebec
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(n)) return null;
  const [whole, part = ''] = n.split('.');
  return Number(whole) * 100 + Number(part.padEnd(2, '0'));
}

/** Every amount with cents in a line of text, in cents. */
export function amountsIn(line: string): number[] {
  return [
    ...line.matchAll(/(?<![\d.,])(\d{1,3}(?:[, ]\d{3})+|\d+)[.,](\d{2})(?![\d]|[.,]\d)/g),
  ].map((m) => Number(m[1].replace(/[, ]/g, '')) * 100 + Number(m[2]));
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const iso = (y: number, m: number, d: number) => {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
    ? date.toISOString().slice(0, 10)
    : null;
};

/** The dates written in a text; each with every day it could mean ("04/03/2026" is April 3 or March 4), from ten years ago to today. */
export function datesIn(source: string, today: string): string[][] {
  const oldest = `${Number(today.slice(0, 4)) - 10}${today.slice(4)}`;
  const out: string[][] = [];
  const add = (...days: (string | null)[]) => {
    const real = [...new Set(days.filter((d): d is string => !!d && d >= oldest && d <= today))];
    if (real.length) out.push(real);
  };
  const s = source.toLowerCase();
  const month = `(${MONTHS.join('|')})[a-z]*\\.?`;
  for (const m of s.matchAll(/(?<!\d)(20\d{2})[-/. ](\d{1,2})[-/. ](\d{1,2})(?!\d)/g))
    add(iso(+m[1], +m[2], +m[3]));
  for (const m of s.matchAll(
    new RegExp(`${month}\\s*(\\d{1,2})(?:st|nd|rd|th)?,?\\s*(20\\d{2})`, 'g'),
  ))
    add(iso(+m[3], MONTHS.indexOf(m[1]) + 1, +m[2]));
  for (const m of s.matchAll(
    new RegExp(`(?<!\\d)(\\d{1,2})[-\\s]*${month}[-,\\s]*(20\\d{2}|\\d{2})(?!\\d)`, 'g'),
  ))
    add(iso(m[3].length === 2 ? 2000 + +m[3] : +m[3], MONTHS.indexOf(m[2]) + 1, +m[1]));
  for (const m of s.matchAll(/(?<![\d/.-])(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2})(?!\d)/g))
    add(iso(+m[3], +m[1], +m[2]), iso(+m[3], +m[2], +m[1]));
  for (const m of s.matchAll(/(?<![\d/.-])(\d{2})[-/.](\d{2})[-/.](\d{2})(?![\d/.-])/g))
    add(
      iso(2000 + +m[1], +m[2], +m[3]),
      iso(2000 + +m[3], +m[1], +m[2]),
      iso(2000 + +m[3], +m[2], +m[1]),
    );
  return out;
}

/** A GST / HST number on the paper ("12345 6782 RT0001"), when its check digit is right; null otherwise. */
export function gstNumberIn(source: string): string | null {
  for (const m of source.matchAll(
    /(?<!\d)(\d{3}[ -]?\d{2}[ -]?\d[ -]?\d{3}|\d{9}|\d{5} \d{4})\s*-?\s*(?:R\s*T\s*-?\s*(\d{4}))?(?!\d)/gi,
  )) {
    const digits = m[1].replace(/\D/g, '');
    const near = source.slice(Math.max(0, m.index - 40), m.index);
    // nine digits alone can be anything: they need "RT0001" after them or "GST" before
    if (digits.length !== 9 || (!m[2] && !/GST|HST|TPS|TVH/i.test(near))) continue;
    const sum = [...digits].reduce((t, ch, i) => {
      const n = Number(ch) * (i % 2 ? 2 : 1);
      return t + (n > 9 ? n - 9 : n);
    }, 0);
    if (sum % 10 === 0) return `${digits} RT${m[2] ?? '0001'}`;
  }
  return null;
}

const words = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .match(/[\p{L}\p{N}]{2,}/gu) ?? [];

const PAYMENT_WORDS: Record<string, RegExp> = {
  cash: /\bcash\b|comptant/i,
  debit: /\bdebit\b|interac|débit/i,
  credit: /\bcredit\b|visa|master\s?card|amex|american express|crédit/i,
  etransfer: /e-?\s?transfer|virement/i,
  paypal: /paypal/i,
  cheque: /cheque|check\s?(no|#)/i,
  bank: /wire|direct deposit|bank transfer|pre-?authorized/i,
};

const TAX_LINE = /\bG\.?S\.?T\b|\bH\.?S\.?T\b|\bTPS\b|\bTVH\b/i;
const TOTAL_LINE = /total|amount\s*(paid|due|sent)|balance due|\bpaid\b|you sent|montant/i;
const NOT_TOTAL = /sub-?\s?total|total\s*(tax|gst|hst|savings|discount|items)|tax\s*total/i;

/** Lines holding an amount, looking one line back for its name (a receipt often prints them in two columns). */
const nearLine = (lines: string[], cents: number, is: (line: string) => boolean) =>
  lines.some(
    (line, i) =>
      amountsIn(line).includes(cents) &&
      (is(line) || (!/[a-z]{3,}/i.test(line) && i > 0 && is(lines[i - 1]))),
  );

export function checkReading(
  body: unknown,
  options: { today: string; categoryForVendor?: (vendor: string) => string | null },
): Reading {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const v = (b.values && typeof b.values === 'object' ? b.values : {}) as Record<string, unknown>;
  const transcript = typeof b.transcript === 'string' ? b.transcript.slice(0, 60_000) : '';
  const lines = transcript.split(/\r?\n/).filter((l) => l.trim());
  const allAmounts = new Set(lines.flatMap(amountsIn));
  const fields: Reading['fields'] = {};
  const count = Number(v.receiptCount);

  const docType = isDocType(v.docType) ? v.docType : null;
  if (docType) fields.docType = { value: docType, level: 'medium' };
  const transfer = docType === 'etransfer' || /interac\s+e-?\s?transfer/i.test(transcript);

  const vendor = text(v.vendor, 160);
  if (vendor) {
    const seen = new Set(words(transcript));
    const parts = words(vendor);
    const hits = parts.filter((w) => seen.has(w)).length;
    fields.vendor =
      parts.length && hits / parts.length >= 0.6
        ? { value: vendor, level: 'high' }
        : { value: vendor, level: 'low', note: 'The name was hard to read.' };
  }

  const readDate = text(v.date, 40);
  const said = /^\d{4}-\d{2}-\d{2}$/.test(readDate) ? readDate : null;
  const written = datesIn(transcript, options.today);
  const match = said ? written.find((days) => days.includes(said)) : undefined;
  if (match?.length === 1) fields.receiptDate = { value: said, level: 'high' };
  else if (match) {
    // the same day may also be written out clearly somewhere else on the paper
    const clear = written.some((days) => days.length === 1 && days[0] === said);
    fields.receiptDate = clear
      ? { value: said, level: 'high' }
      : {
          value: said,
          level: 'low',
          note: 'The day and the month could be the other way round.',
          options: [...match].sort(),
        };
  } else if (said)
    fields.receiptDate = { value: said, level: 'low', note: 'The date was hard to read.' };

  const amount = (
    raw: unknown,
    onLine: (line: string) => boolean,
    unclear: string,
  ): ReadValue | undefined => {
    const cents = parseAmount(raw);
    if (cents === null) return undefined;
    // not in the copied text: misread, or worked out by the model. Not even offered, so nobody clicks an invented amount in
    if (!allAmounts.has(cents))
      return {
        value: null,
        level: 'low',
        note: 'The computer could not read this amount. Please type it from the paper.',
      };
    return nearLine(lines, cents, onLine)
      ? { value: cents, level: 'high' }
      : { value: cents, level: 'low', note: unclear };
  };
  const total = amount(
    v.total,
    // an e-Transfer screen calls it just "Amount"; on an invoice that word is the heading of a column
    (l) =>
      (TOTAL_LINE.test(l) || (transfer && /^\W*(transfer )?amount\b/i.test(l))) &&
      !NOT_TOTAL.test(l),
    'Check that this is the full amount paid.',
  );
  if (total) fields.totalCents = total;
  const gst = amount(v.gst, (l) => TAX_LINE.test(l), 'Check that this is the GST / HST.');
  // "0" from the model means "none seen": only a person can say there really was none
  if (gst && parseAmount(v.gst) !== 0) fields.gstCents = gst;
  else
    fields.gstCents = {
      value: null,
      level: 'low',
      note: transfer
        ? 'An e-Transfer does not show GST. Look at the invoice for it, or enter 0 if there was none.'
        : 'No GST was seen. Enter 0 if the paper shows none.',
    };
  const other = amount(
    v.otherTax,
    (l) => /\bP\.?S\.?T\b|\bQ\.?S\.?T\b|\bTVQ\b|\bR\.?S\.?T\b/i.test(l),
    'Check that this is PST or QST.',
  );
  if (other && parseAmount(v.otherTax) !== 0) fields.otherTaxCents = other;

  // sums that cannot be right: the taxes and the subtotal come to more than the total
  const subtotal = parseAmount(v.subtotal);
  const taxes = Number(fields.gstCents.value ?? 0) + Number(fields.otherTaxCents?.value ?? 0);
  if (typeof total?.value === 'number' && (subtotal ?? 0) + taxes > total.value + 1) {
    const note = 'The amounts on this receipt do not add up. Please check them.';
    fields.totalCents = { value: total.value, level: 'low', note };
    if (fields.gstCents.value !== null)
      fields.gstCents = { value: fields.gstCents.value, level: 'low', note };
  }

  const currency = text(v.currency, 3).toUpperCase();
  const gstNumber = gstNumberIn(transcript);
  const canadian =
    transfer || !!gstNumber || TAX_LINE.test(transcript) || /\bCAD\b|C\$/.test(transcript);
  const foreign = /\bUSD\b|US\$/.test(transcript)
    ? 'USD'
    : /\bJPY\b|¥|円/.test(transcript)
      ? 'JPY'
      : null;
  if (canadian && !foreign) fields.currency = { value: 'CAD', level: 'high' };
  else if (foreign && !canadian) fields.currency = { value: foreign, level: 'high' };
  else if (/^[A-Z]{3}$/.test(currency))
    fields.currency = {
      value: currency,
      level: 'low',
      note: 'The paper does not say clearly which currency this is.',
    };
  if (gstNumber) fields.gstNumber = { value: gstNumber, level: 'high' };

  const paid = transfer ? 'etransfer' : v.paymentMethod;
  if (isPaymentMethod(paid) && paid !== 'other')
    fields.paymentMethod = PAYMENT_WORDS[paid].test(transcript)
      ? { value: paid, level: 'high' }
      : { value: paid, level: 'low', note: 'The paper does not say clearly how it was paid.' };

  const reference = text(v.reference, 80);
  const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (squash(reference).length >= 3)
    fields.reference = squash(transcript).includes(squash(reference))
      ? { value: reference, level: 'high' }
      : { value: reference, level: 'low', note: 'The number was hard to read.' };

  const known =
    fields.vendor?.level === 'high' ? (options.categoryForVendor?.(vendor) ?? null) : null;
  if (known)
    fields.category = { value: known, level: 'high', note: 'The same as last time for this shop.' };
  else if (categoryOf(text(v.category, 40)))
    fields.category = {
      value: text(v.category, 40),
      level: 'medium',
      note: 'A suggestion. Please check it.',
    };

  return {
    model: text(b.model, 80) || 'unknown',
    pages: Math.min(999, Math.max(1, Math.floor(Number(b.pages)) || 1)),
    textLayer: b.textLayer === true,
    receiptCount: Number.isInteger(count) && count >= 1 && count <= 50 ? count : 1,
    fields,
  };
}
