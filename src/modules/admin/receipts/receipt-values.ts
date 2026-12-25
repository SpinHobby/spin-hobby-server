import { AppError } from '../../../common/errors.js';
import { jsonBody } from '../../../common/validation/rules.js';
import { categoryOf, isDocType, isPaymentMethod } from './receipt-categories.js';

// The fields of an entry a person can change: their name in the API, their column, and the check each value must pass.

const MAX_CENTS = 100_000_000_000;
const wrong = (message: string) => new AppError(message);

const words = (label: string, max: number) => (v: unknown) => {
  if (typeof v !== 'string' || v.trim().length > max)
    throw wrong(`${label} can have at most ${max} characters.`);
  return v.trim() || null;
};
const cents = (label: string) => (v: unknown) => {
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > MAX_CENTS)
    throw wrong(`${label} must be an amount of 0 or more.`);
  return v;
};
const oneOf = (label: string, ok: (v: unknown) => boolean) => (v: unknown) => {
  if (!ok(v)) throw wrong(`Choose a ${label} from the list.`);
  return v;
};

/** A real calendar day, YYYY-MM-DD, from the year 2000 on. */
export function day(v: unknown): string {
  const real =
    typeof v === 'string' &&
    /^20\d{2}-\d{2}-\d{2}$/.test(v) &&
    !Number.isNaN(Date.parse(v)) &&
    new Date(v).toISOString().slice(0, 10) === v;
  if (!real) throw wrong('Enter a real date.');
  return v;
}

interface FieldRule {
  column: string;
  check: (v: unknown) => unknown;
  /** Empty (null) is not allowed. */
  required?: boolean;
}
export const FIELDS: Record<string, FieldRule> = {
  docType: { column: 'doc_type', check: oneOf('kind of paper', isDocType) },
  vendor: { column: 'vendor', check: words('The name', 160) },
  receiptDate: { column: 'receipt_date', check: day },
  currency: {
    column: 'currency',
    check: (v) => {
      if (typeof v !== 'string' || !/^[A-Z]{3}$/.test(v))
        throw wrong('A currency has three letters, like CAD.');
      return v;
    },
  },
  totalCents: { column: 'total_cents', check: cents('The total') },
  gstCents: { column: 'gst_cents', check: cents('GST') },
  otherTaxCents: { column: 'other_tax_cents', check: cents('PST / QST') },
  cadTotalCents: { column: 'cad_total_cents', check: cents('The amount in Canadian dollars') },
  paymentMethod: { column: 'payment_method', check: oneOf('way of paying', isPaymentMethod) },
  category: {
    column: 'category',
    check: oneOf('category', (v) => typeof v === 'string' && !!categoryOf(v)),
  },
  isRefund: {
    column: 'is_refund',
    required: true,
    check: (v) => {
      if (typeof v !== 'boolean') throw wrong('isRefund must be true or false.');
      return v;
    },
  },
  businessPercent: {
    column: 'business_percent',
    required: true,
    check: (v) => {
      if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 100)
        throw wrong('The business part must be from 1 to 100 percent.');
      return v;
    },
  },
  gstNumber: { column: 'gst_number', check: words('The GST number', 40) },
  reference: { column: 'reference', check: words('The reference', 80) },
  note: { column: 'note', check: words('The note', 1000) },
};
/** Column -> name in the API. */
export const API_NAME: Record<string, string> = Object.fromEntries(
  Object.entries(FIELDS).map(([name, f]) => [f.column, name]),
);

/** `{ version, vendor?, totalCents?, ... }` as clean column values. */
export function parseChanges(body: unknown): { version: number; values: Record<string, unknown> } {
  const { version, ...rest } = jsonBody(body);
  if (!Number.isInteger(version)) throw wrong('version is required.');
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    const field = Object.hasOwn(FIELDS, key) ? FIELDS[key] : undefined;
    if (!field) throw wrong(`${key.slice(0, 40)} can't be changed.`);
    if (value === null || value === '') {
      if (field.required) throw wrong(`${key} can't be empty.`);
      values[field.column] = null;
    } else values[field.column] = field.check(value);
  }
  return { version: version as number, values };
}
