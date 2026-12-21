import { describe, expect, it } from 'vitest';
import {
  claimOf,
  findDuplicates,
  missingFields,
  warningsOf,
  type DuplicateKey,
  type GstSettings,
  type ReceiptValues,
} from './receipt-math.js';

const gst: GstSettings = { registered: true, from: null, method: 'regular' };
const r = (over: Partial<ReceiptValues> = {}): ReceiptValues => ({
  vendor: 'Shop',
  receipt_date: '2026-03-04',
  currency: 'CAD',
  total_cents: 10500,
  gst_cents: 500,
  other_tax_cents: null,
  cad_total_cents: null,
  category: 'office',
  is_refund: false,
  business_percent: 100,
  gst_number: '123456782 RT0001',
  ...over,
});

describe('claimOf', () => {
  it('takes the GST claimed back out of the cost', () => {
    expect(claimOf(r(), gst)).toEqual({
      totalCents: 10500,
      gstCents: 500,
      gstCountedCents: 500,
      amountCents: 10000,
    });
  });
  it('keeps GST in the cost when it cannot be claimed: not registered, too early, or the quick method', () => {
    for (const s of [
      { ...gst, registered: false },
      { ...gst, from: '2026-04-01' },
      { ...gst, method: 'quick' as const },
    ])
      expect(claimOf(r(), s)).toMatchObject({ gstCountedCents: 0, amountCents: 10500 });
    expect(claimOf(r({ category: 'equipment' }), { ...gst, method: 'quick' })).toMatchObject({
      gstCountedCents: 500,
    });
    expect(claimOf(r(), { ...gst, from: '2026-03-04' })).toMatchObject({ gstCountedCents: 500 });
  });
  it('counts half of meals, cost and GST', () => {
    expect(claimOf(r({ category: 'meals' }), gst)).toMatchObject({
      gstCountedCents: 250,
      amountCents: 5000,
    });
  });
  it('counts only the business part', () => {
    expect(claimOf(r({ business_percent: 20 }), gst)).toMatchObject({
      gstCountedCents: 100,
      amountCents: 2000,
    });
  });
  it("counts a supplier's refund as a minus", () => {
    expect(claimOf(r({ is_refund: true }), gst)).toEqual({
      totalCents: -10500,
      gstCents: -500,
      gstCountedCents: -500,
      amountCents: -10000,
    });
  });
  it('uses the Canadian amount the bank charged, and waits for it', () => {
    const usd = r({ currency: 'USD', gst_cents: 0 });
    expect(claimOf(usd, gst)).toBeNull();
    expect(claimOf({ ...usd, cad_total_cents: 14312 }, gst)).toMatchObject({
      totalCents: 14312,
      amountCents: 14312,
    });
    expect(claimOf({ ...usd, gst_cents: 500, cad_total_cents: 21000 }, gst)).toMatchObject({
      gstCountedCents: 1000,
    });
  });
  it('takes GST collected out of income', () => {
    expect(claimOf(r({ category: 'sales' }), gst)).toMatchObject({
      gstCountedCents: 500,
      amountCents: 10000,
    });
  });
});

describe('missingFields and warningsOf', () => {
  it('asks for everything the return needs, and takes 0 GST as an answer', () => {
    expect(missingFields(r({ gst_cents: 0 }))).toEqual([]);
    expect(
      missingFields(
        r({ vendor: null, receipt_date: null, total_cents: null, gst_cents: null, category: 'x' }),
      ),
    ).toEqual(['vendor', 'receiptDate', 'totalCents', 'gstCents', 'category']);
    expect(missingFields(r({ currency: 'USD' }))).toEqual(['cadTotalCents']);
  });
  it('points at what looks wrong', () => {
    expect(warningsOf(r(), gst, '2026-12-21')).toEqual([]);
    expect(warningsOf(r({ gst_cents: 2000 }), gst, '2026-12-21')).toContain('gst_high');
    expect(warningsOf(r({ total_cents: 11500, gst_cents: 1500 }), gst, '2026-12-21')).toEqual([]);
    expect(warningsOf(r({ gst_cents: 20000 }), gst, '2026-12-21')).toContain('taxes_over_total');
    expect(warningsOf(r({ gst_number: null }), gst, '2026-12-21')).toEqual(['gst_number']);
    expect(warningsOf(r({ gst_number: null, total_cents: 9999 }), gst, '2026-12-21')).toEqual([]);
    expect(warningsOf(r({ receipt_date: '2027-01-01' }), gst, '2026-12-21')).toEqual([
      'future_date',
    ]);
  });
});

describe('findDuplicates', () => {
  const d = (id: string, over: Partial<DuplicateKey> = {}): DuplicateKey => ({
    id,
    status: 'to_review',
    vendor: 'Kai Prints',
    receipt_date: '2026-03-04',
    currency: 'CAD',
    total_cents: 30000,
    is_refund: false,
    reference: null,
    not_duplicate_of: [],
    ...over,
  });
  it('finds an invoice and the e-Transfer that paid it', () => {
    const found = findDuplicates([
      d('a'),
      d('b', { vendor: 'K. Tanaka', receipt_date: '2026-03-06' }),
      d('c', { receipt_date: '2026-03-20' }),
    ]);
    expect([...found.keys()].sort()).toEqual(['a', 'b']);
  });
  it('finds the same vendor and reference on any day', () => {
    const found = findDuplicates([
      d('a', { reference: 'INV-1001' }),
      d('b', { reference: 'inv 1001', receipt_date: '2026-06-01', total_cents: 100 }),
    ]);
    expect(found.get('a')).toEqual(['b']);
  });
  it('leaves out entries set aside, refunds of a purchase, and pairs a person cleared', () => {
    expect(findDuplicates([d('a'), d('b', { status: 'excluded' })]).size).toBe(0);
    expect(findDuplicates([d('a'), d('b', { is_refund: true })]).size).toBe(0);
    expect(findDuplicates([d('a'), d('b', { not_duplicate_of: ['a'] })]).size).toBe(0);
  });
});
