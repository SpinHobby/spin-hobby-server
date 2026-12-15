import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import {
  buildCatalogueXlsx,
  catalogueFileName,
  HEADERS,
  LAYOUT,
  type CatalogueOptions,
  type CatalogueRow,
} from './catalogue-xlsx.js';

const rows: CatalogueRow[] = [
  {
    sku: '10000',
    upc: '4901234567894',
    name: 'Rem 1/7 Scale Figure',
    series: 'Re:Zero',
    category: 'Scale Figures',
    stock: 3,
    priceCents: 22900,
    imageUrl: 'https://img/rem.jpg',
  },
  {
    sku: 'SH-7K3M9Q',
    upc: null,
    name: 'Miku Prize Figure – Blue',
    series: null,
    category: null,
    stock: null, // not counted: blank, adds nothing to the total
    priceCents: 3999,
    imageUrl: 'https://img/broken.jpg',
  },
  {
    sku: null,
    upc: '012345678905',
    name: 'Can Badge',
    series: 'Vocaloid',
    category: 'Badges',
    stock: 7,
    priceCents: 1050,
    imageUrl: null,
  },
];

const jpeg = await sharp({
  create: { width: 100, height: 100, channels: 3, background: '#ff0000' },
})
  .jpeg()
  .toBuffer();

async function build(columns?: CatalogueOptions['columns']) {
  const thumbnail = vi.fn(async (url: string) => {
    if (url.includes('broken')) throw new Error('timed out');
    return jpeg;
  });
  const bytes = await buildCatalogueXlsx(
    rows,
    { partner: 'Oomomo Calgary', sharePercent: 65, date: '2026-12-15', columns },
    thumbnail,
  );
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes as unknown as ExcelJS.Buffer);
  return { bytes, thumbnail, sheet: workbook.worksheets[0] };
}

describe('buildCatalogueXlsx', () => {
  it('writes the title, date, share and note above the nine column headers', async () => {
    const { bytes, sheet } = await build();
    expect(bytes.subarray(0, 2).toString()).toBe('PK'); // a real .xlsx (zip) file
    expect(sheet.getCell('A1').value).toBe('Spin Hobby – Product Catalogue for Oomomo Calgary');
    expect(sheet.getCell('B2').value).toBe('2026-12-15');
    expect(sheet.getCell('A3').value).toBe('Vendor share');
    expect(sheet.getCell('B3').value).toBe(0.65);
    expect(sheet.getCell('B3').numFmt).toBe('0%'); // shows "65%", not "65.%"
    expect(sheet.getCell('A4').value).toBe(
      "Consignment cost = 65% of SRP. Item IDs are Spin Hobby's unique 5-digit identifiers. Prices in CAD, before tax.",
    );
    const header = sheet.getRow(LAYOUT.headerRow);
    expect(HEADERS.map((_, i) => header.getCell(i + 1).value)).toEqual([
      'Product Photo',
      'Item ID',
      'UPC / JAN',
      'Product Name',
      'Series',
      'Category',
      'Quantity Available',
      'SRP (CAD)',
      'Consignment Cost (CAD)',
    ]);
    expect(header.getCell(1).font?.bold).toBe(true);
  });

  it('lists the rows in order, with codes as text, blank unknowns and live cost formulas', async () => {
    const { sheet } = await build();
    const [first, second, third] = [7, 8, 9].map((n) => sheet.getRow(n));
    expect(first.getCell(2).value).toBe('10000');
    expect(first.getCell(3).value).toBe('4901234567894');
    expect(first.getCell(4).value).toBe('Rem 1/7 Scale Figure');
    expect(first.getCell(7).value).toBe(3);
    expect(first.getCell(8).value).toBe(229);
    expect(first.getCell(9).value).toEqual({ formula: 'ROUND(H7*$B$3,2)', result: 148.85 });
    expect(second.getCell(2).value).toBe('SH-7K3M9Q');
    expect(second.getCell(3).value).toBe('');
    expect(second.getCell(7).value).toBeNull();
    expect(second.getCell(9).value).toEqual({ formula: 'ROUND(H8*$B$3,2)', result: 25.99 });
    expect(third.getCell(3).value).toBe('012345678905');
    expect(third.getCell(9).value).toEqual({ formula: 'ROUND(H9*$B$3,2)', result: 6.83 });
    for (const row of [first, second, third]) {
      expect(row.getCell(8).numFmt).toBe('"$"#,##0.00');
      expect(row.getCell(9).numFmt).toBe('"$"#,##0.00');
      expect(row.height).toBeGreaterThanOrEqual(75); // room for the 100 px photo
    }
  });

  it('keeps only the chosen columns, in the usual order, with the formulas following them', async () => {
    const { sheet, thumbnail } = await build(['srp', 'name', 'quantity', 'upc']);
    const header = sheet.getRow(LAYOUT.headerRow);
    expect([1, 2, 3, 4, 5].map((i) => header.getCell(i).value)).toEqual([
      'UPC / JAN',
      'Product Name',
      'Quantity Available',
      'SRP (CAD)',
      null,
    ]);
    expect(sheet.getRow(7).getCell(4).value).toBe(229);
    expect(sheet.getRow(7).getCell(4).numFmt).toBe('"$"#,##0.00');
    // no cost column: no share shown, and the note says only what applies
    expect(sheet.getCell('A3').value).toBeNull();
    expect(sheet.getCell('A4').value).toBe('Prices in CAD, before tax.');
    // the total follows the quantity column (C), labelled just left of it
    expect(sheet.getRow(10).getCell(2).value).toBe('Total');
    expect(sheet.getRow(10).getCell(3).value).toEqual({ formula: 'SUM(C7:C9)', result: 10 });
    expect(sheet.autoFilter).toBe('A6:D9');
    // no photo column: no photos fetched, rows not photo-tall
    expect(thumbnail).not.toHaveBeenCalled();
    expect(sheet.getImages()).toHaveLength(0);
  });

  it('works the cost out from the price itself when the SRP column is left out', async () => {
    const { sheet } = await build(['name', 'cost']);
    expect(sheet.getRow(7).getCell(2).value).toEqual({
      formula: 'ROUND(229*$B$3,2)',
      result: 148.85,
    });
    expect(sheet.getCell('B3').value).toBe(0.65);
    expect(sheet.getCell('A4').value).toBe(
      'Consignment cost = 65% of SRP. Prices in CAD, before tax.',
    );
    // no quantity column: no totals row
    expect(sheet.getRow(10).getCell(1).value).toBeNull();
    expect(sheet.getRow(10).getCell(2).value).toBeNull();
  });

  it('anchors photos in the photo column wherever it is', async () => {
    const { sheet } = await build(['photo', 'name']);
    const images = sheet.getImages();
    expect(images.length).toBeGreaterThan(0);
    expect(images.every((img) => img.range.tl.nativeCol === 0)).toBe(true);
  });

  it('refuses a catalogue with no columns', async () => {
    await expect(build([])).rejects.toThrow('at least one column');
  });

  it('totals the quantity with a formula that keeps its result', async () => {
    const { sheet } = await build();
    const totals = sheet.getRow(10);
    expect(totals.getCell(6).value).toBe('Total');
    expect(totals.getCell(7).value).toEqual({ formula: 'SUM(G7:G9)', result: 10 });
  });

  it('freezes and filters the header row, and prints landscape one page wide with the header on each page', async () => {
    const { sheet } = await build();
    expect(sheet.views[0]).toMatchObject({ state: 'frozen', ySplit: LAYOUT.headerRow });
    expect(sheet.autoFilter).toBe('A6:I9');
    expect(sheet.pageSetup).toMatchObject({
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      printTitlesRow: '6:6',
    });
  });

  it('embeds a photo in its cell for each row that has one, fetched one at a time; a failed photo is left out', async () => {
    const { sheet, thumbnail } = await build();
    expect(thumbnail.mock.calls.map((c) => c[0])).toEqual([
      'https://img/rem.jpg',
      'https://img/broken.jpg',
    ]);
    const images = sheet.getImages();
    expect(images).toHaveLength(1);
    const { tl, br, editAs } = images[0].range as (typeof images)[0]['range'] & { editAs?: string };
    // held by both corners inside A7 (0-based column 0, row 6), moving and sizing with the cell, so the filter
    // hides it with its row and a sort keeps it with its product (a one-cell anchor reads back with no `br`)
    expect(editAs).toBe('twoCell');
    expect([tl.nativeCol, tl.nativeRow, br.nativeCol, br.nativeRow]).toEqual([0, 6, 0, 6]);
    // about 100 px each way (9,525 EMU to a pixel), inside a 117 px wide, 109 px tall cell
    expect((br.nativeColOff - tl.nativeColOff) / 9525).toBe(100);
    expect((br.nativeRowOff - tl.nativeRowOff) / 9525).toBe(100);
    expect(br.nativeColOff / 9525).toBeLessThan(117);
    expect(br.nativeRowOff / 9525).toBeLessThan(109);
  });

  it('fetches and stores a photo shared by several rows once, and stops fetching photos past the time allowed', async () => {
    const thumbnail = vi.fn(async () => jpeg);
    const shared = { ...rows[0], imageUrl: 'https://img/gacha.jpg' };
    const load = async (bytes: Buffer) => {
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(bytes as unknown as ExcelJS.Buffer);
      return workbook;
    };
    const workbook = await load(
      await buildCatalogueXlsx(
        [shared, { ...shared, name: 'Gacha B' }, { ...shared, name: 'Gacha C' }],
        { partner: 'X', sharePercent: 65, date: '2026-12-15' },
        thumbnail,
      ),
    );
    expect(thumbnail).toHaveBeenCalledTimes(1);
    const images = workbook.worksheets[0].getImages();
    expect(images.map((i) => i.range.tl.nativeRow)).toEqual([6, 7, 8]);
    expect(new Set(images.map((i) => i.imageId)).size).toBe(1); // one picture in the file

    thumbnail.mockClear();
    const late = await load(
      await buildCatalogueXlsx(
        rows,
        { partner: 'X', sharePercent: 65, date: '2026-12-15', photoBudgetMs: 0 },
        thumbnail,
      ),
    );
    expect(thumbnail).not.toHaveBeenCalled();
    expect(late.worksheets[0].getImages()).toHaveLength(0);
    expect(late.worksheets[0].getRow(7).getCell(4).value).toBe('Rem 1/7 Scale Figure'); // the rows are all there
  });

  it('makes a valid empty catalogue', async () => {
    const bytes = await buildCatalogueXlsx(
      [],
      { partner: 'X', sharePercent: 62.5, date: '2026-12-15' },
      async () => null,
    );
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes as unknown as ExcelJS.Buffer);
    const sheet = workbook.worksheets[0];
    expect(sheet.getCell('A4').value).toContain('= 62.5% of SRP');
    expect(sheet.getCell('B3').numFmt).toBe('0.0%');
    expect(sheet.getRow(7).getCell(7).value).toBe(0);
  });

  it('shows the share with the decimals it has', async () => {
    for (const [sharePercent, format] of [
      [65, '0%'],
      [62.5, '0.0%'],
      [62.55, '0.00%'],
    ] as const) {
      const bytes = await buildCatalogueXlsx(
        [],
        { partner: 'X', sharePercent, date: '2026-12-15' },
        async () => null,
      );
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(bytes as unknown as ExcelJS.Buffer);
      expect(workbook.worksheets[0].getCell('B3').numFmt).toBe(format);
    }
  });
});

describe('catalogueFileName', () => {
  it('names the file after the partner and day, without characters a file name cannot hold', () => {
    expect(catalogueFileName('Oomomo Calgary', '2026-12-15')).toBe(
      'Spin Hobby - Oomomo Calgary Product Catalogue - 2026-12-15.xlsx',
    );
    expect(catalogueFileName('A/B: "C"*?', '2026-12-15')).toBe(
      'Spin Hobby - A B C Product Catalogue - 2026-12-15.xlsx',
    );
    expect(catalogueFileName(' .. ', '2026-12-15')).toBe(
      'Spin Hobby - Partner Product Catalogue - 2026-12-15.xlsx',
    );
  });
});
