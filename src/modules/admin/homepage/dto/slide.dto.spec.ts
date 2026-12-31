import { describe, expect, it } from 'vitest';
import { AppValidationPipe } from '../../../../common/validation/validation.pipe.js';
import { sentFields } from '../../dto/defined-fields.js';
import { CreateSlideDto, ReorderSlidesDto, UpdateSlideDto } from './slide.dto.js';

const pipe = new AppValidationPipe();
const body = (metatype: new () => object, value: unknown) =>
  pipe.transform(value, { type: 'body', metatype });

describe('CreateSlideDto', () => {
  it('fills in the defaults for a bare headline', async () => {
    expect(await body(CreateSlideDto, { headline: ' Sale ' })).toMatchObject({
      headline: 'Sale',
      subheading: null,
      imageUrl: null,
      linkUrl: null,
      isVisible: false,
      sortOrder: 0,
    });
  });

  it('shows the slide only for a real true, and tolerates a junk sort order', async () => {
    expect(
      await body(CreateSlideDto, { headline: 'x', isVisible: 'true', sortOrder: 'soon' }),
    ).toMatchObject({ isVisible: false, sortOrder: 0 });
    expect(
      await body(CreateSlideDto, { headline: 'x', isVisible: true, sortOrder: '3' }),
    ).toMatchObject({ isVisible: true, sortOrder: 3 });
  });

  it('needs a headline of at most 160 characters', async () => {
    await expect(body(CreateSlideDto, {})).rejects.toMatchObject({
      message: 'headline is required.',
    });
    await expect(body(CreateSlideDto, { headline: 'x'.repeat(161) })).rejects.toMatchObject({
      message: 'headline is required.',
    });
  });
});

describe('UpdateSlideDto', () => {
  it('only carries what was sent, mapping text and flags', async () => {
    const dto = await body(UpdateSlideDto, {
      isVisible: true,
      linkUrl: ' https://x.co/a ',
      sortOrder: 'nope',
      other: 1,
    });
    expect(sentFields(dto)).toEqual({ isVisible: true, linkUrl: 'https://x.co/a' });
  });

  it('allows clearing optional text, but not the headline', async () => {
    expect(sentFields(await body(UpdateSlideDto, { subheading: '' }))).toEqual({
      subheading: null,
    });
    await expect(body(UpdateSlideDto, { headline: '  ' })).rejects.toMatchObject({
      message: 'headline is required.',
    });
  });
});

describe('linkUrl', () => {
  it.each([
    ['/shop?series=Re:Zero', '/shop?series=Re:Zero'],
    [' /shop?series=My Hero ', '/shop?series=My%20Hero'],
    ['https://example.com/a', 'https://example.com/a'],
    ['  ', null],
    [null, null],
  ])('takes %j', async (linkUrl, saved) => {
    expect(sentFields(await body(UpdateSlideDto, { linkUrl }))).toEqual({ linkUrl: saved });
    expect(await body(CreateSlideDto, { headline: 'x', linkUrl })).toMatchObject({
      linkUrl: saved,
    });
  });

  it.each([
    'not a link',
    'www.spinhobby.com/sale',
    'http://example.com',
    '//example.com',
    'javascript:void(0)',
  ])('refuses %j', async (linkUrl) => {
    const message = 'Invalid ad link: the link must be a path on this site or an https:// address.';
    await expect(body(UpdateSlideDto, { linkUrl })).rejects.toMatchObject({ message });
    await expect(body(CreateSlideDto, { headline: 'x', linkUrl })).rejects.toMatchObject({
      message,
    });
  });
});

describe('photoFocus', () => {
  it('takes a point and a zoom, rounds them, and can be cleared', async () => {
    expect(
      await body(CreateSlideDto, { headline: 'x', photoFocus: { x: 12.345, y: 0, zoom: 3, w: 1 } }),
    ).toMatchObject({ photoFocus: { x: 12.35, y: 0, zoom: 3 } });
    expect(await body(CreateSlideDto, { headline: 'x' })).toMatchObject({ photoFocus: null });
    expect(sentFields(await body(UpdateSlideDto, { photoFocus: null }))).toEqual({
      photoFocus: null,
    });
    expect(sentFields(await body(UpdateSlideDto, { headline: 'x' }))).toEqual({ headline: 'x' });
  });

  it.each([
    [{ x: -1, y: 50, zoom: 1 }, '"x" must be a number from 0 to 100.'],
    [{ x: 50, y: 101, zoom: 1 }, '"y" must be a number from 0 to 100.'],
    [{ x: 50, y: 50, zoom: 0.9 }, '"zoom" must be a number from 1 to 3.'],
    [{ x: 50, y: 50, zoom: 3.1 }, '"zoom" must be a number from 1 to 3.'],
    [{ x: 50, y: 50 }, '"zoom" must be a number from 1 to 3.'],
    ['middle', 'photoFocus must hold x, y and zoom.'],
  ])('refuses %j', async (photoFocus, message) => {
    await expect(body(UpdateSlideDto, { photoFocus })).rejects.toMatchObject({ message });
    await expect(body(CreateSlideDto, { headline: 'x', photoFocus })).rejects.toMatchObject({
      message,
    });
  });
});

describe('eventId', () => {
  const eventId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

  it('ties an ad to an event, and null or blank ties it to none', async () => {
    expect(await body(CreateSlideDto, { headline: 'x', eventId })).toMatchObject({ eventId });
    expect(await body(CreateSlideDto, { headline: 'x' })).toMatchObject({ eventId: null });
    expect(sentFields(await body(UpdateSlideDto, { eventId }))).toEqual({ eventId });
    expect(sentFields(await body(UpdateSlideDto, { eventId: '' }))).toEqual({ eventId: null });
    expect(sentFields(await body(UpdateSlideDto, { headline: 'x' }))).toEqual({ headline: 'x' });
  });

  it.each(['new-1', 7])('refuses %j', async (sent) => {
    await expect(body(UpdateSlideDto, { eventId: sent })).rejects.toMatchObject({
      message: 'eventId must be the id of an event.',
    });
  });
});

describe('ReorderSlidesDto', () => {
  it('takes a list of ids', async () => {
    expect(await body(ReorderSlidesDto, { ids: ['a', 'b'] })).toMatchObject({ ids: ['a', 'b'] });
  });

  it.each([undefined, 'a', [1], Array.from({ length: 101 }, () => 'x')])(
    'rejects %j',
    async (ids) => {
      await expect(body(ReorderSlidesDto, { ids })).rejects.toMatchObject({
        message: 'ids is required.',
      });
    },
  );
});
