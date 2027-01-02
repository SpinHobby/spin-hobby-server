import { Controller, Get, Param, Query } from '@nestjs/common';
import { notFound } from '../../common/errors.js';
import { RateLimit } from '../../common/guards/rate-limit.guard.js';
import { CatalogService, RANKING_MAX } from './catalog.service.js';
import { RecommendationsService } from './recommendations.service.js';
import { ProductQuery } from './dto/product-query.dto.js';
import { conditionFields } from './product-condition.js';
import { japaneseName } from './japanese-name.js';
import { publicProduct, type PublicProduct } from './product.mapper.js';
import { squareApplicationId, squareLocationId } from '../../config/square.config.js';

@Controller()
export class CatalogController {
  constructor(
    private readonly catalog: CatalogService,
    private readonly recommendations: RecommendationsService,
  ) {}

  /** A page of products with the units kept for someone taken out (CatalogService.asShown). */
  private async shownPage<P extends { items: PublicProduct[] }>(page: P) {
    return { ...page, items: await this.catalog.asShown(page.items) };
  }

  @Get('products')
  async products(@Query() query: ProductQuery) {
    const page = await this.catalog.productPage(query);
    // a shopper's search that found nothing goes on Admin > Dashboard (never holds up the answer)
    if (query.q?.trim() && !query.cursor && page.total === 0)
      void this.catalog.recordMiss(query.q).catch(() => undefined);
    return this.shownPage(page);
  }

  /** The search box's suggestions while typing (a few products, series and categories). Called as people type, so limited per visitor. */
  @Get('products/suggest')
  @RateLimit({ limit: 120, windowMs: 60_000 })
  async suggest(@Query('q') q?: string) {
    const found = await this.catalog.suggest(q);
    return { ...found, products: await this.catalog.asShown(found.products) };
  }

  /** The conventions staff confirmed, past and coming, in date order, for the website's Events page. */
  @Get('events')
  async events() {
    return { success: true, events: await this.catalog.publicEvents() };
  }

  @Get('products/facets')
  facets() {
    return this.catalog.facets();
  }

  /** All visible products with their descriptions and JAN codes, for the website's sitemap, product pages and Google Shopping feed. */
  @Get('products/feed')
  async feed() {
    const rows = await this.catalog.feed();
    return {
      success: true,
      items: rows.map((row) => ({
        ...publicProduct(row),
        description: row.description ?? null,
        janCode: row.jan_code ?? null,
        manufacturer: row.manufacturer ?? null,
        productLine: row.product_line ?? null,
        productType: row.product_type ?? null,
        version: row.product_version ?? null,
        ...conditionFields(row),
        categoryPath: row.category_path ?? null,
        seriesJapanese: japaneseName(row.series, row.series_aliases),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
    };
  }

  /** "Frequently bought together": items in the same paid orders as this one (at most 3; none until orders share items). */
  @Get('products/:id/bought-together')
  async boughtTogether(@Param('id') id: string) {
    const rows = await this.recommendations.boughtTogether(id.slice(0, 120));
    return { success: true, items: await this.catalog.asShown(rows.map(publicProduct)) };
  }

  /** Cheap add-ons for a cart: `?ids=<item id>,<item id>` (at most 50). Bought with these first, then the best sellers. */
  @Get('products/add-ons')
  async addOns(@Query('ids') ids = '') {
    const itemIds = ids
      .split(',')
      .map((id) => id.trim().slice(0, 120))
      .filter(Boolean)
      .slice(0, 50);
    const rows = await this.recommendations.addOns(itemIds);
    return { success: true, items: await this.catalog.asShown(rows.map(publicProduct)) };
  }

  @Get('products/preorders')
  preorders(@Query() query: ProductQuery) {
    return this.catalog.productPage({ ...query, status: 'pre', sort: 'release' });
  }

  @Get('products/ranking')
  async ranking(@Query() query: ProductQuery) {
    // the whole ranking is short (one place per series), so it is paged here; search filters do not apply to it
    const limit = Math.min(Math.max(Number(query.limit ?? 24) || 24, 1), RANKING_MAX);
    const offset = Math.max(Number(query.cursor ?? 0) || 0, 0);
    const all = await this.catalog.ranking(RANKING_MAX);
    const items = await this.catalog.asShown(all.slice(offset, offset + limit));
    const next = offset + items.length;
    return {
      success: true as const,
      items,
      total: all.length,
      ...(next < all.length ? { cursor: String(next) } : {}),
    };
  }

  @Get('products/new-in-stock')
  async newInStock(@Query() query: ProductQuery) {
    return this.shownPage(
      await this.catalog.productPage({ ...query, status: 'in,low', sort: 'new' }),
    );
  }

  @Get('categories')
  async categories() {
    return { success: true, categories: await this.catalog.categories() };
  }

  @Get('homepage')
  async homepage() {
    const home = await this.catalog.homepage();
    const [featuredItems, ranking, newInStock] = await Promise.all([
      this.catalog.asShown(home.featuredItems),
      this.catalog.asShown(home.ranking),
      this.catalog.asShown(home.newInStock),
    ]);
    return { ...home, featuredItems, ranking, newInStock };
  }

  // ---- Compatibility routes kept from the earlier Square-backed API ----

  @Get('square/config')
  squareConfig() {
    return {
      success: true,
      applicationId: squareApplicationId() ?? null,
      locationId: squareLocationId() ?? null,
    };
  }

  @Get('square/display-categories')
  async displayCategories() {
    const facets = await this.catalog.facets();
    return {
      success: true,
      categories: facets.categories.map((c) => ({ name: c.name, categoryIds: [c.name] })),
    };
  }

  @Get('square/inventory')
  async inventory(@Query('ids') ids = '') {
    return {
      success: true,
      quantities: await this.catalog.inventory(ids.split(',').filter(Boolean)),
    };
  }

  @Get('square/catalog')
  async squareCatalog(@Query() query: ProductQuery) {
    return this.shownPage(await this.catalog.productPage(query));
  }

  @Get('square/catalog/:id')
  async squareItem(@Param('id') id: string) {
    const row = await this.catalog.product(id);
    if (!row) throw notFound('Catalog item');
    const [shown] = await this.catalog.asShown([publicProduct(row)]);
    // The product page also gets the description, JAN code and maker (left out of list responses to keep them small).
    return {
      success: true,
      item: {
        ...shown,
        description: row.description ?? null,
        janCode: row.jan_code ?? null,
        manufacturer: row.manufacturer ?? null,
        productLine: row.product_line ?? null,
        productType: row.product_type ?? null,
        version: row.product_version ?? null,
        ...conditionFields(row),
      },
    };
  }
}
