import { describe, expect, it } from 'vitest';
import { shippingOptions, type Rate } from './shipping-math.js';

const rates: Rate[] = [
  { carrier: 'CanadaPost', service: 'Xpresspost', cents: 2410, days: 1 },
  { carrier: 'CanadaPost', service: 'RegularParcel', cents: 1420, days: 6 },
  { carrier: 'Purolator', service: 'Ground', cents: 1540, days: 5 },
];
const paid = (options: ReturnType<typeof shippingOptions>) =>
  options.map((o) => [o.service, o.cents, o.fullCents, o.free]);

describe('shippingOptions', () => {
  it('charges the couriers prices under the free-shipping amount, cheapest first', () => {
    expect(paid(shippingOptions(rates, 7499, 7500))).toEqual([
      ['RegularParcel', 1420, 1420, false],
      ['Ground', 1540, 1540, false],
      ['Xpresspost', 2410, 2410, false],
    ]);
  });

  it('does with a free-shipping code exactly what the free-shipping amount does', () => {
    const reached = shippingOptions(rates, 7500, 7500);
    expect(paid(reached)).toEqual([
      ['RegularParcel', 0, 1420, true],
      ['Ground', 120, 1540, false],
      ['Xpresspost', 990, 2410, false],
    ]);
    expect(shippingOptions(rates, 1, 7500, true)).toEqual(reached);
    expect(shippingOptions(rates, 7500, 7500, true)).toEqual(reached); // both at once take nothing more off
    expect(shippingOptions(rates, 1, 0, true)).toEqual(reached); // and where the shop has no free-shipping amount
  });

  it('has nothing to make free without options', () => {
    expect(shippingOptions([], 1, 7500, true)).toEqual([]);
  });
});
