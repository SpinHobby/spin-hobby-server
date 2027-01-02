import { describe, expect, it } from 'vitest';
import { AppValidationPipe } from '../../../../common/validation/validation.pipe.js';
import { EventDto } from './event.dto.js';

const pipe = new AppValidationPipe();
const body = (value: unknown) => pipe.transform(value, { type: 'body', metatype: EventDto });

describe('EventDto', () => {
  it('defaults everything but the name', async () => {
    expect(await body({ name: 'Otafest' })).toMatchObject({
      name: 'Otafest',
      city: null,
      startDate: null,
      endDate: null,
      boothInfo: null,
      isVisible: true,
      sortOrder: 0,
    });
  });

  it('keeps well-formed dates and an explicit hidden flag', async () => {
    expect(
      await body({ name: 'x', startDate: '2027-05-15', endDate: '2027-05-17', isVisible: false }),
    ).toMatchObject({
      startDate: '2027-05-15',
      endDate: '2027-05-17',
      isVisible: false,
    });
  });

  it.each(['soon', '2027-5-1', '15/05/2027'])('rejects the date %s', async (startDate) => {
    await expect(body({ name: 'x', startDate })).rejects.toMatchObject({
      message: 'Dates must be YYYY-MM-DD.',
    });
  });

  it('tells a confirmed mark that was not sent apart from one switched off', async () => {
    expect((await body({ name: 'x' })).isConfirmed).toBeUndefined();
    expect(await body({ name: 'x', isConfirmed: false })).toMatchObject({ isConfirmed: false });
    expect(await body({ name: 'x', isConfirmed: true })).toMatchObject({ isConfirmed: true });
    await expect(body({ name: 'x', isConfirmed: 'true' })).rejects.toMatchObject({
      message: 'isConfirmed must be true or false.',
    });
  });

  it('tells a venue and link that were not sent apart from ones cleared', async () => {
    const older = await body({ name: 'x' });
    expect([older.venue, older.link]).toEqual([undefined, undefined]);
    expect(await body({ name: 'x', venue: ' ', link: '' })).toMatchObject({
      venue: '',
      link: null,
    });
    expect(
      await body({ name: 'x', venue: ' Genesis Centre ', link: ' https://example.com/con ' }),
    ).toMatchObject({ venue: 'Genesis Centre', link: 'https://example.com/con' });
  });

  it.each([
    'http://example.com',
    'javascript:alert(1)',
    '/events',
    '//example.com',
    'example.com',
    'https://user:pass@example.com',
    5,
  ])('refuses the link %s', async (link) => {
    await expect(body({ name: 'x', link })).rejects.toMatchObject({
      message: expect.stringMatching(/^Invalid event link: /),
    });
  });

  it('needs a name', async () => {
    await expect(body({})).rejects.toMatchObject({ message: 'name is required.' });
  });
});
