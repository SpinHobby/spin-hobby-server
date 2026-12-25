import { Injectable } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { Readable } from 'node:stream';
import { shopDay } from '../../../common/shop-day.js';
import type { AppUser } from '../../auth/auth.service.js';
import { AdminLog } from '../admin-log.service.js';
import { RECEIPT_TYPES } from './file-type.js';
import { categoryOf, DOC_TYPES, PAYMENT_METHODS } from './receipt-categories.js';
import { ReceiptDrive } from './receipt-drive.service.js';
import type { GstSettings } from './receipt-math.js';
import {
  isIncome,
  matchesYear,
  receiptLabel,
  ReceiptsService,
  summarise,
  yearOf,
  type Entry,
  type ReceiptRow,
} from './receipts.service.js';
import { zipBuffer, zipStream, type ZipFile } from './zip.js';

const MONEY = '"$"#,##0.00;[Red]-"$"#,##0.00';
const dollars = (cents: number | null | undefined) => (cents == null ? null : cents / 100);
const labelOf = (list: readonly { key: string; label: string }[], key: string | null) =>
  list.find((x) => x.key === key)?.label ?? '';

/** What is missing or odd, for the "Still to check" sheet. */
const PROBLEM: Record<string, string> = {
  file_missing: 'the original is not in Google Drive any more',
  file_unread: 'Google Drive did not give it this time; download the package again',
  file_changed: 'the original was changed in Google Drive after it was added',
  vendor: 'no name',
  receiptDate: 'no date',
  totalCents: 'no total',
  currency: 'no currency',
  cadTotalCents: 'no amount in Canadian dollars',
  gstCents: 'GST not checked',
  category: 'no category',
  gst_high: 'GST looks too high',
  gst_number: '$100 or more, and no GST number of the supplier',
  future_date: 'date in the future',
  taxes_over_total: 'tax is more than the total',
};

/** The file's name in the package: "R-0012 2026-03-04 Staples 42.00.pdf". */
export function packageName(r: ReceiptRow) {
  const vendor = (r.vendor ?? '')
    .replace(/[\\/:*?"<>|#%\p{Cc}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 50)
    .replace(/[. ]+$/, '');
  const total = r.total_cents === null ? '' : (r.total_cents / 100).toFixed(2);
  const name = [receiptLabel(r.number), r.receipt_date, vendor, total].filter(Boolean).join(' ');
  return `${name}.${RECEIPT_TYPES[r.mime_type] ?? 'bin'}`;
}

const absentLine = (r: ReceiptRow, state: string) =>
  `${packageName(r)} (${r.file_name}): ${PROBLEM[`file_${state}`]}`;

/** What the accountant gets: a workbook, or a .zip of the workbook with every receipt. */
@Injectable()
export class ReceiptsExportService {
  constructor(
    private readonly receipts: ReceiptsService,
    private readonly files: ReceiptDrive,
    private readonly log: AdminLog,
  ) {}

  async workbook(user: AppUser, yearParam: unknown) {
    const year = yearOf(yearParam);
    // the workbook can be made without Drive; then it says that the files were not checked
    const filesChecked = await this.receipts.checkFiles().then(
      () => true,
      () => false,
    );
    const { entries, gst } = await this.gather(year);
    await this.log.write(user.id, 'receipts.exported', year, { kind: 'xlsx' });
    return {
      bytes: await buildWorkbook(entries, gst, year, shopDay(), { filesChecked }),
      name: `Spin Hobby - Receipts ${year}.xlsx`,
    };
  }

  /** The .zip, made while it is sent: one receipt at a time passes through the server. */
  async package(user: AppUser, yearParam: unknown) {
    const year = yearOf(yearParam);
    await this.receipts.checkFiles();
    const { entries, gst } = await this.gather(year);
    // a file with several entries goes in once, under its first entry's name
    const names = new Map<string, { path: string; row: ReceiptRow }>();
    const absent = new Map<string, string>();
    for (const { row } of [...entries].sort((a, b) => a.row.number - b.row.number)) {
      if (row.status === 'excluded' || names.has(row.file_id) || absent.has(row.file_id)) continue;
      if (row.file_state === 'ok')
        names.set(row.file_id, { path: `receipts/${packageName(row)}`, row });
      else absent.set(row.file_id, absentLine(row, row.file_state));
    }
    const book = await buildWorkbook(entries, gst, year, shopDay(), {
      fileOf: (r) => names.get(r.file_id)?.path ?? null,
    });
    await this.log.write(user.id, 'receipts.exported', year, { kind: 'zip', files: names.size });
    const { files } = this;
    const contents = async function* (): AsyncGenerator<ZipFile> {
      yield zipBuffer(`Receipts ${year}.xlsx`, book);
      const lost = [...absent.values()];
      let inARow = 0;
      for (const { path, row } of names.values()) {
        const { state, bytes } = await files.whole(row);
        if (bytes) yield zipBuffer(path, bytes);
        else lost.push(absentLine(row, state));
        // Google is not there at all: better no package than an almost empty one
        inARow = state === 'unread' ? inARow + 1 : 0;
        if (inARow === 3) throw new Error('Google Drive stopped answering during the export.');
      }
      if (lost.length)
        yield zipBuffer(
          'MISSING FILES.txt',
          Buffer.from(`These receipts are NOT in this package:\r\n${lost.join('\r\n')}\r\n`),
        );
    };
    return {
      stream: Readable.from(zipStream(contents()), { objectMode: false }),
      name: `Spin Hobby - Receipts ${year}.zip`,
    };
  }

  private async gather(year: string) {
    const [all, gst] = await Promise.all([this.receipts.all(), this.receipts.settings()]);
    // entries with no date go with every year, on the "Still to check" sheet, so they are not forgotten
    const entries = all
      .filter(
        (e) => matchesYear(e.row, year) || (!e.row.receipt_date && e.row.status !== 'excluded'),
      )
      .reverse();
    return { entries, gst };
  }
}

/** The workbook: a summary by line of form T2125, then the entries. `fileOf`: where a receipt is inside the package, for its link. */
export async function buildWorkbook(
  entries: Entry[],
  gst: GstSettings,
  year: string,
  today: string,
  {
    fileOf = () => null,
    filesChecked = true,
  }: { fileOf?: (r: ReceiptRow) => string | null; filesChecked?: boolean } = {},
): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  book.creator = 'Spin Hobby';
  book.calcProperties.fullCalcOnLoad = true;
  summarySheet(book, entries, gst, year, today, filesChecked);
  const confirmed = entries.filter((e) => e.row.status === 'confirmed');
  entrySheet(
    book,
    'Costs',
    confirmed.filter((e) => !isIncome(e)),
    fileOf,
  );
  entrySheet(book, 'Money in', confirmed.filter(isIncome), fileOf);
  const toCheck = entries.filter((e) => e.row.status === 'to_review');
  entrySheet(book, 'Still to check', toCheck, fileOf, {
    title: 'What to check',
    text: (e) =>
      [
        ...[...e.missing, ...e.warnings].map((k) => PROBLEM[k] ?? k),
        ...e.duplicates.map((d) => `may be the same as ${receiptLabel(d.number)}`),
      ].join('; ') || 'nobody has confirmed it',
  });
  const aside = entries.filter((e) => e.row.status === 'excluded');
  entrySheet(book, 'Not counted', aside, fileOf, {
    title: 'Why it is not counted',
    text: (e) => e.row.exclude_reason ?? '',
  });
  return Buffer.from(await book.xlsx.writeBuffer());
}

function summarySheet(
  book: ExcelJS.Workbook,
  entries: Entry[],
  gst: GstSettings,
  year: string,
  today: string,
  filesChecked: boolean,
) {
  const summary = summarise(entries);
  const s = book.addWorksheet('Summary', { pageSetup: { fitToPage: true, fitToHeight: 0 } });
  s.columns = [12, 58, 11, 16, 18, 20].map((width) => ({ width }));
  const title = year === 'all' ? 'for all years' : year;
  s.addRow([`Spin Hobby – receipts ${title}`]).font = { bold: true, size: 14 };
  s.addRow([`Made on ${today}. All amounts in Canadian dollars.`]);
  const method =
    gst.method === 'quick'
      ? 'quick method (GST on ordinary costs is not claimed back)'
      : 'regular method';
  const since = gst.from ? ` from ${gst.from}` : '';
  s.addRow([gst.registered ? `GST: registered${since}, ${method}.` : 'GST: not registered.']);
  s.addRow([
    'These are records to prepare the return, not the return itself. An accountant should check them.',
  ]).font = { italic: true };
  if (summary.toReview)
    s.addRow([
      `${summary.toReview} not checked yet and NOT in these sums: see the sheet "Still to check".`,
    ]).font = { bold: true, color: { argb: 'FFC00000' } };

  const red = { bold: true, color: { argb: 'FFC00000' } };
  const noFile = entries.filter((e) => e.row.status !== 'excluded' && e.row.file_state !== 'ok');
  if (noFile.length)
    s.addRow([
      `${noFile.length} without a good original file: see the red names in the column "File".`,
    ]).font = red;
  if (!filesChecked)
    s.addRow([
      'Google Drive could not be reached, so it was not checked that every original file is still there.',
    ]).font = red;

  const section = (
    heading: string,
    groups: string[],
    paidTitle: string,
    gstTitle: string,
    amountTitle: string,
  ) => {
    const lines = summary.lines.filter((l) => groups.includes(l.group));
    if (!lines.length) return;
    s.addRow([]);
    s.addRow([heading]).font = { bold: true, size: 12 };
    headerRow(
      s.addRow(['T2125 line', 'Name on the form', 'Receipts', paidTitle, gstTitle, amountTitle]),
    );
    const first = s.rowCount + 1;
    for (const l of lines)
      s.addRow([
        Number(l.line),
        l.claimPercent < 100 ? `${l.label} (${l.claimPercent}% counted)` : l.label,
        l.count,
        dollars(l.totalCents),
        dollars(l.gstCents),
        dollars(l.amountCents),
      ]);
    const last = s.rowCount;
    const sum = (column: string, result: number) => ({
      formula: `SUM(${column}${first}:${column}${last})`,
      result,
    });
    const add = (field: 'totalCents' | 'gstCents' | 'amountCents') =>
      lines.reduce((t, l) => t + l[field], 0) / 100;
    const count = lines.reduce((t, l) => t + l.count, 0);
    const total = s.addRow([
      '',
      'Total',
      sum('C', count),
      sum('D', add('totalCents')),
      sum('E', add('gstCents')),
      sum('F', add('amountCents')),
    ]);
    total.font = { bold: true };
    total.eachCell((cell) => (cell.border = { top: { style: 'thin' } }));
    for (let i = first; i <= s.rowCount; i++)
      for (const column of ['D', 'E', 'F']) s.getCell(`${column}${i}`).numFmt = MONEY;
  };
  section(
    'Costs',
    ['stock', 'expense', 'home'],
    'Total paid',
    'GST to claim back',
    'Cost for the return',
  );
  section(
    'Equipment (claimed over several years, as CCA)',
    ['asset'],
    'Total paid',
    'GST to claim back',
    'Cost of the equipment',
  );
  section(
    'Money in, from receipts only',
    ['income'],
    'Total received',
    'GST collected',
    'Income without GST',
  );
  s.addRow([]);
  for (const note of [
    'Website and store sales are NOT here. They are in Admin > Audit > Sales records.',
    'Purchases (line 8320): the return also needs the value of the stock at the start and at the end of the year.',
    'Meals: half is counted. Some meals are an exception to that rule.',
    'Equipment, home and vehicle costs have rules of their own. Ask the accountant.',
    "From $100, the CRA asks for the supplier's GST number on the receipt; from $500 also for the buyer's name, what was bought and the terms of payment.",
  ])
    s.addRow([`• ${note}`]);
}

interface SheetColumn {
  title: string;
  width: number;
  value: (e: Entry) => ExcelJS.CellValue;
  format?: string;
}

function entrySheet(
  book: ExcelJS.Workbook,
  title: string,
  rows: Entry[],
  fileOf: (r: ReceiptRow) => string | null,
  extra?: { title: string; text: (e: Entry) => string },
) {
  const income = title === 'Money in';
  const sheet = book.addWorksheet(title, {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1 }],
    pageSetup: {
      orientation: 'landscape',
      fitToPage: true,
      fitToHeight: 0,
      printTitlesRow: '1:1',
    },
  });
  const money = (name: string, value: (e: Entry) => number | null | undefined): SheetColumn => ({
    title: name,
    width: 14,
    value: (e) => dollars(value(e)),
    format: MONEY,
  });
  const text = (
    name: string,
    width: number,
    value: (r: ReceiptRow) => string | number | null | undefined,
  ): SheetColumn => ({ title: name, width, value: (e) => value(e.row) ?? '' });
  const signed = (r: ReceiptRow, cents: number | null) =>
    cents === null ? null : r.is_refund ? -cents : cents;

  const columns: SheetColumn[] = [
    text('No.', 9, (r) => receiptLabel(r.number)),
    text('Date', 12, (r) => r.receipt_date),
    text(income ? 'From' : 'Paid to', 30, (r) => r.vendor),
    ...(extra ? [{ title: extra.title, width: 44, value: extra.text }] : []),
    text('T2125 line', 10, (r) => Number(categoryOf(r.category)?.line) || null),
    text('Category', 34, (r) => categoryOf(r.category)?.label),
    text('Currency', 9, (r) => r.currency),
    money('Total on receipt', (e) => signed(e.row, e.row.total_cents)),
    money('Total in CAD', (e) => e.claim?.totalCents),
    money('GST / HST in CAD', (e) => e.claim?.gstCents),
    money('PST / QST', (e) => signed(e.row, e.row.other_tax_cents)),
    {
      title: 'Business part',
      width: 10,
      value: (e) => e.row.business_percent / 100,
      format: '0%',
    },
    money(income ? 'GST collected' : 'GST to claim back', (e) => e.claim?.gstCountedCents),
    money(income ? 'Income without GST' : 'Cost for the return', (e) => e.claim?.amountCents),
    text('Paid by', 13, (r) => labelOf(PAYMENT_METHODS, r.payment_method)),
    text('Reference', 18, (r) => r.reference),
    text('GST number', 20, (r) => r.gst_number),
    text('Kind', 11, (r) => labelOf(DOC_TYPES, r.doc_type)),
    text('Refund', 8, (r) => (r.is_refund ? 'yes' : '')),
    text('Note', 30, (r) => r.note),
    {
      title: 'File',
      width: 44,
      value: ({ row }) => {
        if (row.file_state !== 'ok')
          return `${row.file_state === 'missing' ? 'MISSING' : 'CHANGED'} in Google Drive: ${row.file_name}`;
        const path = fileOf(row);
        return path
          ? { text: path.slice('receipts/'.length), hyperlink: encodeURI(path) }
          : row.file_name;
      },
    },
  ];
  columns.forEach((c, i) => (sheet.getColumn(i + 1).width = c.width));
  headerRow(sheet.addRow(columns.map((c) => c.title)));
  for (const e of rows) {
    const line = sheet.addRow(columns.map((c) => c.value(e)));
    columns.forEach((c, i) => {
      if (c.format) line.getCell(i + 1).numFmt = c.format;
    });
    if (e.row.file_state !== 'ok')
      line.getCell(columns.length).font = { bold: true, color: { argb: 'FFC00000' } };
    else if (fileOf(e.row))
      line.getCell(columns.length).font = { color: { argb: 'FF0563C1' }, underline: true };
  }
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: rows.length + 1, column: columns.length },
  };
}

function headerRow(row: ExcelJS.Row) {
  row.font = { bold: true };
  row.alignment = { wrapText: true, vertical: 'middle' };
  row.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE7E6E6' } };
    cell.border = { bottom: { style: 'thin' } };
  });
}
