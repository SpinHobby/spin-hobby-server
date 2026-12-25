import { describe, expect, it } from 'vitest';
import { FINDS_EVENTS } from './analytics.service.js';
import { parseEvents } from './events.js';

describe('parseEvents', () => {
  it.each([...FINDS_EVENTS])('accepts %s', (name) => {
    expect(parseEvents([{ name }])).toEqual([{ name, productId: null }]);
  });

  it('still accepts the four original steps', () => {
    const names = ['visit', 'product_view', 'add_to_cart', 'checkout_view'];
    expect(parseEvents(names.map((name) => ({ name }))).map((e) => e.name)).toEqual(names);
  });

  it('drops an unknown name and keeps the known ones in the same batch', () => {
    const out = parseEvents([
      { name: 'add_to_cart', productId: ' P1 ' },
      { name: 'purchase' },
      { name: 42 },
      null,
      { name: 'checkout_view' },
    ]);
    expect(out).toEqual([
      { name: 'add_to_cart', productId: 'P1' },
      { name: 'checkout_view', productId: null },
    ]);
  });

  it('drops a home page block it does not know and keeps the rest of the batch', () => {
    const out = parseEvents([
      { name: 'home_click_wall' },
      { name: 'home_click_' },
      { name: 'home_click_attic' },
      { name: 'add_to_cart', productId: 'P1' },
    ]);
    expect(out.map((e) => e.name)).toEqual(['home_click_wall', 'add_to_cart']);
  });

  it('returns nothing, without an error, when every name is unknown', () => {
    expect(parseEvents([{ name: 'a' }, { name: 'b' }, {}])).toEqual([]);
  });
});
