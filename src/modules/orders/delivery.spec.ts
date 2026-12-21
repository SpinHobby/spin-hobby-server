import { describe, expect, it } from 'vitest';
import { deliveryMethod, giftMessage, pickupContact } from './delivery.js';

describe('deliveryMethod', () => {
  it('is ship when left out, and takes ship or pickup', () => {
    expect(deliveryMethod(undefined)).toBe('ship');
    expect(deliveryMethod(null)).toBe('ship');
    expect(deliveryMethod('')).toBe('ship');
    expect(deliveryMethod('ship')).toBe('ship');
    expect(deliveryMethod('pickup')).toBe('pickup');
  });

  it.each(['drone', 'PICKUP', 1, true])('refuses %j', (value) => {
    expect(() => deliveryMethod(value)).toThrow('Choose shipping or pickup.');
  });
});

describe('giftMessage', () => {
  it('keeps plain text, trimmed, with its line breaks; empty is null', () => {
    expect(giftMessage('  Merry Christmas!\r\nLove, Aki  ')).toBe('Merry Christmas!\nLove, Aki');
    expect(giftMessage('   ')).toBeNull();
    expect(giftMessage(undefined)).toBeNull();
    expect(giftMessage(null)).toBeNull();
  });

  it('drops control characters and squeezes runs of blank lines', () => {
    expect(giftMessage('a\u0000b\u0007c\n\n\n\nd\te')).toBe('abc\n\nde');
  });

  it('keeps markup as text (it is escaped where it is shown)', () => {
    expect(giftMessage('<b>hi</b>')).toBe('<b>hi</b>');
  });

  it('allows 200 characters and refuses more, or anything that is not text', () => {
    expect(giftMessage('x'.repeat(200))).toHaveLength(200);
    expect(() => giftMessage('x'.repeat(201))).toThrow('Keep the gift message to 200 characters.');
    expect(() => giftMessage(5)).toThrow('The gift message must be text.');
  });
});

describe('pickupContact', () => {
  it('keeps the name and phone, and puts the order in Calgary whatever street was sent', () => {
    expect(
      pickupContact(
        {
          firstName: ' Hana ',
          lastName: 'Sato',
          phone: '+1 403-555-0100',
          address1: '1 Yonge St',
          city: 'Toronto',
          province: 'ON',
          postalCode: 'M5E 1W7',
        },
        {},
      ),
    ).toEqual({
      firstName: 'Hana',
      lastName: 'Sato',
      phone: '+1 403-555-0100',
      city: 'Calgary',
      province: 'AB',
      country: 'CA',
    });
  });

  it('falls back to the billing name and phone', () => {
    expect(
      pickupContact({}, { firstName: 'Aki', lastName: 'Tanaka', phone: '+1 780-555-0199' }),
    ).toMatchObject({ firstName: 'Aki', lastName: 'Tanaka', phone: '+1 780-555-0199' });
  });

  it('needs a name and a phone', () => {
    expect(() => pickupContact({ firstName: 'Aki', phone: '1' }, null)).toThrow(
      'Add the name of the person picking up the order.',
    );
    expect(() => pickupContact({ firstName: 'Aki', lastName: 'T' }, null)).toThrow(
      'Add a phone number so we can reach you about your pickup.',
    );
  });
});
