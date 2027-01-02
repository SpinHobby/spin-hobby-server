import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  StreamableFile,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { cleanBarcode } from '../../../common/barcode.js';
import { AppError } from '../../../common/errors.js';
import { photoLocation } from '../../catalog/photo-location.js';
import { Access, CurrentUser } from '../../auth/access.js';
import type { AppUser } from '../../auth/auth.service.js';
import { AdminProductsService } from './admin-products.service.js';
import { ProductTransferService } from './product-transfer.service.js';
import { QuickAddService } from './quick-add.service.js';
import { SquarePhotosService } from './square-photos.service.js';
import { PhotoBackgroundsService } from './photo-backgrounds.service.js';
import { ChannelPhotosService } from './channel-photos.service.js';
import { PhotoAltsService } from './photo-alts.service.js';
import { PhotoFramesService } from './photo-frames.service.js';
import { PhotoFocusService } from './photo-focus.service.js';
import { WebsitePhotosService } from './website-photos.service.js';
import { WebsitePhotoDto } from './dto/website-photo.dto.js';
import { PhotoAltDto } from './dto/photo-alt.dto.js';
import { PhotoFrameDto } from './dto/photo-frame.dto.js';
import { ChannelPhotosDto } from './dto/channel-photos.dto.js';
import { CatalogSearchService } from './catalog-search.service.js';
import { LabelsService } from './labels.service.js';
import { SQUARE_PHOTO_BYTES } from '../../cashier/image-processing.js';
import { AddPhotoDto, PhotoOrderDto } from './dto/photos.dto.js';
import { QuickAddDto } from './dto/quick-add.dto.js';
import { AddStockDto } from './dto/add-stock.dto.js';
import { AdminProductsQuery } from './dto/admin-products.query.dto.js';
import { BulkCategoryDto } from './dto/bulk-category.dto.js';
import { FrontPageOrderDto } from './dto/front-page-order.dto.js';
import { LabelsDto } from './dto/labels.dto.js';
import { CatalogSearchQuery } from './dto/catalog-search.query.dto.js';
import { SetVisibleDto } from './dto/set-visible.dto.js';
import { UpdateProductDto } from './dto/update-product.dto.js';

/** The admin Products screen: browse everything, edit storefront details, move products between categories. */
@ApiTags('Admin: products')
@Controller('admin')
@Access('staff')
export class AdminProductsController {
  constructor(
    private readonly products: AdminProductsService,
    private readonly transfer: ProductTransferService,
    private readonly quickAdd: QuickAddService,
    private readonly photos: SquarePhotosService,
    private readonly search: CatalogSearchService,
    private readonly labels: LabelsService,
    private readonly backgrounds: PhotoBackgroundsService,
    private readonly channels: ChannelPhotosService,
    private readonly frames: PhotoFramesService,
    private readonly focus: PhotoFocusService,
    private readonly website: WebsitePhotosService,
    private readonly alts: PhotoAltsService,
  ) {}

  /**
   * Every item in the catalog (including retired, hidden and unsellable ones) with search, filters, sorting and
   * paging, plus totals for the filter chips. `GET products` below only lists what shoppers can see.
   */
  @Get('catalog')
  async catalog(@Query() query: CatalogSearchQuery) {
    return { success: true, ...(await this.products.searchCatalog(query)) };
  }

  /** The ids of every product matching the same filters as `GET catalog` (up to 500): "select all" across pages. */
  @Get('catalog/ids')
  async catalogIds(@Query() query: CatalogSearchQuery) {
    return { success: true, ...(await this.search.ids(query)) };
  }

  /**
   * What to print on each product's sticker: name, series and the code the cashier types or scans in Square's POS
   * (the SKU). A product without a SKU is given one, saved in Square first.
   */
  @Post('products/labels')
  @HttpCode(200)
  async makeLabels(@CurrentUser() admin: AppUser, @Body() dto: LabelsDto) {
    return { success: true, ...(await this.labels.prepare(admin.id, dto.ids)) };
  }

  /** Storefront products plus the admin-only fields the edit drawer needs. */
  @Get('products')
  list(@Query() query: AdminProductsQuery) {
    return this.products.storefrontView(query);
  }

  /** Changes any subset of a product's storefront details. */
  @Patch('products/:id')
  async update(
    @CurrentUser() admin: AppUser,
    @Param('id') squareItemId: string,
    @Body() dto: UpdateProductDto,
  ) {
    return {
      success: true,
      product: await this.products.updateDetails(admin.id, squareItemId, dto),
    };
  }

  /**
   * Sets the order of the featured products on the storefront homepage. The products listed become featured, in
   * this order, ahead of any other featured product.
   */
  @Put('products/front-page-order')
  @HttpCode(200)
  async frontPageOrder(@CurrentUser() admin: AppUser, @Body() dto: FrontPageOrderDto) {
    await this.products.setFrontPageOrder(admin.id, dto.ids);
    return { success: true };
  }

  /**
   * Adds a new product straight into Square (with photos, barcode and stock), then into our database. The
   * hand-entered route (`POST /admin/products`) stays for products kept only in our database.
   */
  @Post('products/quick-add')
  @HttpCode(200)
  async quickAddProduct(@CurrentUser() admin: AppUser, @Body() dto: QuickAddDto) {
    return { success: true, product: await this.quickAdd.add(admin.id, dto) };
  }

  /** The product that already has this barcode, or `null`: checked before adding, so a restock is not a duplicate. */
  @Get('products/by-barcode/:code')
  async byBarcode(@Param('code') code: string) {
    const clean = cleanBarcode(code);
    if (!clean) throw new AppError('That barcode is not valid (check the digits).');
    return { success: true, product: await this.quickAdd.findByBarcode(clean) };
  }

  /** Adds units to a Square product's stock. */
  @Post('products/:id/add-stock')
  @HttpCode(200)
  async addStock(
    @CurrentUser() admin: AppUser,
    @Param('id') squareItemId: string,
    @Body() dto: AddStockDto,
  ) {
    return {
      success: true,
      stockCount: await this.quickAdd.addStock(
        admin.id,
        squareItemId,
        dto.quantity,
        dto.requestKey,
      ),
    };
  }

  /**
   * Hands a Square-hosted photo to the photo editor. Browsers will not let a page edit a picture from another
   * website, so the editor loads it through here. Only Square's own picture host is fetched.
   */
  @Get('photo-proxy')
  async photoProxy(@Query('url') url: string) {
    if (photoLocation(url) !== 'square')
      throw new AppError('Only Square photos can be opened here.');
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (!res?.ok) throw new AppError('That photo could not be loaded.', 502);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (!bytes.length || bytes.length > SQUARE_PHOTO_BYTES)
      throw new AppError('That photo has an unexpected size.', 502);
    return new StreamableFile(bytes, { type: res.headers.get('content-type') ?? 'image/jpeg' });
  }

  /** A Square product's photos: the ones shown (in order) and the ones hidden. */
  @Get('products/:id/photos')
  async photoList(@Param('id') squareItemId: string) {
    const lists = await this.photos.list(squareItemId);
    // the photos made from a Gleamshelf cut-out, whose background can be changed; cut-outs of photos Square no longer has are forgotten
    await this.backgrounds
      .forgetMissing(
        squareItemId,
        [...lists.shown, ...lists.hidden].map((p) => p.id),
      )
      .catch(() => undefined);
    return {
      success: true,
      ...lists,
      cutouts: await this.backgrounds.cutouts(squareItemId),
      // the photos picked for eBay (not connected yet: kept for when it is)
      ebay: await this.channels.list(squareItemId, 'ebay'),
      // the shown photos kept in Square but left off the website (Square ids)
      offWebsite: await this.website.hidden(squareItemId),
    };
  }

  /** Puts one of the product's Square photos on the website or takes it off; it stays in Square either way. */
  @Put('products/:id/website-photo')
  @HttpCode(200)
  async websitePhoto(
    @CurrentUser() admin: AppUser,
    @Param('id') squareItemId: string,
    @Body() dto: WebsitePhotoDto,
  ) {
    return {
      success: true,
      offWebsite: await this.website.set(admin.id, squareItemId, dto.id, dto.onWebsite),
    };
  }

  /** What each of the product's photos shows, in words (the ones that have an alt text), by address. */
  @Get('products/:id/photo-alts')
  async photoAlts(@Param('id') squareItemId: string) {
    return { success: true, alts: await this.alts.list(squareItemId) };
  }

  /** Saves one photo's alt text (blank: none). The website shows it at once; Square is not told. */
  @Put('products/:id/photo-alt')
  @HttpCode(200)
  async photoAlt(
    @CurrentUser() admin: AppUser,
    @Param('id') squareItemId: string,
    @Body() dto: PhotoAltDto,
  ) {
    return {
      success: true,
      alts: await this.alts.set(admin.id, squareItemId, dto.url, dto.altText),
    };
  }

  /** Where each of the product's photos sits in its square on the shop (moved or zoomed ones only), by address. */
  @Get('products/:id/photo-frames')
  async photoFrames(@Param('id') squareItemId: string) {
    return { success: true, frames: await this.frames.list(squareItemId) };
  }

  /** Moves or zooms one photo inside its square on the shop (photos fill the square; this picks the part that shows). */
  @Put('products/:id/photo-frame')
  @HttpCode(200)
  async photoFrame(
    @CurrentUser() admin: AppUser,
    @Param('id') squareItemId: string,
    @Body() dto: PhotoFrameDto,
  ) {
    const { url, x, y, zoom } = dto;
    return {
      success: true,
      frames: await this.frames.set(admin.id, squareItemId, url, { x, y, zoom }),
    };
  }

  /** Where the face is in each of the product's photos (the ones that have a point), by address. */
  @Get('products/:id/photo-focus')
  async photoFocus(@Param('id') squareItemId: string) {
    return { success: true, focus: await this.focus.list(squareItemId) };
  }

  /** Sets where the face is in one photo: a large, cropped picture of it (a banner ad's) is framed on that point. */
  @Put('products/:id/photo-focus')
  @HttpCode(200)
  async setPhotoFocus(
    @CurrentUser() admin: AppUser,
    @Param('id') squareItemId: string,
    @Body() dto: PhotoFrameDto,
  ) {
    const { url, x, y, zoom } = dto;
    return {
      success: true,
      focus: await this.focus.set(admin.id, squareItemId, url, { x, y, zoom }),
    };
  }

  /** Forgets one photo's focus point (`?url=`): the shop goes back to its own guess. */
  @Delete('products/:id/photo-focus')
  async clearPhotoFocus(
    @CurrentUser() admin: AppUser,
    @Param('id') squareItemId: string,
    @Query('url') url: string,
  ) {
    if (typeof url !== 'string' || !url) throw new AppError("Send the photo's address.");
    return { success: true, focus: await this.focus.clear(admin.id, squareItemId, url) };
  }

  /** Which of the product's photos go on eBay, in order (eBay is not connected yet: they are kept for when it is). */
  @Put('products/:id/channel-photos/ebay')
  @HttpCode(200)
  async ebayPhotos(
    @CurrentUser() admin: AppUser,
    @Param('id') squareItemId: string,
    @Body() dto: ChannelPhotosDto,
  ) {
    return {
      success: true,
      ebay: await this.channels.set(admin.id, squareItemId, dto.urls, 'ebay'),
    };
  }

  /** Shows these photos in this order. Photos left out are hidden (kept in Square), and hidden ones listed come back. */
  @Put('products/:id/photos')
  @HttpCode(200)
  async photoOrder(
    @CurrentUser() admin: AppUser,
    @Param('id') squareItemId: string,
    @Body() dto: PhotoOrderDto,
  ) {
    return { success: true, ...(await this.photos.setOrder(admin.id, squareItemId, dto.ids)) };
  }

  /** Adds a new photo (never replaces one). With `replaces`, it takes that photo's place and the original is hidden. */
  @Post('products/:id/photos')
  @HttpCode(200)
  async photoAdd(
    @CurrentUser() admin: AppUser,
    @Param('id') squareItemId: string,
    @Body() dto: AddPhotoDto,
  ) {
    return {
      success: true,
      ...(await this.photos.add(
        admin.id,
        squareItemId,
        Buffer.from(dto.data, 'base64'),
        dto.replaces,
        dto.maxSide,
      )),
    };
  }

  /** Deletes one photo from Square for good. Only used when the admin chooses to delete it. */
  @Delete('products/:id/photos/:imageId')
  async photoDelete(
    @CurrentUser() admin: AppUser,
    @Param('id') squareItemId: string,
    @Param('imageId') imageId: string,
  ) {
    return { success: true, ...(await this.photos.remove(admin.id, squareItemId, imageId)) };
  }

  /** Moves many products into one shop category (or clears it with `categoryId: null`). */
  @Post('products/bulk-category')
  @HttpCode(200)
  async bulkCategory(@CurrentUser() admin: AppUser, @Body() dto: BulkCategoryDto) {
    return {
      success: true,
      updated: await this.products.bulkCategory(admin.id, dto.ids, dto.categoryId),
    };
  }

  /** Emails everyone waiting for a restock of this product. */
  @Post('products/:id/notify-restock')
  @HttpCode(200)
  async notifyRestock(@CurrentUser() admin: AppUser, @Param('id') squareItemId: string) {
    return { success: true, sent: await this.products.notifyRestock(admin.id, squareItemId) };
  }

  /**
   * Shows or hides a product on the website. For a Square product the "hidden from the website" category is
   * added to (or removed from) the item in Square as well, so Square and our database stay in step.
   */
  @Put('products/:id/visibility')
  async visibility(
    @CurrentUser() admin: AppUser,
    @Param('id') squareItemId: string,
    @Body() dto: SetVisibleDto,
  ) {
    return {
      success: true,
      ...(await this.transfer.setVisible(admin.id, squareItemId, dto.visible)),
    };
  }

  /**
   * "Zero & hide": sets the product's stock to 0 and hides it from the website; a Square product is also archived
   * in Square (off the POS and Square Online, not deleted).
   */
  @Post('products/:id/zero-and-hide')
  @HttpCode(200)
  async zeroAndHide(@CurrentUser() admin: AppUser, @Param('id') squareItemId: string) {
    return { success: true, ...(await this.transfer.zeroAndHide(admin.id, squareItemId)) };
  }

  /** The undo of zero-and-hide: unarchives the product in Square and shows it on the website; stock is left as it is. */
  @Post('products/:id/unarchive-and-show')
  @HttpCode(200)
  async unarchiveAndShow(@CurrentUser() admin: AppUser, @Param('id') squareItemId: string) {
    return { success: true, ...(await this.transfer.unarchiveAndShow(admin.id, squareItemId)) };
  }

  /**
   * Moves a product kept in our own database into Square: it is created there (with its photos and stock),
   * its extras are carried over, and its photos are deleted from our storage. Owner only.
   */
  @Post('products/:id/transfer-to-square')
  @HttpCode(200)
  @Access('owner')
  async transferToSquare(@CurrentUser() admin: AppUser, @Param('id') squareItemId: string) {
    return {
      success: true,
      ...(await this.transfer.transferToSquare(admin.id, squareItemId)),
    };
  }
}
