import ExcelJS from 'exceljs';

// The spreadsheet a consignment partner receives: one row per product with its photo, our item id (the SKU), barcode,
// name, series, category, quantity, selling price and the partner's cost. It must open the same in Excel and Google
// Sheets, so it keeps to what both read: plain cells, formulas with their result saved, photos placed over their cell
// (not "in-cell" pictures), one frozen header row, a filter and print settings. No merged cells, no tables, no macros.

/** One product line of the catalogue. */
export interface CatalogueRow {
  sku: string | null;
  upc: string | null;
  /** The full name, with the variation's name when the item has more than one. */
  name: string;
  series: string | null;
  category: string | null;
  /** Units available; null when Square doesn't count it (the cell stays blank). */
  stock: number | null;
  priceCents: number;
  imageUrl: string | null;
}

export interface CatalogueOptions {
  partner: string;
  /** The partner's cost as a share of the selling price, in percent (65 = 65%). */
  sharePercent: number;
  /** The day the catalogue is made, YYYY-MM-DD. */
  date: string;
  /**
   * How long fetching photos may take in all, in ms: past it the remaining rows go without a photo, so one slow photo
   * host can't hold the download for minutes. Default PHOTO_BUDGET_MS.
   */
  photoBudgetMs?: number;
}

/** A small JPEG or PNG of the product photo at this address, or null when there is none to show. */
export type ThumbnailFetcher = (url: string) => Promise<Buffer | null>;

export const HEADERS = [
  'Product Photo',
  'Item ID',
  'UPC / JAN',
  'Product Name',
  'Series',
  'Category',
  'Quantity Available',
  'SRP (CAD)',
  'Consignment Cost (CAD)',
] as const;

/** Where things sit on the sheet (1-based rows, as Excel numbers them). */
export const LAYOUT = {
  titleRow: 1,
  dateRow: 2,
  shareRow: 3,
  noteRow: 4,
  headerRow: 6,
  firstDataRow: 7,
  /** The cell holding the partner's share; every cost formula reads it, so changing it updates the sheet. */
  shareCell: '$B$3',
} as const;

/** Photo size in pixels, and a row tall enough for it (points: 1 px = 0.75 pt) with a small margin. */
const PHOTO_PX = 100;
const PHOTO_ROW_HEIGHT = 82;
const CURRENCY = '"$"#,##0.00';
export const PHOTO_BUDGET_MS = 90_000;

const COLUMN_WIDTHS = [16, 10, 16, 48, 24, 22, 11, 12, 14];

/** Drawing positions are in EMU: 9,525 to a pixel. */
const EMU_PER_PX = 9525;
/**
 * The photo's place in its cell (pixels from the cell's top left): column A is 16 characters (about 117 px) and the
 * row 82 pt (about 109 px), so the 100 px photo sits inside it with a margin.
 */
const PHOTO_LEFT_PX = 8;
const PHOTO_TOP_PX = 4;

/** The share as a percentage with only the decimals it has: 65% (not "65.%"), 62.5%, 62.55%. */
function percentFormat(sharePercent: number) {
  const decimals = (String(round2(sharePercent)).split('.')[1] ?? '').length;
  return decimals ? `0.${'0'.repeat(decimals)}%` : '0%';
}

/** Rounded to cents as Excel's ROUND does (to 15 significant digits first, so 6.825 rounds up like it reads). */
const round2 = (n: number) => Math.round(Number((n * 100).toPrecision(12))) / 100;

/** The file name staff download: "Spin Hobby - Oomomo Calgary Product Catalogue - 2026-12-15.xlsx". */
export function catalogueFileName(partner: string, date: string) {
  const safe =
    partner
      .replace(/[\\/:*?"<>|\p{Cc}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 80) || 'Partner';
  return `Spin Hobby - ${safe} Product Catalogue - ${date}.xlsx`;
}

/**
 * Builds the catalogue workbook. Photos are fetched one at a time through `thumbnail` (the server has little memory to
 * spare), each address once, within `photoBudgetMs` in all; a photo that can't be fetched leaves its cell empty and
 * never stops the export.
 */
export async function buildCatalogueXlsx(
  rows: CatalogueRow[],
  options: CatalogueOptions,
  thumbnail: ThumbnailFetcher,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Spin Hobby';
  workbook.created = new Date(`${options.date}T12:00:00Z`);
  // Excel works the formulas out again on opening (a result of 0 is not kept in the file); Sheets always does.
  workbook.calcProperties.fullCalcOnLoad = true;
  const sheet = workbook.addWorksheet('Catalogue', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: LAYOUT.headerRow }],
    pageSetup: {
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      printTitlesRow: `${LAYOUT.headerRow}:${LAYOUT.headerRow}`,
      margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.3, footer: 0.3 },
    },
  });
  COLUMN_WIDTHS.forEach((width, i) => (sheet.getColumn(i + 1).width = width));

  const share = options.sharePercent / 100;
  const sharePercentText = String(round2(options.sharePercent));
  const title = sheet.getCell(`A${LAYOUT.titleRow}`);
  title.value = `Spin Hobby – Product Catalogue for ${options.partner}`;
  title.font = { bold: true, size: 14 };
  sheet.getCell(`A${LAYOUT.dateRow}`).value = 'Date';
  sheet.getCell(`A${LAYOUT.dateRow}`).font = { bold: true };
  sheet.getCell(`B${LAYOUT.dateRow}`).value = options.date;
  sheet.getCell(`A${LAYOUT.shareRow}`).value = 'Vendor share';
  sheet.getCell(`A${LAYOUT.shareRow}`).font = { bold: true };
  const shareCell = sheet.getCell(`B${LAYOUT.shareRow}`);
  shareCell.value = share;
  shareCell.numFmt = percentFormat(options.sharePercent);
  sheet.getCell(`A${LAYOUT.noteRow}`).value =
    `Consignment cost = ${sharePercentText}% of SRP. Item IDs are Spin Hobby's unique 5-digit identifiers. Prices in CAD, before tax.`;
  sheet.getCell(`A${LAYOUT.noteRow}`).font = { italic: true };

  const header = sheet.getRow(LAYOUT.headerRow);
  header.values = [...HEADERS];
  header.font = { bold: true };
  header.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  header.height = 30;
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE7E6E6' } };
    cell.border = { bottom: { style: 'thin' } };
  });

  // A photo shared by several rows (the variations of one item) is fetched and stored in the file once.
  const photoIds = new Map<string, number | null>();
  const photoDeadline = Date.now() + (options.photoBudgetMs ?? PHOTO_BUDGET_MS);
  const photoFor = async (url: string): Promise<number | null> => {
    if (photoIds.has(url)) return photoIds.get(url)!;
    if (Date.now() >= photoDeadline) return null;
    const photo = await thumbnail(url).catch(() => null);
    const imageId = photo
      ? workbook.addImage({
          buffer: photo as unknown as ExcelJS.Buffer,
          extension: isPng(photo) ? 'png' : 'jpeg',
        })
      : null;
    photoIds.set(url, imageId);
    return imageId;
  };

  let rowNumber: number = LAYOUT.firstDataRow;
  for (const item of rows) {
    const price = round2(item.priceCents / 100);
    const row = sheet.getRow(rowNumber);
    row.values = [
      null,
      item.sku ?? '',
      item.upc ?? '',
      item.name,
      item.series ?? '',
      item.category ?? '',
      item.stock ?? null,
      price,
      { formula: `ROUND(H${rowNumber}*${LAYOUT.shareCell},2)`, result: round2(price * share) },
    ];
    row.height = PHOTO_ROW_HEIGHT;
    row.alignment = { vertical: 'middle', wrapText: true };
    row.getCell(8).numFmt = CURRENCY;
    row.getCell(9).numFmt = CURRENCY;
    row.getCell(7).alignment = { vertical: 'middle', horizontal: 'center' };

    const imageId = item.imageUrl ? await photoFor(item.imageUrl) : null;
    if (imageId !== null) {
      // Held by both corners inside its own cell (0-based column and row), and set to move and size with it, so a
      // row hidden by the filter hides its photo too and a sort keeps the photo with its product.
      const row0 = rowNumber - 1;
      sheet.addImage(imageId, {
        tl: anchor(row0, PHOTO_LEFT_PX, PHOTO_TOP_PX),
        br: anchor(row0, PHOTO_LEFT_PX + PHOTO_PX, PHOTO_TOP_PX + PHOTO_PX),
        editAs: 'twoCell',
      });
    }
    rowNumber++;
  }
  const lastDataRow = rowNumber - 1;

  // Totals: units across every line (an uncounted product adds nothing).
  const totals = sheet.getRow(rowNumber);
  totals.getCell(6).value = 'Total';
  totals.getCell(7).value = rows.length
    ? {
        formula: `SUM(G${LAYOUT.firstDataRow}:G${lastDataRow})`,
        result: rows.reduce((sum, r) => sum + (r.stock ?? 0), 0),
      }
    : 0;
  totals.font = { bold: true };
  totals.getCell(7).alignment = { horizontal: 'center' };
  totals.getCell(6).border = { top: { style: 'thin' } };
  totals.getCell(7).border = { top: { style: 'thin' } };

  sheet.autoFilter = {
    from: { row: LAYOUT.headerRow, column: 1 },
    to: { row: Math.max(lastDataRow, LAYOUT.headerRow), column: HEADERS.length },
  };

  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/**
 * A point in column A of a row, in pixels from the cell's top left. Given as EMU offsets, which ExcelJS writes as they
 * are (its fractional `col` / `row` would be scaled by its own idea of the cell's size, not the real one).
 */
const anchor = (row: number, xPx: number, yPx: number) =>
  ({
    nativeCol: 0,
    nativeColOff: xPx * EMU_PER_PX,
    nativeRow: row,
    nativeRowOff: yPx * EMU_PER_PX,
  }) as ExcelJS.Anchor;

const isPng = (bytes: Buffer) =>
  bytes.length > 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e;
