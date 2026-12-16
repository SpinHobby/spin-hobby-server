import { checkDigit } from '../../../common/barcode.js';

// The barcode staff scan or type for a product list row: EAN-8, UPC-A (12 digits) or EAN-13 / JAN. Spaces and dashes are
// dropped. A wrong check digit is allowed (some boxes carry one) but reported, so the person can look again.

export type UpcKind = 'EAN-8' | 'UPC-A' | 'EAN-13';

export interface ParsedUpc {
  /** The digits, or null for an empty value (which clears the barcode) or one that is not a barcode. */
  code: string | null;
  kind: UpcKind | null;
  checkDigitOk: boolean;
  /** Why the value is not a barcode. */
  error?: string;
}

const KINDS: Record<number, UpcKind> = { 8: 'EAN-8', 12: 'UPC-A', 13: 'EAN-13' };

export function parseUpc(raw: unknown): ParsedUpc {
  const digits = (typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '').replace(
    /[\s-]/g,
    '',
  );
  if (!digits) return { code: null, kind: null, checkDigitOk: true };
  const kind = /^\d+$/.test(digits) ? KINDS[digits.length] : undefined;
  if (!kind)
    return {
      code: null,
      kind: null,
      checkDigitOk: false,
      error: 'A UPC / JAN has 8, 12 or 13 digits.',
    };
  return {
    code: digits,
    kind,
    checkDigitOk: checkDigit(digits.slice(0, -1)) === Number(digits.at(-1)),
  };
}

/**
 * The ways the same code can be stored: a 12-digit UPC-A is the 13-digit EAN with a leading 0, so "012345678905"
 * and "0012345678905" are one product. Used to find a duplicate however it was saved.
 */
export function upcForms(code: string): string[] {
  if (code.length === 12) return [code, `0${code}`];
  if (code.length === 13 && code.startsWith('0')) return [code, code.slice(1)];
  return [code];
}
