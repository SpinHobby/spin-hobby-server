import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_LAYOUT, LAYOUT_SECTIONS, shopperLayout, storefrontLayout } from './layout.js';

describe('storefrontLayout', () => {
  it('is the default layout when nothing is stored', () => {
    expect(storefrontLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(storefrontLayout({})).toEqual(DEFAULT_LAYOUT);
  });

  it('keeps the chosen order, adds blocks it does not list, and never hides the product grid', () => {
    const layout = storefrontLayout({
      sections: [
        { id: 'shop', visible: false },
        { id: 'hero', visible: false },
      ],
      columns: 4,
      sidebar: 'right',
    });
    expect(layout.sections.map((s) => s.id)).toEqual([
      'shop',
      'hero',
      ...LAYOUT_SECTIONS.filter((id) => id !== 'shop' && id !== 'hero'),
    ]);
    expect(layout.sections[0]).toEqual({ id: 'shop', visible: true });
    expect(layout.sections[1]).toEqual({ id: 'hero', visible: false });
    expect(layout.columns).toBe(4);
    expect(layout.sidebar).toBe('right');
    expect(layout.productView).toBe('grid');
  });

  it('refuses unknown blocks, repeats and values', () => {
    expect(() => storefrontLayout({ sections: [{ id: 'banner' }] })).toThrow();
    expect(() => storefrontLayout({ sections: [{ id: 'hero' }, { id: 'hero' }] })).toThrow();
    expect(() => storefrontLayout({ columns: 9 })).toThrow();
    expect(() => storefrontLayout({ sidebar: 'top' })).toThrow();
    expect(() => storefrontLayout({ announcementBar: 'yes' })).toThrow();
    expect(() => storefrontLayout('grid')).toThrow();
  });

  it('accepts the Under $35 block in a saved layout', () => {
    const layout = storefrontLayout({
      sections: [
        { id: 'under35', visible: false },
        { id: 'hero', visible: true },
      ],
    });
    expect(layout.sections[0]).toEqual({ id: 'under35', visible: false });
    expect(layout.sections.map((s) => s.id).sort()).toEqual([...LAYOUT_SECTIONS].sort());
  });

  it('merges a layout saved before the Under $35 block: order and visibility kept, the new block added at the end, shown', () => {
    const old = [
      'shop',
      'hero',
      'trust',
      'preorders',
      'lists',
      'series',
      'recent',
      'sold',
      'about',
      'events',
    ];
    const layout = storefrontLayout({
      sections: old.map((id) => ({ id, visible: id !== 'trust' })),
    });
    expect(layout.sections.map((s) => s.id)).toEqual([...old, 'fresh', 'under35']);
    expect(layout.sections.find((s) => s.id === 'trust')).toEqual({ id: 'trust', visible: false });
    expect(layout.sections.at(-1)).toEqual({ id: 'under35', visible: true });
    expect(layout.sections.at(-2)).toEqual({ id: 'fresh', visible: true });
    // the same layout, merged again, comes out the same
    expect(storefrontLayout(layout)).toEqual(layout);
  });

  it('accepts the fresh block in a saved layout, hidden or moved', () => {
    const layout = storefrontLayout({
      sections: [
        { id: 'fresh', visible: false },
        { id: 'hero', visible: true },
      ],
    });
    expect(layout.sections[0]).toEqual({ id: 'fresh', visible: false });
    expect(layout.sections.map((s) => s.id).sort()).toEqual([...LAYOUT_SECTIONS].sort());
    expect(LAYOUT_SECTIONS).toContain('fresh');
  });

  it('merges a layout saved before the fresh block (it had Under $35): same order, fresh added at the end, shown', () => {
    const saved = [
      'hero',
      'trust',
      'preorders',
      'lists',
      'series',
      'recent',
      'under35',
      'shop',
      'sold',
      'about',
      'events',
    ];
    const layout = storefrontLayout({
      sections: saved.map((id) => ({ id, visible: id !== 'sold' })),
    });
    expect(layout.sections.map((s) => s.id)).toEqual([...saved, 'fresh']);
    expect(layout.sections.find((s) => s.id === 'sold')).toEqual({ id: 'sold', visible: false });
    expect(layout.sections.at(-1)).toEqual({ id: 'fresh', visible: true });
    expect(storefrontLayout(layout)).toEqual(layout);
  });

  it('puts the two newer blocks in the same default order as the website: fresh, then under35, ahead of the shop', () => {
    const ids = LAYOUT_SECTIONS as readonly string[];
    expect(ids.indexOf('fresh')).toBe(ids.indexOf('under35') - 1);
    expect(ids.indexOf('under35')).toBe(ids.indexOf('shop') - 1);
  });
});

describe('shopperLayout (what the website is sent)', () => {
  const before = [
    'hero',
    'trust',
    'preorders',
    'lists',
    'series',
    'recent',
    'shop',
    'sold',
    'about',
    'events',
  ];
  afterEach(() => {
    delete process.env.FINDS_BLOCKS;
  });

  it('leaves the newer blocks out unless FINDS_BLOCKS=on: the same ten blocks as before', () => {
    delete process.env.FINDS_BLOCKS;
    expect(shopperLayout(null).sections.map((s) => s.id)).toEqual(before);
    const saved = storefrontLayout({ sections: [{ id: 'fresh', visible: false }] });
    expect(shopperLayout(saved).sections.map((s) => s.id)).not.toContain('fresh');
    expect(shopperLayout(saved).sections.map((s) => s.id)).not.toContain('under35');
    process.env.FINDS_BLOCKS = 'off';
    expect(shopperLayout(null).sections).toHaveLength(10);
  });

  it('includes them when FINDS_BLOCKS=on', () => {
    process.env.FINDS_BLOCKS = 'on';
    expect(shopperLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(shopperLayout(null).sections).toHaveLength(12);
  });
});
