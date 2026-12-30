import { describe, expect, it } from 'vitest';
import { amountsIn, checkReading, datesIn, gstNumberIn, parseAmount } from './reading.js';

const today = '2026-12-21';
const read = (
  transcript: string,
  values: object,
  categoryForVendor?: (v: string) => string | null,
) =>
  checkReading({ model: 'm', pages: 1, transcript, values }, { today, categoryForVendor }).fields;

const STAPLES = `STAPLES CANADA
Airdrie AB
2026-03-04 14:22
Paper 20.00
SUBTOTAL 40.00
GST 5% 2.00
TOTAL $42.00
VISA ****1111
GST# 123456782 RT0001`;

describe('amounts', () => {
  it('reads only what is clearly one amount', () => {
    expect(parseAmount('$1,234.50')).toBe(123450);
    expect(parseAmount('CAD 12.5')).toBe(1250);
    expect(parseAmount('12,50')).toBe(1250);
    expect(parseAmount(45.2)).toBe(4520);
    for (const bad of ['', 'abc', '12.345', '1.234.50', '-5.00', '12 or 13', null, {}])
      expect(parseAmount(bad)).toBeNull();
  });
  it('finds amounts in a line, not dates or longer numbers', () => {
    expect(amountsIn('2 x 10.00   1,020.00')).toEqual([1000, 102000]);
    expect(amountsIn('2026.03.04 v1.234')).toEqual([]);
  });
});

describe('dates', () => {
  it('keeps every day an unclear date could mean', () => {
    expect(datesIn('04/03/2026', today)).toEqual([['2026-04-03', '2026-03-04']]);
    expect(datesIn('25/03/2026', today)).toEqual([['2026-03-25']]);
    expect(datesIn('Mar 4, 2026 and 4 March 2026', today)).toEqual([
      ['2026-03-04'],
      ['2026-03-04'],
    ]);
    expect(datesIn('25/03/26', today)).toEqual([['2025-03-26', '2026-03-25']]);
    expect(datesIn('2027-01-01 2026-02-30', today)).toEqual([]);
  });
});

describe('GST numbers', () => {
  it('needs a right check digit and a sign that it is a GST number', () => {
    expect(gstNumberIn('GST: 123456782')).toBe('123456782 RT0001');
    expect(gstNumberIn('12345 6782 RT0001')).toBe('123456782 RT0001');
    expect(gstNumberIn('GST 123456789 RT0001')).toBeNull();
    expect(gstNumberIn('Order 123456782')).toBeNull();
  });
});

describe('checkReading', () => {
  const values = {
    docType: 'receipt',
    vendor: 'Staples Canada',
    date: '2026-03-04',
    subtotal: '40.00',
    gst: '2.00',
    total: '42.00',
    paymentMethod: 'credit',
    category: 'office',
  };

  it('is sure of what the text on the paper backs up', () => {
    const f = read(STAPLES, values);
    expect(f.vendor).toMatchObject({ value: 'Staples Canada', level: 'high' });
    expect(f.receiptDate).toMatchObject({ value: '2026-03-04', level: 'high' });
    expect(f.totalCents).toMatchObject({ value: 4200, level: 'high' });
    expect(f.gstCents).toMatchObject({ value: 200, level: 'high' });
    expect(f.currency).toMatchObject({ value: 'CAD', level: 'high' });
    expect(f.paymentMethod).toMatchObject({ value: 'credit', level: 'high' });
    expect(f.gstNumber?.value).toBe('123456782 RT0001');
    expect(f.category).toMatchObject({ value: 'office', level: 'medium' });
  });

  it('is not sure of a value that is not in the text', () => {
    const f = read(STAPLES, { ...values, vendor: 'Best Buy', total: '43.00', date: '2026-05-04' });
    expect(f.vendor?.level).toBe('low');
    expect(f.totalCents?.level).toBe('low');
    expect(f.receiptDate?.level).toBe('low');
  });

  it('never picks between two possible days', () => {
    const f = read('Shop\n04/03/2026\nTOTAL 5.00', { date: '2026-04-03', total: '5.00' });
    expect(f.receiptDate).toMatchObject({ level: 'low', options: ['2026-03-04', '2026-04-03'] });
  });

  it('does not take the cash handed over or the subtotal for a sure total', () => {
    const text = 'SUBTOTAL 40.00\nTOTAL 42.00\nCASH 50.00';
    expect(read(text, { total: '50.00' }).totalCents?.level).toBe('low');
    expect(read(text, { total: '40.00' }).totalCents?.level).toBe('low');
    expect(read(text, { total: '42.00' }).totalCents?.level).toBe('high');
  });

  it('leaves GST blank when none was seen, and says why for an e-Transfer', () => {
    const f = read('Interac e-Transfer\nYou sent $300.00 to Kai Prints\nMarch 9, 2026', {
      docType: 'etransfer',
      vendor: 'Kai Prints',
      date: '2026-03-09',
      total: '300.00',
      gst: '0',
    });
    expect(f.gstCents).toMatchObject({ value: null, level: 'low' });
    expect(f.gstCents?.note).toContain('e-Transfer');
    expect(f.paymentMethod?.value).toBe('etransfer');
    expect(f.currency?.value).toBe('CAD');
    expect(f.totalCents).toMatchObject({ value: 30000, level: 'high' });
  });

  it('takes "Amount" as the total on an e-Transfer screen only', () => {
    const text = 'Interac e-Transfer\n\nAmount\n\n$315.00\n\nDate\nApr 2, 2026';
    expect(read(text, { total: '315.00' }).totalCents).toMatchObject({
      value: 31500,
      level: 'high',
    });
    expect(read('Invoice\nItem Amount\n315.00', { total: '315.00' }).totalCents?.level).toBe('low');
  });

  it('doubts amounts that do not add up', () => {
    const f = read('SUBTOTAL 40.00\nGST 2.00\nTOTAL 24.00', {
      subtotal: '40',
      gst: '2',
      total: '24',
    });
    expect(f.totalCents?.level).toBe('low');
    expect(f.gstCents?.level).toBe('low');
  });

  it('leaves the currency open when the paper does not say', () => {
    expect(read('Shop\nTOTAL 5.00', { currency: 'CAD', total: '5.00' }).currency?.level).toBe(
      'low',
    );
    expect(read('Invoice\nTotal USD 5.00', { total: '5.00' }).currency?.value).toBe('USD');
  });

  it('prefers the category used before for the same vendor', () => {
    const f = read(STAPLES, values, () => 'supplies');
    expect(f.category).toMatchObject({ value: 'supplies', level: 'high' });
  });

  it('takes nonsense without failing', () => {
    for (const body of [null, 'x', {}, { values: 5, transcript: 7 }, { values: { total: {} } }])
      expect(checkReading(body, { today }).receiptCount).toBe(1);
  });
});
