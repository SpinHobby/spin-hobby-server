import { afterEach, describe, expect, it } from 'vitest';
import { facePointsEnabled } from '../../../config/photos.config.js';
import { facePoint } from './dto/face-points.dto.js';

describe('facePoint', () => {
  it('takes a point at the edges of its ranges, kept to two decimals', () => {
    expect(facePoint({ x: 0, y: 100, zoom: 1 })).toEqual({ x: 0, y: 100, zoom: 1 });
    expect(facePoint({ x: 48.126, y: 18, zoom: 4 })).toEqual({ x: 48.13, y: 18, zoom: 4 });
  });

  it('keeps nothing but the point', () => {
    expect(facePoint({ x: 1, y: 2, zoom: 3, set_by: 'person' })).toEqual({ x: 1, y: 2, zoom: 3 });
  });

  it('takes null as "no face", but not a point that was left out', () => {
    expect(facePoint(null)).toBeNull();
    expect(() => facePoint(undefined)).toThrow('or null when there is no face');
  });

  it.each([
    [{ x: -0.1, y: 10, zoom: 1 }, '"x" must be a number from 0 to 100.'],
    [{ x: 100.1, y: 10, zoom: 1 }, '"x" must be a number from 0 to 100.'],
    [{ x: 10, y: 101, zoom: 1 }, '"y" must be a number from 0 to 100.'],
    [{ x: 10, y: null, zoom: 1 }, '"y" must be a number from 0 to 100.'],
    [{ x: 10, y: NaN, zoom: 1 }, '"y" must be a number from 0 to 100.'],
    [{ x: 10, y: 10, zoom: 0.9 }, '"zoom" must be a number from 1 to 4.'],
    [{ x: 10, y: 10, zoom: 4.1 }, '"zoom" must be a number from 1 to 4.'],
    [{ x: 10, y: 10 }, '"zoom" must be a number from 1 to 4.'],
    [[10, 10, 1], 'or null when there is no face'],
    ['no face', 'or null when there is no face'],
  ])('refuses %j', (value, message) => {
    expect(() => facePoint(value)).toThrow(message);
  });
});

describe('facePointsEnabled', () => {
  afterEach(() => {
    delete process.env.FACE_POINTS;
  });

  it('is off unless FACE_POINTS is "on"', () => {
    delete process.env.FACE_POINTS;
    expect(facePointsEnabled()).toBe(false);
    for (const off of ['', 'off', 'true', '1']) {
      process.env.FACE_POINTS = off;
      expect(facePointsEnabled()).toBe(false);
    }
    process.env.FACE_POINTS = ' On ';
    expect(facePointsEnabled()).toBe(true);
  });
});
