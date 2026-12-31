import { describe, expect, it } from 'vitest';
import { DEFAULT_POLISH, parsePhotoOptions } from './photo-job-options.js';

describe('parsePhotoOptions: the clean photo polish', () => {
  it('fills in the polish defaults: box art around a printed character, text off, box-art backdrop, maker photos', () => {
    expect(parsePhotoOptions({ clean: true }).polish).toEqual(DEFAULT_POLISH);
    expect(parsePhotoOptions(undefined).polish).toEqual({
      printed: 'boxart',
      removeText: true,
      backdrop: 'artwork',
      makerPhotos: true,
    });
  });

  it('reads options saved before the polish existed as the defaults', () => {
    const saved = {
      mode: 'product',
      stickers: true,
      enlarge: true,
      look: true,
      clean: true,
      official: true,
    };
    expect(parsePhotoOptions(saved).polish).toEqual(DEFAULT_POLISH);
  });

  it('keeps what the admin chose', () => {
    const polish = { printed: 'figure', removeText: false, backdrop: 'dark', makerPhotos: false };
    expect(parsePhotoOptions({ polish }).polish).toEqual(polish);
  });

  it('refuses anything else', () => {
    expect(() => parsePhotoOptions({ polish: { printed: 'window' } })).toThrow(
      /polish.printed must be boxart or figure/,
    );
    expect(() => parsePhotoOptions({ polish: { backdrop: 'green' } })).toThrow(/polish.backdrop/);
    expect(() => parsePhotoOptions({ polish: { removeText: 'yes' } })).toThrow(/polish.removeText/);
    expect(() => parsePhotoOptions({ polish: [] })).toThrow(/not readable/);
  });
});

describe('parsePhotoOptions: the photo size', () => {
  it('is not there at all unless one was chosen', () => {
    for (const none of [undefined, {}, { photoSide: null }, { enlarge: true }])
      expect(parsePhotoOptions(none)).not.toHaveProperty('photoSide');
  });

  it('keeps one of the three sizes, and refuses anything else', () => {
    for (const photoSide of [2048, 3072, 4096])
      expect(parsePhotoOptions({ photoSide }).photoSide).toBe(photoSide);
    for (const photoSide of [0, 1200, 8192, '4096', true, [4096]])
      expect(() => parsePhotoOptions({ photoSide })).toThrow(
        /photoSide must be 2048, 3072 or 4096/,
      );
  });
});

describe('parsePhotoOptions: the full draft', () => {
  it('is there only when it was asked for', () => {
    for (const none of [undefined, {}, { fullDraft: null }, { fullDraft: false }])
      expect(parsePhotoOptions(none)).not.toHaveProperty('fullDraft');
    expect(parsePhotoOptions({ fullDraft: true }).fullDraft).toBe(true);
    expect(() => parsePhotoOptions({ fullDraft: 'yes' })).toThrow(/fullDraft must be on or off/);
  });
});
