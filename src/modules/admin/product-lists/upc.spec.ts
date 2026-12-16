import { describe, expect, it } from 'vitest';
import { parseUpc, upcForms } from './upc.js';

describe('parseUpc', () => {
  it('reads JAN / EAN-13, UPC-A and EAN-8 codes and checks their last digit', () => {
    expect(parseUpc('4901234567894')).toEqual({
      code: '4901234567894',
      kind: 'EAN-13',
      checkDigitOk: true,
    });
    expect(parseUpc('012345678905')).toEqual({
      code: '012345678905',
      kind: 'UPC-A',
      checkDigitOk: true,
    });
    expect(parseUpc('96385074')).toEqual({ code: '96385074', kind: 'EAN-8', checkDigitOk: true });
  });

  it('drops spaces and dashes as typed or printed', () => {
    expect(parseUpc(' 4-901234 567894 ').code).toBe('4901234567894');
  });

  it('keeps a code whose check digit is wrong, but says so', () => {
    expect(parseUpc('4901234567890')).toEqual({
      code: '4901234567890',
      kind: 'EAN-13',
      checkDigitOk: false,
    });
  });

  it('refuses other lengths and letters, and reads an empty value as "clear it"', () => {
    for (const bad of ['1234567', '12345678901', '12345678901234', '49012345678A4', 'abc'])
      expect(parseUpc(bad)).toMatchObject({
        code: null,
        error: 'A UPC / JAN has 8, 12 or 13 digits.',
      });
    expect(parseUpc('  ')).toEqual({ code: null, kind: null, checkDigitOk: true });
    expect(parseUpc(undefined)).toEqual({ code: null, kind: null, checkDigitOk: true });
  });
});

describe('upcForms', () => {
  it('treats a 12-digit UPC-A and the same code as a 13-digit EAN as one', () => {
    expect(upcForms('012345678905')).toEqual(['012345678905', '0012345678905']);
    expect(upcForms('0012345678905')).toEqual(['0012345678905', '012345678905']);
    expect(upcForms('4901234567894')).toEqual(['4901234567894']);
    expect(upcForms('96385074')).toEqual(['96385074']);
  });
});
