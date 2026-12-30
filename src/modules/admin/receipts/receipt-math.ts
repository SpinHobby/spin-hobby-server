import { categoryOf } from './receipt-categories.js';

// The sums behind the Receipts page and its export, in whole cents. Nothing here is stored: it is worked out from the entry each time.

export interface GstSettings {
  registered: boolean;
  /** The first day the shop was registered, if known; before it no GST can be claimed. */
  from: string | null;
  /** `quick`: the CRA's quick method, where GST on ordinary costs is not claimed back but is part of the cost. */
  method: 'regular' | 'quick';
}

/** The values the sums and checks need (a row of `receipts`). */
export interface ReceiptValues {
  vendor: string | null;
  receipt_date: string | null;
  currency: string | null;
  total_cents: number | null;
  gst_cents: number | null;
  other_tax_cents: number | null;
  cad_total_cents: number | null;
  category: string | null;
  is_refund: boolean;
  business_percent: number;
  gst_number: string | null;
}

/** From this total up, the CRA wants the supplier's GST number on the receipt before GST can be claimed back. */
export const GST_NUMBER_FROM_CENTS = 100_00;

/** What still has to be filled in before a person can confirm the entry. */
export function missingFields(r: ReceiptValues): string[] {
  return [
    !r.vendor && 'vendor',
    !r.receipt_date && 'receiptDate',
    r.total_cents === null && 'totalCents',
    !r.currency && 'currency',
    r.currency && r.currency !== 'CAD' && r.cad_total_cents === null && 'cadTotalCents',
    // 0 is an answer ("no GST on it"); empty means nobody has looked
    r.gst_cents === null && 'gstCents',
    !categoryOf(r.category) && 'category',
  ].filter((f): f is string => !!f);
}

export interface Claim {
  /** The whole amount in Canadian dollars. */
  totalCents: number;
  /** All the GST / HST on it, in Canadian dollars. */
  gstCents: number;
  /** Costs: GST that can be claimed back (input tax credit). Income: GST collected, to pay to the CRA. */
  gstCountedCents: number;
  /** Costs: the cost for the return, without the GST claimed back. Income: the income without GST. */
  amountCents: number;
}

/**
 * What an entry adds to the return; null while its amounts are not complete. A supplier's refund counts as a minus.
 *
 * With GST claimed back, the cost is entered without that GST (T2125: "if ... an input tax credit has been claimed, do not include
 * GST/HST"). Meals: half of the cost and half of the GST. A receipt in another currency uses the Canadian amount the bank charged, and
 * its GST at that same rate.
 */
export function claimOf(r: ReceiptValues, gst: GstSettings): Claim | null {
  const category = categoryOf(r.category);
  if (!category || r.total_cents === null || r.gst_cents === null || !r.currency) return null;
  const foreign = r.currency !== 'CAD';
  if (foreign && r.cad_total_cents === null) return null;
  const total = foreign ? r.cad_total_cents! : r.total_cents;
  const allGst = !foreign
    ? r.gst_cents
    : r.total_cents > 0
      ? Math.round((r.gst_cents * total) / r.total_cents)
      : 0;
  const registered =
    gst.registered && (!gst.from || (!!r.receipt_date && r.receipt_date >= gst.from));
  const sign = r.is_refund ? -1 : 1;
  const money = (cents: number) => sign * cents || 0; // never -0

  if (category.group === 'income') {
    const collected = registered ? allGst : 0;
    return {
      totalCents: money(total),
      gstCents: money(allGst),
      gstCountedCents: money(collected),
      amountCents: money(total - collected),
    };
  }
  const share = (r.business_percent / 100) * (category.claimPercent / 100);
  // the quick method still allows the GST on equipment
  const claimable = registered && (gst.method === 'regular' || category.group === 'asset');
  const back = claimable ? Math.round(allGst * share) : 0;
  return {
    totalCents: money(total),
    gstCents: money(allGst),
    gstCountedCents: money(back),
    amountCents: money(Math.round(total * share) - back),
  };
}

export type Warning = 'gst_high' | 'gst_number' | 'future_date' | 'taxes_over_total';

/** Things worth a second look, which do not stop anyone from confirming. `today`: YYYY-MM-DD in the shop's time zone. */
export function warningsOf(r: ReceiptValues, gst: GstSettings, today: string): Warning[] {
  const out: Warning[] = [];
  if (r.receipt_date && r.receipt_date > today) out.push('future_date');
  if (r.total_cents !== null && r.gst_cents !== null) {
    const taxes = r.gst_cents + (r.other_tax_cents ?? 0);
    if (taxes > r.total_cents) out.push('taxes_over_total');
    // the highest HST is 15%; half a cent of rounding either way
    else if (r.gst_cents > Math.ceil((r.total_cents - r.gst_cents) * 0.15) + 1)
      out.push('gst_high');
  }
  const claim = claimOf(r, gst);
  if (
    claim &&
    categoryOf(r.category)?.group !== 'income' &&
    claim.gstCountedCents !== 0 &&
    Math.abs(claim.totalCents) >= GST_NUMBER_FROM_CENTS &&
    !r.gst_number
  )
    out.push('gst_number');
  return out;
}

export interface DuplicateKey {
  id: string;
  status: string;
  vendor: string | null;
  receipt_date: string | null;
  currency: string | null;
  total_cents: number | null;
  is_refund: boolean;
  reference: string | null;
  not_duplicate_of: string[];
}

const DAY = 86_400_000;
const plain = (s: string | null) => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Entries that may be the same purchase counted twice (an invoice and the e-transfer that paid it): the same total within three days, or
 * the same vendor and reference number. Entries set aside don't count, nor pairs a person said are different.
 */
export function findDuplicates(rows: DuplicateKey[]): Map<string, string[]> {
  const found = new Map<string, Set<string>>();
  const pair = (a: DuplicateKey, b: DuplicateKey) => {
    if (a.id === b.id || a.not_duplicate_of.includes(b.id) || b.not_duplicate_of.includes(a.id))
      return;
    for (const [x, y] of [
      [a, b],
      [b, a],
    ]) {
      const set = found.get(x.id) ?? new Set();
      set.add(y.id);
      found.set(x.id, set);
    }
  };
  const groups = new Map<string, DuplicateKey[]>();
  const add = (key: string, r: DuplicateKey) => groups.set(key, [...(groups.get(key) ?? []), r]);
  for (const r of rows) {
    if (r.status === 'excluded') continue;
    if (r.total_cents && r.receipt_date)
      add(`t|${r.currency ?? 'CAD'}|${r.total_cents}|${r.is_refund}`, r);
    if (plain(r.reference).length >= 4 && plain(r.vendor))
      add(`r|${plain(r.vendor)}|${plain(r.reference)}|${r.is_refund}`, r);
  }
  for (const [key, group] of groups) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i++)
      for (let j = i + 1; j < group.length; j++) {
        const days =
          Math.abs(
            Date.parse(group[i].receipt_date ?? '') - Date.parse(group[j].receipt_date ?? ''),
          ) / DAY;
        if (key.startsWith('r|') || days <= 3) pair(group[i], group[j]);
      }
  }
  return new Map([...found].map(([id, set]) => [id, [...set]]));
}
