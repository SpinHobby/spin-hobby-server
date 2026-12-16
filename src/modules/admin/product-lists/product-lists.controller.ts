import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Access, CurrentUser } from '../../auth/access.js';
import type { AppUser } from '../../auth/auth.service.js';
import {
  ApplySkusDto,
  ExportDto,
  ProductListItemsQuery,
  SaveListDto,
  SetUpcDto,
  VariationIdsDto,
} from './dto/product-lists.dto.js';
import { ProductCodesService } from './product-codes.service.js';
import { ProductListsService } from './product-lists.service.js';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * Product lists: catalogues for consignment partners. Pick products, give them the shop's 5-digit item ids and their
 * barcodes, export a spreadsheet with photos and the partner's cost, and save the selection to send again later.
 */
@ApiTags('Admin: product lists')
@Controller('admin/product-lists')
@Access('staff')
export class ProductListsController {
  constructor(
    private readonly lists: ProductListsService,
    private readonly codes: ProductCodesService,
  ) {}

  /** One row per sellable variation (up to 3,000), sorted by name, with search, category and in-stock filters. */
  @Get('items')
  async items(@Query() query: ProductListItemsQuery) {
    return { success: true, ...(await this.lists.items(query)) };
  }

  /** The SKUs the selected variations without one would get (lowest free 5-digit numbers). Nothing is saved. */
  @Post('skus/preview')
  @HttpCode(200)
  async previewSkus(@Body() dto: VariationIdsDto) {
    return { success: true, ...(await this.codes.previewSkus(dto.variationIds)) };
  }

  /** Saves the previewed SKUs, in Square first. 409 when any was taken since the preview (nothing is saved). */
  @Post('skus/apply')
  @HttpCode(200)
  async applySkus(@CurrentUser() admin: AppUser, @Body() dto: ApplySkusDto) {
    return { success: true, ...(await this.codes.applySkus(admin.id, dto.assignments)) };
  }

  /** Sets or clears a variation's barcode (UPC / JAN), in Square first. Saved with warnings when it looks wrong. */
  @Put('upc')
  @HttpCode(200)
  async setUpc(@CurrentUser() admin: AppUser, @Body() dto: SetUpcDto) {
    return { success: true, ...(await this.codes.setUpc(admin.id, dto.variationId, dto.upc)) };
  }

  /**
   * The partner catalogue as an Excel file (.xlsx) with photos, rows in the order given. When some of the products can
   * no longer be listed (retired, deleted, not for sale), they are left out and X-Skipped-Count says how many.
   */
  @Post('export')
  @HttpCode(200)
  async export(@Body() dto: ExportDto, @Res({ passthrough: true }) res: Response) {
    const file = await this.lists.export(dto);
    res.setHeader('Cache-Control', 'private, no-store');
    if (file.skipped) res.setHeader('X-Skipped-Count', String(file.skipped));
    const ascii = file.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    return new StreamableFile(file.bytes, {
      type: XLSX_TYPE,
      disposition: `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
    });
  }

  /** The saved lists, most recently changed first. */
  @Get('saved')
  async savedLists() {
    return { success: true, lists: await this.lists.savedLists() };
  }

  @Post('saved')
  @HttpCode(200)
  async createList(@CurrentUser() admin: AppUser, @Body() dto: SaveListDto) {
    return { success: true, list: await this.lists.saveList(admin.id, null, dto) };
  }

  /** A saved list with today's prices, stock and codes, and the variations that can no longer be listed. */
  @Get('saved/:id')
  async savedList(@Param('id', new ParseUUIDPipe()) id: string) {
    return { success: true, ...(await this.lists.savedList(id)) };
  }

  /** Renames a saved list, or changes its partner, share or products. */
  @Put('saved/:id')
  @HttpCode(200)
  async updateList(
    @CurrentUser() admin: AppUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: SaveListDto,
  ) {
    return { success: true, list: await this.lists.saveList(admin.id, id, dto) };
  }

  @Delete('saved/:id')
  async deleteList(@CurrentUser() admin: AppUser, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.lists.deleteList(admin.id, id);
    return { success: true };
  }
}
