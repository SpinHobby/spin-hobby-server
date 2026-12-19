import { createHash } from 'node:crypto';
import {
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { AppError, errorText, notFound } from '../../common/errors.js';
import { saleEventsEnabled } from '../../config/sales.config.js';
import { Db, type Queryable } from '../../database/db.service.js';
import { CATEGORY_PATHS } from '../admin/products/catalog-search.service.js';
import { GROUPS } from '../catalog/catalog.service.js';
import { setLiveSales, type LiveSales, type SaleRow } from './live-sales.js';
import {
  applies,
  isLive,
  saleOffer,
  shownPercent,
  type SaleFacts,
  type SaleOffer,
  type SaleRule,
  type SaleScope,
  validPercent,
} from './sale-price.js';

/** A row of public.sale_events. */
export interface SaleEventRow {
  id: string;
  name: string;
  percent_off: number;
  scope: SaleScope;
  section: string | null;
  category_id: string | null;
  series: string | null;
  product_ids: string[];
  exclude_preorders: boolean;
  exclude_own_sale: boolean;
  starts_at: string;
  ends_at: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** A sale as it is written: what the admin sends (see dto/sale.dto.ts), already checked field by field. */
export interface SaleInput {
  name: string;
  percentOff: number;
  scope: SaleScope;
  section?: string | null;
  categoryId?: string | null;
  series?: string | null;
  productIds?: string[] | null;
  excludePreorders?: boolean;
  excludeOwnSale?: boolean;
  startsAt: string;
  endsAt: string;
}

/** What the pricing needs of every product the storefront shows, read in one go while a sale is scheduled or live. */
interface FactsRow {
  id: string;
  name: string;
  price_cents: number;
  compare_at_cents: number | null;
  status: string;
  series: string | null;
  image: string | null;
  lineage: string[];
  section_text: string;
}

/** The storefront menu sections a sale can cover: the ones that pick products by their category. */
export const SALE_SECTIONS = Object.entries(GROUPS)
  .filter(([, g]) => g.pattern)
  .map(([key]) => key);

/** One product's facts for the sale price, the same for every product the storefront shows and for every cart line. */
const FACTS_SQL = `with recursive ${CATEGORY_PATHS}
  select sp.id, sp.name, sp.price_cents, sp.compare_at_cents, sp.status, sp.series, sp.images[1] as image,
         coalesce(cp.lineage::text[], '{}'::text[]) as lineage,
         coalesce(cp.path, '') || ' ' || coalesce(sp.category, '') as section_text
    from public.storefront_products sp
    left join cat_paths cp on cp.id = sp.category_id`;
/** The sales that may still matter: not ended an hour ago (the pricing itself decides by the exact time). */
const CURRENT_SALES = `select * from public.sale_events where ends_at > now() - interval '1 hour' order by starts_at, id`;
/** How often the storefront's copy of the sales and products is read again (a sale's own times start and end it exactly). */
const REFRESH_MS = 30_000;
/** At most this many covered products are listed in an admin preview. */
const PREVIEW_LIMIT = 60;

const preorder = (status: string) => status === 'pre' || status === 'closed';

const factsOf = (r: FactsRow): SaleFacts => ({
  id: r.id,
  priceCents: Number(r.price_cents),
  compareAtCents: r.compare_at_cents == null ? null : Number(r.compare_at_cents),
  preorder: preorder(r.status),
  series: r.series,
  categoryLineage: r.lineage ?? [],
  sectionText: r.section_text ?? '',
});

/** A sale_events row as the pricing reads it. */
export function ruleOf(row: SaleEventRow): SaleRule {
  return {
    id: row.id,
    name: row.name,
    percentOff: Number(row.percent_off),
    scope: row.scope,
    sectionPattern: row.section ? (GROUPS[row.section]?.pattern ?? null) : null,
    categoryId: row.category_id,
    series: row.series,
    productIds: row.product_ids ?? [],
    excludePreorders: row.exclude_preorders,
    excludeOwnSale: row.exclude_own_sale,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
  };
}

/** A sale for the admin screen. */
function saleView(row: SaleEventRow, products: number, now = Date.now()) {
  const state: 'scheduled' | 'live' | 'ended' =
    Date.parse(row.ends_at) <= now ? 'ended' : isLive(ruleOf(row), now) ? 'live' : 'scheduled';
  return {
    id: row.id,
    name: row.name,
    percentOff: Number(row.percent_off),
    scope: row.scope,
    section: row.section,
    categoryId: row.category_id,
    series: row.series,
    productIds: row.product_ids ?? [],
    excludePreorders: row.exclude_preorders,
    excludeOwnSale: row.exclude_own_sale,
    startsAt: new Date(row.starts_at).toISOString(),
    endsAt: new Date(row.ends_at).toISOString(),
    state,
    /** How many products on the storefront it lowers while it is live (as the catalog stands now). */
    products,
  };
}
export type SaleView = ReturnType<typeof saleView>;

/**
 * Sale events: the admin's sales, and the storefront's live copy of them. While the SALE_EVENTS switch is on it registers itself
 * (live-sales.ts) so every product the catalog returns carries its sale price, and the quote prices each cart line with the same
 * rule (sale-price.ts). Nothing is ever written to Square or to a product: the sale price is worked out each time it is read.
 */
@Injectable()
export class SalesService
  implements LiveSales, OnModuleInit, OnModuleDestroy, OnApplicationShutdown
{
  private readonly logger = new Logger(SalesService.name);
  private rules: SaleRule[] = [];
  private facts = new Map<string, FactsRow>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly db: Db) {}

  async onModuleInit() {
    if (!saleEventsEnabled()) return;
    await this.refresh().catch((e) =>
      this.logger.warn(`Could not read the sales: ${errorText(e)}`),
    );
    setLiveSales(this);
    this.timer = setInterval(() => void this.refresh().catch(() => undefined), REFRESH_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    setLiveSales(null);
  }

  onApplicationShutdown() {
    this.onModuleDestroy();
  }

  /** Reads the current sales again, and while any is scheduled or live, every storefront product's facts. */
  async refresh() {
    const rows = await this.db.many<SaleEventRow>(CURRENT_SALES);
    const facts = rows.length ? await this.db.many<FactsRow>(FACTS_SQL) : [];
    this.rules = rows.map(ruleOf);
    this.facts = new Map(facts.map((f) => [f.id, f]));
  }

  // ---- the storefront's questions (live-sales.ts), answered from the copy in memory at the exact time asked

  offer(row: SaleRow, at = Date.now()): SaleOffer | null {
    if (!this.rules.length || !saleEventsEnabled()) return null;
    const known = this.facts.get(row.id);
    return saleOffer(
      {
        id: row.id,
        priceCents: Number(row.price_cents),
        compareAtCents: row.compare_at_cents == null ? null : Number(row.compare_at_cents),
        preorder: preorder(row.status),
        series: row.series,
        // a product added since the last read: its own category stands in for the path above it
        categoryLineage: known?.lineage ?? (row.category_id ? [row.category_id] : []),
        sectionText: known?.section_text ?? row.category ?? '',
      },
      this.rules,
      at,
    );
  }

  live(at = Date.now()): boolean {
    return (
      saleEventsEnabled() && this.rules.some((r) => validPercent(r.percentOff) && isLive(r, at))
    );
  }

  private liveOffers(at = Date.now()) {
    const out: { row: FactsRow; offer: SaleOffer }[] = [];
    if (!this.rules.length || !saleEventsEnabled()) return out;
    for (const row of this.facts.values()) {
      const offer = saleOffer(factsOf(row), this.rules, at);
      if (offer) out.push({ row, offer });
    }
    return out;
  }

  ids(): string[] {
    return this.liveOffers().map((o) => o.row.id);
  }

  /**
   * The home tile's number, by the same rule as a hand-set sale price (catalog.service.ts homepage): every product the Sale
   * section lists, whatever its stock, so the "Up to X% off" always matches a product the shopper finds there.
   */
  maxPercent(): number {
    return this.liveOffers().reduce((max, o) => Math.max(max, shownPercent(o.offer)), 0);
  }

  /**
   * '' while no sale lowers a price; otherwise "<which sales are live>.<what they charge>". The first part changes only when
   * a sale starts, ends or is edited, so the website rebuild can go ahead at once then (site-rebuild.service.ts).
   */
  fingerprint(at = Date.now()): string {
    const offers = this.liveOffers(at);
    if (!offers.length) return '';
    const md5 = (text: string) => createHash('md5').update(text).digest('hex');
    const live = this.rules
      .filter((r) => isLive(r, at))
      .map((r) => `${r.id}:${r.percentOff}:${String(r.endsAt)}`)
      .sort()
      .join(',');
    return `${md5(live)}.${md5(offers.map((o) => `${o.row.id}:${o.offer.priceCents}`).join(','))}`;
  }

  // ---- the cart

  /**
   * The cart's rows with each line's price under the sales live at `at` (the same rule as the catalog), read fresh inside the
   * quote's transaction. Rows no sale covers come back as they are. Does nothing while sales are off.
   */
  async priceCartRows<T extends { square_item_id: string; price_cents: number }>(
    rows: T[],
    tx?: Queryable,
    at = Date.now(),
  ): Promise<T[]> {
    if (!saleEventsEnabled() || !rows.length) return rows;
    const sales = (await this.db.many<SaleEventRow>(CURRENT_SALES, [], tx)).map(ruleOf);
    if (!sales.some((s) => isLive(s, at))) return rows;
    const facts = await this.db.many<FactsRow>(
      `${FACTS_SQL} where sp.id = any($1::text[])`,
      [[...new Set(rows.map((r) => r.square_item_id))]],
      tx,
    );
    const byId = new Map(facts.map((f) => [f.id, factsOf(f)]));
    return rows.map((row) => {
      const known = byId.get(row.square_item_id);
      if (!known) return row; // not on the storefront: the quote refuses it anyway
      // the line's own variation price is what the percent comes off
      const offer = saleOffer({ ...known, priceCents: Number(row.price_cents) }, sales, at);
      return offer ? { ...row, price_cents: offer.priceCents } : row;
    });
  }

  // ---- Admin > Sales

  private assertOn() {
    if (!saleEventsEnabled())
      throw new AppError(
        'Sales are switched off on this server (SALE_EVENTS).',
        403,
        'SALE_EVENTS_OFF',
      );
  }

  private allFacts() {
    return this.db.many<FactsRow>(FACTS_SQL);
  }

  /** Every product a sale lowers while it runs, as the catalog stands now (its own times aside). */
  private covered(rule: SaleRule, facts: FactsRow[]) {
    const at = Date.parse(String(rule.startsAt));
    return facts.filter((f) => applies(rule, factsOf(f), at));
  }

  async list() {
    const [rows, facts] = await Promise.all([
      this.db.many<SaleEventRow>(
        'select * from public.sale_events order by (ends_at <= now()), starts_at desc, id limit 200',
      ),
      this.allFacts(),
    ]);
    return {
      enabled: saleEventsEnabled(),
      sections: SALE_SECTIONS,
      sales: rows.map((r) => saleView(r, this.covered(ruleOf(r), facts).length)),
    };
  }

  /**
   * What a sale (saved or not) would do, as the catalog stands now: how many products it lowers, the first of them with their
   * sale price, and how many products already have their own lower price (the storefront's Sale section shows those too).
   */
  async preview(input: SaleInput) {
    const rule = ruleOf(this.rowOf(await this.checked(input)));
    const facts = await this.allFacts();
    const covered = this.covered(rule, facts);
    const at = Date.parse(String(rule.startsAt));
    const items = covered
      .map((f) => ({ f, offer: saleOffer(factsOf(f), [rule], at)! }))
      .sort((a, b) => a.f.name.localeCompare(b.f.name))
      .slice(0, PREVIEW_LIMIT)
      .map(({ f, offer }) => ({
        id: f.id,
        name: f.name,
        image: f.image,
        status: f.status,
        priceCents: Number(f.price_cents),
        salePriceCents: offer.priceCents,
        compareAtCents: offer.compareAtCents,
      }));
    const ids = new Set(covered.map((f) => f.id));
    return {
      total: covered.length,
      buyable: covered.filter((f) => f.status === 'in' || f.status === 'low').length,
      items,
      ownSale: facts.filter(
        (f) =>
          !ids.has(f.id) &&
          f.compare_at_cents != null &&
          Number(f.compare_at_cents) > Number(f.price_cents),
      ).length,
    };
  }

  /** A sale_events-shaped row from checked input (for previews and for writing). */
  private rowOf(input: SaleInput): SaleEventRow {
    return {
      id: 'preview',
      name: input.name,
      percent_off: input.percentOff,
      scope: input.scope,
      section: input.scope === 'section' ? (input.section ?? null) : null,
      category_id: input.scope === 'category' ? (input.categoryId ?? null) : null,
      series: input.scope === 'series' ? (input.series ?? null) : null,
      product_ids: input.scope === 'products' ? (input.productIds ?? []) : [],
      exclude_preorders: input.excludePreorders ?? true,
      exclude_own_sale: input.excludeOwnSale ?? true,
      starts_at: input.startsAt,
      ends_at: input.endsAt,
      created_by: null,
      created_at: '',
      updated_at: '',
    };
  }

  /** The rules a whole sale has to meet beyond each field's own (see the DTO). */
  private async checked(input: SaleInput, tx?: Queryable): Promise<SaleInput> {
    const name = input.name?.trim();
    if (!name) throw new AppError('Give the sale a name.');
    if (Date.parse(input.endsAt) <= Date.parse(input.startsAt))
      throw new AppError('The end must be after the start.');
    switch (input.scope) {
      case 'section':
        if (!input.section || !SALE_SECTIONS.includes(input.section))
          throw new AppError(`Pick a section: ${SALE_SECTIONS.join(', ')}.`);
        break;
      case 'category': {
        const found =
          input.categoryId &&
          (await this.db.one(
            'select 1 from public.store_categories where id = $1',
            [input.categoryId],
            tx,
          ));
        if (!found) throw new AppError('Pick a category.');
        break;
      }
      case 'series':
        if (!input.series?.trim()) throw new AppError('Pick a series.');
        break;
      case 'products':
        if (!input.productIds?.length) throw new AppError('Pick at least one product.');
        break;
    }
    return { ...input, name, series: input.series?.trim() || null };
  }

  private async one(id: string, tx?: Queryable) {
    const row = await this.db.one<SaleEventRow>(
      'select * from public.sale_events where id = $1',
      [id],
      tx,
    );
    if (!row) throw notFound('Sale');
    return row;
  }

  private async view(row: SaleEventRow) {
    return saleView(row, this.covered(ruleOf(row), await this.allFacts()).length);
  }

  async create(adminId: string, input: SaleInput) {
    this.assertOn();
    const r = this.rowOf(await this.checked(input));
    if (Date.parse(r.ends_at) <= Date.now()) throw new AppError('The end must be in the future.');
    const row = await this.db.one<SaleEventRow>(
      `insert into public.sale_events (name, percent_off, scope, section, category_id, series, product_ids, exclude_preorders, exclude_own_sale, starts_at, ends_at, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning *`,
      [
        r.name,
        r.percent_off,
        r.scope,
        r.section,
        r.category_id,
        r.series,
        r.product_ids,
        r.exclude_preorders,
        r.exclude_own_sale,
        r.starts_at,
        r.ends_at,
        adminId,
      ],
    );
    await this.refresh();
    return this.view(row!);
  }

  /** Changes a sale: the fields sent replace the saved ones, and the whole is checked again. */
  async update(id: string, changes: Partial<SaleInput>) {
    this.assertOn();
    const before = await this.one(id);
    // an ended sale stays ended (the screen says so too): a new one is made instead, so the record of what ran stays true
    if (Date.parse(before.ends_at) <= Date.now())
      throw new AppError('This sale has ended: delete it, or create a new one.', 409, 'SALE_ENDED');
    const r = this.rowOf(
      await this.checked({
        name: changes.name ?? before.name,
        percentOff: changes.percentOff ?? Number(before.percent_off),
        scope: changes.scope ?? before.scope,
        section: changes.section !== undefined ? changes.section : before.section,
        categoryId: changes.categoryId !== undefined ? changes.categoryId : before.category_id,
        series: changes.series !== undefined ? changes.series : before.series,
        productIds: changes.productIds !== undefined ? changes.productIds : before.product_ids,
        excludePreorders: changes.excludePreorders ?? before.exclude_preorders,
        excludeOwnSale: changes.excludeOwnSale ?? before.exclude_own_sale,
        startsAt: changes.startsAt ?? new Date(before.starts_at).toISOString(),
        endsAt: changes.endsAt ?? new Date(before.ends_at).toISOString(),
      }),
    );
    if (Date.parse(r.ends_at) <= Date.now()) throw new AppError('The end must be in the future.');
    const row = await this.db.one<SaleEventRow>(
      `update public.sale_events set name = $2, percent_off = $3, scope = $4, section = $5, category_id = $6, series = $7,
              product_ids = $8, exclude_preorders = $9, exclude_own_sale = $10, starts_at = $11, ends_at = $12, updated_at = now()
        where id = $1 returning *`,
      [
        id,
        r.name,
        r.percent_off,
        r.scope,
        r.section,
        r.category_id,
        r.series,
        r.product_ids,
        r.exclude_preorders,
        r.exclude_own_sale,
        r.starts_at,
        r.ends_at,
      ],
    );
    await this.refresh();
    return this.view(row!);
  }

  /** Ends a live sale now. A sale that has not started is deleted instead; one that has ended stays as it is. */
  async end(id: string) {
    this.assertOn();
    const row = await this.one(id);
    if (Date.parse(row.starts_at) > Date.now())
      throw new AppError("This sale hasn't started: delete it instead.", 409, 'SALE_NOT_STARTED');
    if (Date.parse(row.ends_at) <= Date.now()) return this.view(row);
    const ended = await this.db.one<SaleEventRow>(
      `update public.sale_events set ends_at = greatest(now(), starts_at + interval '1 millisecond'), updated_at = now()
        where id = $1 returning *`,
      [id],
    );
    await this.refresh();
    return this.view(ended!);
  }

  async remove(id: string) {
    this.assertOn();
    const row = await this.one(id);
    await this.db.exec('delete from public.sale_events where id = $1', [id]);
    await this.refresh();
    return row;
  }
}
