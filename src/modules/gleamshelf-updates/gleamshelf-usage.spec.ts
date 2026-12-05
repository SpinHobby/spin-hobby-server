import { describe, expect, it } from 'vitest';
import { AppValidationPipe } from '../../common/validation/validation.pipe.js';
import { count, SignupDto, weekMonday } from './dto/usage.dto.js';
import { weeksParam } from './gleamshelf-updates.controller.js';
import { median } from './gleamshelf-usage.service.js';

const NOW = Date.UTC(2026, 11, 4, 15); // Friday 2026-12-04

describe('weekMonday', () => {
  it('takes the Monday of this week and of weeks within the last year', () => {
    expect(weekMonday('2026-11-30', NOW)).toBe('2026-11-30');
    expect(weekMonday('2026-12-07', NOW)).toBe('2026-12-07');
    expect(weekMonday('2025-11-03', NOW)).toBe('2025-11-03');
  });

  it('refuses other days, impossible dates, other shapes and weeks too far off', () => {
    for (const bad of [
      '2026-12-01',
      '2026-02-30',
      '2026-11-30T00:00:00Z',
      20261130,
      null,
      '2025-10-27',
      '2026-12-14',
    ])
      expect(() => weekMonday(bad, NOW), String(bad)).toThrow();
  });
});

describe('count', () => {
  it('takes whole numbers from 0 to the bound, and nothing else', () => {
    expect(count(0, 'listings', 10)).toBe(0);
    expect(count(10, 'listings', 10)).toBe(10);
    for (const bad of [-1, 11, 1.5, '3', NaN, Infinity, null, undefined, true])
      expect(() => count(bad, 'listings', 10), String(bad)).toThrow(
        'listings must be a whole number from 0 to 10.',
      );
  });
});

describe('median', () => {
  it('is the middle value, the rounded mean of the two middle ones, or null', () => {
    expect(median([])).toBeNull();
    expect(median([300, 60, 90])).toBe(90);
    expect(median([95, 205])).toBe(150);
    expect(median([1, 2])).toBe(2);
  });
});

describe('weeksParam', () => {
  it('is 12 unless asked, and from 1 to 104', () => {
    expect(weeksParam(undefined)).toBe(12);
    expect(weeksParam('4')).toBe(4);
    expect(weeksParam('0')).toBe(1);
    expect(weeksParam('500')).toBe(104);
    expect(weeksParam('soon')).toBe(12);
  });
});

describe('SignupDto', () => {
  const pipe = new AppValidationPipe();
  const form = (over: Record<string, unknown> = {}) =>
    pipe.transform(
      {
        email: 'owner@shop.example',
        shopName: 'Corner Cards',
        sells: 'Trading cards',
        computer: 'mac',
        ...over,
      },
      { type: 'body', metatype: SignupDto },
    ) as Promise<SignupDto>;

  it('asks for the download without news: news is false unless the box was ticked', async () => {
    expect((await form()).news).toBe(false);
    expect((await form({ news: null })).news).toBe(false);
    expect((await form({ news: false })).news).toBe(false);
    expect((await form({ news: true })).news).toBe(true);
    // the old box's field is not news
    expect(await form({ consent: true })).toMatchObject({ news: false });
  });

  it('refuses a news answer that is not true or false', async () => {
    for (const bad of ['true', 1, 'yes'])
      await expect(form({ news: bad }), String(bad)).rejects.toThrow(
        /"news" must be true or false/,
      );
  });
});
