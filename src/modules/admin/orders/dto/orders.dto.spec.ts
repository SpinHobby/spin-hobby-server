import { describe, expect, it } from 'vitest';
import { AppValidationPipe } from '../../../../common/validation/validation.pipe.js';
import { packingSlipHtml } from '../packing-slip.js';
import { AdminOrdersQuery, CancelOrderDto, RefundOrderDto, ShipOrderDto } from './orders.dto.js';

const pipe = new AppValidationPipe();
const body = (metatype: new () => object, value: unknown) =>
  pipe.transform(value, { type: 'body', metatype });

describe('ShipOrderDto', () => {
  it('needs a tracking number; the carrier is optional', async () => {
    expect(await body(ShipOrderDto, { trackingNumber: ' CA123 ' })).toMatchObject({
      trackingNumber: 'CA123',
      carrier: null,
    });
    expect(
      await body(ShipOrderDto, { trackingNumber: 'CA123', carrier: 'Canada Post' }),
    ).toMatchObject({ carrier: 'Canada Post' });
    await expect(body(ShipOrderDto, {})).rejects.toMatchObject({
      message: 'trackingNumber is required.',
    });
  });
});

describe('RefundOrderDto', () => {
  it('accepts no body at all, meaning refund everything', async () => {
    expect(await body(RefundOrderDto, undefined)).toMatchObject({});
    expect(await body(RefundOrderDto, null)).toMatchObject({});
    expect(((await body(RefundOrderDto, {})) as RefundOrderDto).amountCents).toBeUndefined();
  });

  it('passes a partial amount through for the service to check against the order total', async () => {
    expect(await body(RefundOrderDto, { amountCents: 500 })).toMatchObject({ amountCents: 500 });
  });

  it('refuses an amount that is not a whole number of cents, null included (never read as "refund everything")', async () => {
    for (const amountCents of [null, 0, -5, 12.5, '500'])
      await expect(body(RefundOrderDto, { amountCents })).rejects.toMatchObject({
        message: 'amountCents must be a whole number of cents, 1 or more.',
      });
  });

  it('still refuses a body that is not an object', async () => {
    await expect(body(RefundOrderDto, 'x')).rejects.toMatchObject({
      message: 'Expected a JSON object.',
    });
  });

  it('takes a real true/false for restock and a well-formed request key', async () => {
    expect(
      await body(RefundOrderDto, {
        restock: false,
        requestKey: '0f8a7c1e-4b2d-4c3a-9e1f-2a3b4c5d6e7f',
      }),
    ).toMatchObject({ restock: false, requestKey: '0f8a7c1e-4b2d-4c3a-9e1f-2a3b4c5d6e7f' });
    expect(((await body(RefundOrderDto, {})) as RefundOrderDto).restock).toBeUndefined();
    await expect(body(RefundOrderDto, { restock: 'yes' })).rejects.toMatchObject({
      message: 'restock must be true or false.',
    });
    await expect(body(RefundOrderDto, { requestKey: 'short' })).rejects.toMatchObject({
      message: 'requestKey must be 8 to 100 letters, digits, - or _.',
    });
    await expect(body(RefundOrderDto, { requestKey: 'has spaces in it' })).rejects.toBeTruthy();
  });
});

describe('CancelOrderDto', () => {
  it('accepts no body, or restock and a request key', async () => {
    expect(await body(CancelOrderDto, undefined)).toMatchObject({});
    expect(await body(CancelOrderDto, { restock: false, requestKey: 'cancel-123' })).toMatchObject({
      restock: false,
      requestKey: 'cancel-123',
    });
    await expect(body(CancelOrderDto, { restock: 1 })).rejects.toMatchObject({
      message: 'restock must be true or false.',
    });
  });

  it('other DTOs still refuse a missing body', async () => {
    await expect(body(ShipOrderDto, undefined)).rejects.toMatchObject({
      message: 'Expected a JSON object.',
    });
  });
});

describe('AdminOrdersQuery', () => {
  it('keeps both filters', async () => {
    const query = await pipe.transform(
      { status: 'paid', limit: '10', junk: 1 },
      { type: 'query', metatype: AdminOrdersQuery },
    );
    expect({ ...(query as object) }).toEqual({ status: 'paid', limit: '10' });
  });
});

describe('packingSlipHtml', () => {
  const order = {
    id: 42,
    shipping_address: {
      firstName: 'Aki',
      lastName: '<b>Tanaka</b>',
      address1: '10 Jasper Ave',
      city: 'Edmonton',
      province: 'AB',
      postalCode: 'T5J 0N3',
    },
    order_items: [{ name: 'Rem <script>x</script> Figure', quantity: 2 }],
  };

  it('lists who to ship to and what goes in the box', () => {
    const html = packingSlipHtml(order);
    expect(html).toContain('Packing slip #42');
    expect(html).toContain('Aki');
    expect(html).toContain('10 Jasper Ave');
    expect(html).toContain('Edmonton, AB T5J 0N3');
    expect(html).toContain('<td>2</td>');
  });

  it('escapes anything a customer typed', () => {
    const html = packingSlipHtml(order);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>Tanaka</b>');
    expect(html).toContain('Rem &lt;script&gt;x&lt;/script&gt; Figure');
  });

  it('copes with an order that has no address or items', () => {
    expect(() => packingSlipHtml({ id: 1 })).not.toThrow();
  });

  it('a shipped order without a gift prints no pickup or gift lines', () => {
    const html = packingSlipHtml(order);
    expect(html).toContain('<strong>Ship to</strong>');
    expect(html).not.toContain('Pickup in Calgary');
    expect(html).not.toContain('Gift');
  });

  it('a pickup order names who collects it and their phone, not a street', () => {
    const html = packingSlipHtml({
      id: 7,
      delivery_method: 'pickup',
      shipping_address: {
        firstName: 'Hana',
        lastName: 'Sato',
        phone: '+1 403-555-0100',
        city: 'Calgary',
        province: 'AB',
      },
      order_items: [{ name: 'Miku Prize Figure', quantity: 1 }],
    });
    expect(html).toContain('<strong>Pickup in Calgary</strong>');
    expect(html).toContain('Hana Sato');
    expect(html).toContain('+1 403-555-0100');
    expect(html).not.toContain('Ship to');
  });

  it('a gift order says to leave prices out and prints the note escaped, with its line breaks', () => {
    const html = packingSlipHtml({
      ...order,
      gift_hide_prices: true,
      gift_message: 'Happy holidays <img src=x onerror=alert(1)>\nLove, A',
    });
    expect(html).toContain(
      '<strong>Gift order:</strong> leave the receipt and anything priced out of the box.',
    );
    expect(html).toContain('Happy holidays &lt;img src=x onerror=alert(1)&gt;<br>Love, A');
    expect(html).not.toContain('<img');
    // a note without the tick: the note, but no gift warning
    const noted = packingSlipHtml({ ...order, gift_message: 'Enjoy' });
    expect(noted).toContain('Gift note');
    expect(noted).not.toContain('Gift order:');
  });
});
