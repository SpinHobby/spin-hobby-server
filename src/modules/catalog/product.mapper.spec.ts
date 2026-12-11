import { describe, expect, it } from 'vitest';
import type { StorefrontModel, StorefrontProductRow } from '../../database/rows.js';
import { publicModel, publicProduct } from './product.mapper.js';

const row: StorefrontProductRow = {
  id: 'FIG1',
  variation_id: 'FIG1_V',
  name: 'Rem',
  series: 'Re:Zero',
  character: 'Rem',
  category: 'Figures',
  category_id: null,
  description: null,
  jan_code: null,
  images: ['https://sq.example/rem.jpg'],
  price_cents: 4500,
  compare_at_cents: null,
  currency: 'CAD',
  status: 'in',
  stock_count: 3,
  release_month: null,
  order_by_date: null,
  rank: null,
  max_per_customer: null,
  is_featured: false,
  sort_order: 0,
  source: 'square',
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
};
const MODEL = {
  url: 'https://files.example/rem-box.glb',
  kind: 'box' as const,
  label: 'Built from photos of the box: the box only, not what is inside.',
  heightMm: 230,
  posterUrl: null,
};

describe("the storefront's product", () => {
  it('has no model key when the product has none (or only a hidden one: the view gives null)', () => {
    expect('model' in publicProduct(row)).toBe(false);
    expect('model' in publicProduct({ ...row, model: null })).toBe(false);
  });

  it("carries the model's address, kind, sentence, real height and picture", () => {
    expect(publicProduct({ ...row, model: MODEL }).model).toEqual(MODEL);
    expect(
      publicProduct({
        ...row,
        model: { ...MODEL, heightMm: null, posterUrl: 'https://files.example/rem.jpg' },
      }).model,
    ).toEqual({ ...MODEL, heightMm: null, posterUrl: 'https://files.example/rem.jpg' });
  });

  it('leaves the photos as they are: a model is never one of them', () => {
    expect(publicProduct({ ...row, model: MODEL }).images).toEqual(['https://sq.example/rem.jpg']);
  });

  it('fills a missing height or picture with null and drops a model without an address', () => {
    const partial = { url: MODEL.url, kind: 'scan', label: MODEL.label } as StorefrontModel;
    expect(publicModel(partial)).toEqual({ ...partial, heightMm: null, posterUrl: null });
    expect(publicModel({ ...MODEL, url: '' })).toBeUndefined();
    expect(publicModel(undefined)).toBeUndefined();
  });
});
