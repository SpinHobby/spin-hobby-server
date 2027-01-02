import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { inventoryEvents } from '../../common/inventory-events.js';
import { shortMoneyText } from '../../common/money.js';
import { homeCountsEnabled } from '../../config/app.config.js';
import { AppError } from '../../common/errors.js';
import { likePattern } from '../../common/validation/rules.js';
import { shopWallSql } from '../../common/shop-time.js';
import { Db } from '../../database/db.service.js';
import type { HeroSlideRow, StoreEventRow, StorefrontProductRow } from '../../database/rows.js';
import {
  BACKDROP_PHOTOS,
  MAX_ADS,
  dealBackdrops,
  type Backdrop,
} from '../admin/homepage/banner.js';
import type { ProductQuery } from './dto/product-query.dto.js';
import { FRONT_PAGE_SLOTS } from './front-page.js';
import { publicProduct, type PublicProduct } from './product.mapper.js';
import { withoutKept } from '../orders/item-holds.js';
import { aSaleIsLive, liveSaleIds, liveSaleMaxPercent, shownPrice } from '../sales/live-sales.js';
import { onSaleSql, salePriceSql, SalePricesService } from './sale-prices.service.js';
import {
  addCloseWords,
  didYouMean,
  foldSearch,
  mayBeTypo,
  parseSearch,
  searchableSql,
  synonymIndex,
  type SynonymIndex,
  currentSynonymsVersion,
  termSql,
  vocabulary,
  type SearchTerm,
} from './search.js';
import { japaneseName } from './japanese-name.js';
import { slugify } from './slug.js';

const SORTS: Record<string, string> = {
  featured: 'is_featured desc, case when is_featured then sort_order end, created_at desc, id',
  new: 'created_at desc, id',
  release: 'release_month asc nulls last, id',
  // an item without an online price (stored as 0, "Ask for price") is not the cheapest: it comes after every priced one
  price_asc: '(price_cents > 0) desc, price_cents asc, id',
  price_desc: 'price_cents desc, id',
  pop: 'rank asc nulls last, id',
};

/**
 * sort=variety: show the width of the shop. A new opt-in sort value, so nothing changes for callers that do not send it and
 * no environment switch is needed.
 * One statement: this CTE is computed over the FILTERED rows only (it repeats the same where clause, with the same parameters),
 * and the list then joins it and orders by `pos`, so the other sorts' SQL is untouched.
 *  - tier: buyable (BUYABLE_SQL) first, then pre-orders, then anything else, then sold out / closed last.
 *  - round: each item is numbered inside its series (an item with no series is a group of its own) by the "featured" order, so
 *    round 1 holds the first item of every series. An item's place is then its fraction of the way through its series
 *    ((round - 1) / series size): a series of 6 puts its items at 0, 1/6, 2/6 ... and a series of 2 at 0 and 1/2, so a big
 *    series is spread across the whole list instead of piling up at the end once the small series run out.
 *  - kind: inside one place (same tier and fraction) the items are numbered inside their top-level shop category (Square category if it has none) and
 *    ordered by that number, so neighbours differ in kind until a kind runs out. Where two series share a place the bigger
 *    series always goes first (the same way every time, so a big series and a smaller one never line up as three of the big one
 *    in a row); kinds and series are then ordered by a hash of their name, which is arbitrary but fixed, so the order never
 *    changes between page requests; id is the final tie-break and pos is a unique row number, so offset paging never repeats
 *    or skips an item.
 */
const varietySql = (filter: string) => `variety as (
  select id, row_number() over (order by tier, frac, kind_no, size desc, md5(kind), md5(series_key), id) as pos from (
    select id, tier, frac, series_key, kind, size,
           row_number() over (partition by tier, frac, kind order by size desc, md5(series_key), id) as kind_no from (
      select id, tier, series_key, kind,
             count(*) over (partition by tier, series_key) as size,
             round((row_number() over (partition by tier, series_key order by is_featured desc, case when is_featured then sort_order end, created_at desc, id) - 1)::numeric
                   / count(*) over (partition by tier, series_key), 6) as frac from (
        select sp.id, sp.is_featured, sp.sort_order, sp.created_at,
               case when ${BUYABLE_SQL} then 0 when sp.status = 'pre' then 1 when sp.status in ('out', 'closed') then 3 else 2 end as tier,
               coalesce(nullif(lower(btrim(sp.series)), ''), 'id:' || sp.id) as series_key,
               coalesce((select cp.lineage[1]::text from cat_paths cp where cp.id = sp.category_id), lower(coalesce(sp.category, ''))) as kind
          from public.storefront_products sp ${filter}
      ) a
    ) b
  ) c
)`;

/** What a shopper can buy now: priced, with a photo, in stock or low (pre-orders are not included). One rule for the list filter and the counts. */
export const BUYABLE_SQL =
  "price_cents > 0 and cardinality(images) > 0 and status in ('in', 'low')";
const FACETS_SQL = `select category, category_id, status, price_cents, (${BUYABLE_SQL}) as buyable from public.storefront_products`;
/** The facets' read while a sale is live: the same rows, with what a sale price is worked out from (live-sales.ts SaleRow). */
const FACETS_SALE_SQL = `select id, category, category_id, status, series, price_cents, compare_at_cents, (${BUYABLE_SQL}) as buyable from public.storefront_products`;
/** How long the homepage's live counts are kept before they are read again. */
const HOME_COUNTS_TTL_MS = 60_000;
/** This many products first added in the same minute count as a bulk import, not as new arrivals. */
export const MANY_AT_ONCE = 10;

/** Storefront menu sections. Category groups match by keyword on the shop category path or Square category. */
export const GROUPS: Record<string, { status?: string[]; sale?: boolean; pattern?: string }> = {
  new: { status: ['in', 'low'] },
  preorders: { status: ['pre'] },
  sale: { sale: true },
  figures: { pattern: 'figure|figma|nendoroid|model kit|gunpla|statue' },
  plushies: { pattern: 'plush' },
  cards: { pattern: 'card|tcg' },
  goods: { pattern: 'badge|acrylic|keychain|blind|apparel|poster|tapestry|goods|sticker|stand' },
  media: { pattern: 'book|doujin|manga|video|music|media|\\mcd\\M|dvd|blu-?ray' }, // \\m \\M = Postgres word boundaries
};

// Everything a shopper might type to find a product, as one text, so a search's words can match across fields.
// Folded like the search words (lower case, no accents, punctuation as spaces): see foldSearch in search.ts.
const SEARCH_TEXT =
  searchableSql(`concat_ws(' ', name, series, character, manufacturer, product_line, product_type, product_version, jan_code, category,
  (select path from cat_paths where cat_paths.id = sp.category_id))`);
/** How many products, and how many series or categories, the search box offers while typing. */
const SUGGEST_PRODUCTS = 6;
const SUGGEST_GROUPS = 3;
/** At most this many series offered beside a search's results ("Which series?"). */
const SERIES_MATCHES = 8;
const SEARCH_NAME = searchableSql('name');
/** How long the typo-fix word list is kept before it's read again (new products add words). */
const VOCAB_TTL_MS = 5 * 60_000;

/**
 * How popular each product is lately, for ordering search results that match equally well. Most of the shop is one of a kind,
 * so a sale says more about the series than the item (which is then usually sold out): paid units count for every product in
 * the same series, as well as for the product itself. Add-to-carts and product views from the anonymous daily counts
 * (public.analytics_daily) count for the product. Weighted so one sale outweighs a handful of views.
 */
const POPULARITY_DAYS = 60;
const POPULAR = `sold as (
  select oi.square_item_id as product_id, m.series as sold_series, sum(oi.quantity)::int * 10 as points
    from public.order_items oi
    join public.orders o on o.id = oi.order_id
    left join public.product_metadata m on m.square_item_id = oi.square_item_id
   where o.status in ('paid', 'preorder_reserved', 'fulfilled', 'shipped')
     and o.created_at > now() - interval '${POPULARITY_DAYS} days'
   group by oi.square_item_id, m.series
), series_sold as (
  select sold_series, sum(points)::int as points from sold where sold_series is not null group by sold_series
), interest as (
  select product_id, sum(count * case event when 'add_to_cart' then 3 else 1 end)::int as points
    from public.analytics_daily
   where event in ('product_view', 'add_to_cart') and day > ${shopWallSql('now()')}::date - ${POPULARITY_DAYS}
   group by product_id
)`;
/** A product's popularity from the POPULAR tables, joined as below. */
const POPULARITY_JOINS = `left join interest pi on pi.product_id = sp.id
  left join sold ps on ps.product_id = sp.id
  left join series_sold pss on pss.sold_series = sp.series`;
const POPULARITY_SCORE =
  'coalesce(pi.points, 0) + coalesce(ps.points, 0) + coalesce(pss.points, 0)';

/**
 * The weekly ranking. Most of the shop is one of a kind, so a sale usually means that item is gone: what a sale says is that its
 * series sells. So sales are counted for the series (or, for a product with no series, its character; with neither, it stands alone),
 * each series takes one place, shown by something a shopper can buy now, and anything that cannot be bought comes after every
 * product that can. Order: sales of the series in the last 7 days, then in the last RANKING_FALLBACK_DAYS (so a quiet week still
 * has a list), then the best `sales_stats.rank` of any product in it (the older per-product ranking, where one is set).
 */
const RANKING_WEEK_DAYS = 7;
const RANKING_FALLBACK_DAYS = 60;
/** How many places /products/ranking can page through. */
export const RANKING_MAX = 60;
/** The home page's weekly ranking: how many places it shows. */
const HOME_RANKING = 5;
/**
 * The group a product's sales count for: its series, else its character, else the product alone (never its shop category: unrelated
 * products in one category would pool their sales).
 */
const rankingGroup = (series: string, character: string, id: string) =>
  `case when nullif(btrim(${series}), '') is not null then 's:' || lower(btrim(${series}))
        when nullif(btrim(${character}), '') is not null then 'c:' || lower(btrim(${character}))
        else 'i:' || ${id} end`;
const RANKING_SQL = `with sold as (
  select ${rankingGroup('m.series', 'm.character', 'p.square_item_id')} as grp,
         oi.square_item_id as id,
         coalesce(sum(oi.quantity) filter (where o.paid_at > now() - interval '${RANKING_WEEK_DAYS} days'), 0)::int as week,
         sum(oi.quantity)::int as recent
    from public.order_items oi
    join public.orders o on o.id = oi.order_id
    join public.catalog_products p on p.square_item_id = oi.square_item_id
    left join public.product_metadata m on m.square_item_id = p.square_item_id
   where o.paid_at > now() - interval '${RANKING_FALLBACK_DAYS} days'
     and o.status in ('paid', 'preorder_reserved', 'fulfilled', 'shipped')
   group by 1, 2
), groups as (
  select grp, sum(week)::int as week, sum(recent)::int as recent from sold group by grp
), items as (
  select sp.*, ${rankingGroup('sp.series', 'sp.character', 'sp.id')} as grp,
         sp.status in ('in', 'low', 'pre') as buyable,
         coalesce(s.week, 0) as own_week
    from public.storefront_products sp
    left join sold s on s.id = sp.id
   -- a product without a price is never shown on the shop, here neither
   where sp.price_cents > 0
), best as (
  select grp, min(rank) as best_rank from items where rank is not null group by grp
), picked as (
  -- one product per group: one that can be bought, the one that sold this week, the best ranked, the newest
  select distinct on (i.grp) i.* from items i
   where exists (select 1 from groups g where g.grp = i.grp) or exists (select 1 from best b where b.grp = i.grp)
   order by i.grp, i.buyable desc, i.own_week desc, i.rank asc nulls last, i.created_at desc, i.id
)
select p.* from picked p
  left join groups g on g.grp = p.grp
  left join best b on b.grp = p.grp
 order by p.buyable desc, coalesce(g.week, 0) desc, coalesce(g.recent, 0) desc, b.best_rank asc nulls last, p.id
 limit $1`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Full "Parent › Child" path for every shop category, so filters can match a whole branch.
const CATEGORY_PATHS = `with recursive cat_paths as (
  select id, name::text as path, array[id] as lineage from public.store_categories where parent_id is null
  union all
  select c.id, cp.path || ' › ' || c.name, cp.lineage || c.id from public.store_categories c join cat_paths cp on c.parent_id = cp.id
)`;

function defaultSlides(freeShippingCents: number) {
  return [
    ['New arrivals every week', 'Fresh figures, badges and plushies added regularly.'],
    [
      `Free shipping on orders ${shortMoneyText(freeShippingCents)}+`,
      'Across Canada & the US, tracked.',
    ],
    ['Join our Discord community', 'Restock alerts and exclusive drops first.'],
  ].map(([headline, subheading], i) => ({
    id: `default-${i}`,
    headline,
    subheading,
    image_url: null,
    link_url: null,
    label: null,
    button_text: null,
    starts_at: null,
    ends_at: null,
    backdrop: 'products' as const,
    product_ids: [] as string[],
    sort_order: i,
    is_visible: true,
    is_default: true,
  }));
}

/** An event as shoppers read it (GET /events). Dates are the shop's days, YYYY-MM-DD; `end` is null for a one-day event. */
export interface PublicEvent {
  name: string;
  venue: string | null;
  city: string | null;
  start: string;
  end: string | null;
  link: string | null;
}

const DEFAULT_EVENTS = [
  'Edmonton Collector Con',
  'Calgary Expo',
  'Otafest',
  'Animethon',
  'Edmonton Expo',
].map((name, i) => ({
  id: `default-${i}`,
  name,
  city: null,
  start_date: null,
  end_date: null,
  booth_info: null,
  is_visible: true,
  sort_order: i,
  is_default: true,
}));

@Injectable()
export class CatalogService implements OnModuleInit, OnModuleDestroy {
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly db: Db,
    private readonly salePrices: SalePricesService,
  ) {}

  onModuleInit() {
    // a sale or restock changes what can be bought: count again at the next visit
    this.unsubscribe = inventoryEvents.on(() => {
      this.buyableCache = null;
    });
  }

  onModuleDestroy() {
    this.unsubscribe?.();
  }

  /** `featuredOnly` (the admin's list, not something a shopper can ask for) keeps the featured products, in their home page order. */
  async productPage(query: ProductQuery, suggesting = false, featuredOnly = false) {
    const limit = Math.min(Math.max(Number(query.limit ?? 24) || 24, 1), 60);
    const offset = Math.max(Number(query.cursor ?? 0) || 0, 0);
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (clause: (n: string) => string, value: unknown) => {
      params.push(value);
      where.push(clause(`$${params.length}`));
    };

    const category = query.category?.trim().slice(0, 120);
    if (category) add((n) => `category = ${n}`, category);
    if (query.categoryId) {
      if (!UUID.test(query.categoryId)) throw new AppError('Invalid category.');
      add(
        (n) => `category_id in (select id from cat_paths where ${n}::uuid = any(lineage))`,
        query.categoryId,
      );
    }
    const group = query.group ? GROUPS[query.group] : undefined;
    if (query.group && !group) throw new AppError('Unknown section.');
    if (group?.status) add((n) => `status = any(${n}::text[])`, group.status);
    const q = query.q?.trim().slice(0, 100);
    // Every term has to appear somewhere on the product ("miku figure" finds a Miku in Prize Figures), as typed or as one of its
    // synonyms or singular forms; filters written in the search ("under $50", "in stock") apply unless the page set its own.
    const parsed = q ? parseSearch(q, await this.synonyms()) : null;
    // While a sale is live, the price compared and sorted by is the one each product shows (sale-prices.service.ts). Only a
    // question that can compare prices reads them: a price bound (set by the page, or read from the search by parseSearch),
    // the Sale section, or a price sort. The sale prices are then one more value, added the first time a clause uses them (a
    // value no clause uses is an error). With no sale live, price() is the column itself: the SQL is unchanged.
    const given = (v: string | null | undefined) => v != null && v !== '';
    const comparesPrices =
      given(query.min) ||
      given(query.max) ||
      !!group?.sale ||
      query.sort === 'price_asc' ||
      query.sort === 'price_desc' ||
      parsed?.maxCents != null ||
      parsed?.minCents != null;
    const sale = comparesPrices ? await this.salePrices.current() : null;
    let saleAt = '';
    const price = () => {
      if (!sale) return 'price_cents';
      if (!saleAt) saleAt = `$${params.push(sale.json)}`;
      return salePriceSql(saleAt);
    };
    // on sale: a price set lower by hand, or a live sale event that lowers it (Admin > Sales)
    if (group?.sale) {
      const saleIds = liveSaleIds();
      if (sale) {
        price();
        where.push(`(compare_at_cents > price_cents or ${onSaleSql(saleAt)})`);
      } else if (saleIds.length)
        add((n) => `(compare_at_cents > price_cents or id = any(${n}::text[]))`, saleIds);
      else where.push('compare_at_cents > price_cents');
    }
    if (group?.pattern)
      add(
        (n) =>
          `(coalesce((select path from cat_paths where cat_paths.id = sp.category_id), '') || ' ' || coalesce(sp.category, '')) ~* ${n}`,
        group.pattern,
      );
    const statuses = (query.status ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 5);
    if (statuses.length) add((n) => `status = any(${n}::text[])`, statuses);
    const ids = (query.ids ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 200);
    if (query.ids !== undefined && query.ids !== null) add((n) => `id = any(${n}::text[])`, ids);
    let bounded = false;
    const min = Number(query.min);
    const max = Number(query.max);
    if (query.min != null && query.min !== '' && Number.isFinite(min) && min >= 0) {
      bounded = true;
      const p = price();
      add((n) => `${p} >= ${n}`, Math.round(min * 100));
    }
    if (query.max != null && query.max !== '' && Number.isFinite(max) && max >= 0) {
      bounded = true;
      const p = price();
      add((n) => `${p} < ${n}`, Math.round(max * 100));
    }
    if (query.buyable === 'true') where.push(BUYABLE_SQL);
    if (featuredOnly) where.push('is_featured');
    // first added within the last N days (the DTO has already checked it is a whole number, 1 to 60)
    // A minute in which MANY_AT_ONCE or more products were created is an import or a re-sync, not new stock: those are left out.
    if (query.since != null) {
      add((n) => `created_at >= now() - (${n}::int * interval '1 day')`, Number(query.since));
      add(
        (n) =>
          `(select count(*) from public.storefront_products q where date_trunc('minute', q.created_at) = date_trunc('minute', sp.created_at)) < ${n}::int`,
        MANY_AT_ONCE,
      );
    }
    const seriesSlug = query.series?.trim().toLowerCase().slice(0, 100);
    const named = seriesSlug ? await this.seriesNamed(seriesSlug) : [];
    if (seriesSlug)
      add(
        (n) => `series = any(${n}::text[])`,
        named.map((s) => s.name),
      );
    // words the catalogue doesn't know get the catalogue words a typo or two away ("hatsne" → hatsune)
    const fuzzy =
      parsed && parsed.terms.some((t) => mayBeTypo(t.typed))
        ? addCloseWords(parsed, await this.words())
        : false;
    const at = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    const nameScores: string[] = [];
    for (const term of parsed?.terms ?? []) {
      let i = params.length;
      where.push(termSql(term, SEARCH_TEXT, at));
      // the same values, tested on the name alone, rank name matches first
      nameScores.push(
        `(case when ${termSql(term, SEARCH_NAME, () => `$${++i}`)} then 1 else 0 end)`,
      );
    }
    if (parsed?.maxCents != null && (query.max == null || query.max === '')) {
      bounded = true;
      const p = price();
      add((n) => `${p} < ${n}`, parsed.maxCents);
    }
    if (parsed?.minCents != null && (query.min == null || query.min === '')) {
      bounded = true;
      const p = price();
      add((n) => `${p} >= ${n}`, parsed.minCents);
    }
    // an item without an online price is in no price range
    if (bounded) where.push('price_cents > 0');
    if (parsed?.status && !statuses.length && !group?.status)
      add((n) => `status = any(${n}::text[])`, parsed.status === 'in' ? ['in', 'low'] : ['pre']);

    // the values the where clause uses (the "exact" test below adds its own after them)
    const filterParams = [...params];
    // the same terms without their close words: products that match as typed come before near-misses, in every sort
    const exact =
      fuzzy && parsed
        ? parsed.terms
            .filter((t) => t.close)
            .map((t) => termSql({ ...t, close: undefined }, SEARCH_TEXT, at))
            .join(' and ')
        : 'true';

    const filter = where.length ? `where ${where.join(' and ')}` : '';
    // a search keeps its own best-match order: variety is for browsing, so with a search it falls back to featured
    const sort = q && query.sort === 'variety' ? 'featured' : query.sort;
    let order = featuredOnly && !sort ? 'sort_order asc, id' : (SORTS[sort ?? 'new'] ?? SORTS.new);
    const listParams = [...params];
    if (sale && (sort === 'price_asc' || sort === 'price_desc')) {
      // only the list sorts: when no filter has added the sale prices, the list's own copy of the values gets them
      const at = saleAt || `$${listParams.push(sale.json)}`;
      const p = salePriceSql(at);
      order = sort === 'price_asc' ? `(${p} > 0) desc, ${p} asc, id` : `${p} desc, id`;
    }
    let popular = '';
    let joins = '';
    let listFilter = filter;
    // a search shown "Featured" puts names with the whole phrase first, then names that start with it
    if (q && (sort ?? 'featured') === 'featured') {
      listParams.push(likePattern(q), likePattern(q).slice(1));
      const score = nameScores.length ? `(${nameScores.join(' + ')}) desc, ` : '';
      // then what can still be bought, then what sells and gets looked at most, so equally good matches show the popular one first
      order = `(name ilike $${listParams.length - 1}) desc, (name ilike $${listParams.length}) desc, ${score}(status in ('out', 'closed')), ${POPULARITY_SCORE} desc, ${order}`;
      popular = `, ${POPULAR}`;
    }
    if (sort === 'variety') {
      popular = `, ${varietySql(filter)}`;
      joins = 'join variety on variety.id = sp.id';
      listFilter = ''; // already applied inside the variety CTE
      order = 'variety.pos';
    }
    if (fuzzy) order = `(${exact}) desc, ${order}`;
    // A search's first page also says which series its matches belong to ("miku": Hatsune Miku in Vocaloid, Miku Nakano in
    // The Quintessential Quintuplets), so the shopper can pick one. Not while typing, not on later pages, not inside one series.
    const seriesPick =
      parsed?.text && parsed.terms.length && offset === 0 && !suggesting && !seriesSlug
        ? this.seriesMatches(filter, filterParams, parsed.terms)
        : null;
    const [rows, count, seriesMatches] = await Promise.all([
      this.db.many<StorefrontProductRow>(
        `${CATEGORY_PATHS}${popular} select sp.* from public.storefront_products sp
          ${joins || (popular ? POPULARITY_JOINS : '')}
          ${listFilter} order by ${order} limit ${limit} offset ${offset}`,
        listParams,
      ),
      this.db.one<{ total: number; exact: number }>(
        `${CATEGORY_PATHS} select count(*)::int as total, (count(*) filter (where ${exact}))::int as exact
          from public.storefront_products sp ${filter}`,
        params,
      ),
      seriesPick,
    ]);
    const total = count?.total ?? 0;
    const exactTotal = count?.exact ?? 0;
    const next = offset + rows.length;
    // nothing found as typed: offer the search with its typos fixed (the results may already be close matches)
    const suggestion =
      parsed?.text && exactTotal === 0 && offset === 0 && !suggesting
        ? await this.searchSuggestion(query, parsed.text)
        : null;
    return {
      success: true as const,
      items: rows.map(publicProduct),
      total,
      ...(next < total ? { cursor: String(next) } : {}),
      ...(suggestion ? { didYouMean: suggestion } : {}),
      ...(total > 0 && exactTotal === 0 ? { closeMatches: true } : {}),
      ...(parsed?.understood.length ? { understood: parsed.understood } : {}),
      // one series is no choice to make
      ...(seriesMatches && seriesMatches.length >= 2 ? { seriesMatches } : {}),
      // what a series page calls its series, whatever the other filters leave in the list
      ...(named.length ? { seriesNames: named[0] } : {}),
    };
  }

  /**
   * The series a search's matches belong to, biggest first: the same filter as the list (same where clause and values), so each
   * count is what the shopper sees after choosing it. With each one, the character its matches most often carry when that
   * character's own name has the searched words (a search by maker gives none), and the first photo of one match, one that can
   * be bought now when there is one.
   */
  private async seriesMatches(filter: string, filterParams: unknown[], terms: SearchTerm[]) {
    const params = [...filterParams];
    const at = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    // any one searched word is enough: "miku plush" still names Hatsune Miku and Miku Nakano
    const named = terms.map((t) => termSql(t, searchableSql('sp.character'), at)).join(' or ');
    const rows = await this.db.many<{
      name: string;
      count: number;
      character: string | null;
      image: string | null;
    }>(
      `${CATEGORY_PATHS}, matched as (
         select sp.id, sp.series, sp.character, sp.images, sp.created_at, (${BUYABLE_SQL}) as buyable,
                coalesce(${named}, false) as named
           from public.storefront_products sp
          ${filter ? `${filter} and` : 'where'} nullif(btrim(sp.series), '') is not null
       ), counts as (
         select series, count(*)::int as count from matched group by series
       ), characters as (
         select series, character,
                row_number() over (partition by series order by count(*) desc, character) as n
           from matched where named group by series, character
       ), photos as (
         select series, images[1] as image,
                row_number() over (partition by series order by buyable desc, created_at desc, id) as n
           from matched where cardinality(images) > 0
       )
       select c.series as name, c.count, ch.character, p.image
         from counts c
         left join characters ch on ch.series = c.series and ch.n = 1
         left join photos p on p.series = c.series and p.n = 1
        order by c.count desc, c.series
        limit ${SERIES_MATCHES * 4}`,
      params,
    );
    // spellings with one address ("Re:Zero" and "Re:ZERO") are one choice, as choosing it shows them all; a name with no
    // address form (only Japanese letters) cannot be chosen
    const bySlug = new Map<
      string,
      { name: string; slug: string; count: number; character: string | null; image: string | null }
    >();
    for (const r of rows) {
      const slug = slugify(r.name);
      if (!slug) continue;
      const seen = bySlug.get(slug);
      if (!seen)
        bySlug.set(slug, {
          name: r.name,
          slug,
          count: r.count,
          character: r.character,
          image: r.image,
        });
      else {
        // rows come biggest first, so the first spelling keeps its name, character and photo
        seen.count += r.count;
        seen.character ??= r.character;
        seen.image ??= r.image;
      }
    }
    return [...bySlug.values()]
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, SERIES_MATCHES);
  }

  /**
   * What the search box offers while someone types: the first few products, and the series and shop categories whose name
   * has every word, so "frie" offers Frieren products, the Frieren series page and nothing else.
   */
  async suggest(q: string | undefined) {
    const parsed = parseSearch((q ?? '').slice(0, 100), await this.synonyms());
    if (parsed.terms.some((t) => mayBeTypo(t.typed))) addCloseWords(parsed, await this.words());
    const { terms } = parsed;
    if (!terms.length) return { success: true as const, products: [], series: [], categories: [] };
    // every term, as typed or as a synonym ("jjk" offers the Jujutsu Kaisen series)
    const patterns: unknown[] = [];
    const at = (value: unknown) => {
      patterns.push(value);
      return `$${patterns.length}`;
    };
    const matchAll = (expr: string) =>
      terms.map((t) => termSql(t, searchableSql(expr), at)).join(' and ');
    const seriesWhere = matchAll('series');
    const seriesParams = patterns.splice(0);
    const categoryWhere = matchAll('name');
    const [page, series, categories] = await Promise.all([
      this.productPage({ q, limit: String(SUGGEST_PRODUCTS), sort: 'featured' }, true),
      this.db.many<{ series: string; count: number }>(
        `select series, count(*)::int as count from public.storefront_products
          where series is not null and ${seriesWhere}
          group by series order by count(*) desc, series limit ${SUGGEST_GROUPS}`,
        seriesParams,
      ),
      this.db.many<{ id: string; name: string }>(
        `select id, name from public.store_categories where ${categoryWhere} order by sort_order, name limit ${SUGGEST_GROUPS}`,
        patterns,
      ),
    ]);
    return {
      success: true as const,
      products: page.items,
      series: series.map((r) => ({ name: r.series, slug: slugify(r.series), count: r.count })),
      categories,
    };
  }

  /**
   * Counts a shopper's search that found nothing, for Admin > Dashboard. Only the folded words are kept, and searches that look
   * like personal details (an email address, a phone number) are skipped.
   */
  async recordMiss(q: string) {
    const query = foldSearch(q).slice(0, 80);
    if (!query || q.includes('@') || /\d[\d ()-]{8,}\d/.test(q.replace(/\b\d{13}\b/g, ''))) return;
    await this.db.exec(
      `insert into public.search_misses (query) values ($1)
       on conflict (query) do update set times = search_misses.times + 1, last_at = now()`,
      [query],
    );
  }

  private synonymCache: { index: SynonymIndex; version: number; at: number } | null = null;

  /** The shop's synonym groups (Admin > Search), read again after an edit or every few minutes. */
  private async synonyms(): Promise<SynonymIndex> {
    const c = this.synonymCache;
    if (c && c.version === currentSynonymsVersion() && Date.now() - c.at < VOCAB_TTL_MS)
      return c.index;
    const version = currentSynonymsVersion();
    const rows = await this.db.many<{ terms: string[] }>(
      'select terms from public.search_synonyms',
    );
    const index = synonymIndex(rows.map((r) => r.terms));
    this.synonymCache = { index, version, at: Date.now() };
    this.vocab = null; // the typo-fix words include the synonyms
    return index;
  }

  private vocab: { words: Set<string>; at: number } | null = null;

  /** The catalogue's own words and the synonyms, for typo fixes; read again every few minutes (new products add words). */
  private async words(): Promise<Set<string>> {
    if (!this.vocab || Date.now() - this.vocab.at > VOCAB_TTL_MS) {
      const rows = await this.db.many<{ text: string }>(
        `select concat_ws(' ', name, series, character, manufacturer, product_line, product_type, product_version, category) as text from public.storefront_products`,
      );
      this.vocab = {
        words: vocabulary([...rows.map((r) => r.text), ...(await this.synonyms()).terms.keys()]),
        at: Date.now(),
      };
    }
    return this.vocab.words;
  }

  /** `q` with its typos fixed against the catalogue's words, if that finds products under the same filters. */
  private async searchSuggestion(query: ProductQuery, q: string): Promise<string | null> {
    const fixed = didYouMean(q, await this.words());
    if (!fixed) return null;
    const found = await this.productPage({ ...query, q: fixed, limit: '1', cursor: null }, true);
    return found.total > 0 ? fixed : null;
  }

  async facets() {
    // while a sale is live a product counts in the price bucket of the price it shows (the same call that prices it)
    const live = aSaleIsLive();
    const [rows, categories] = await Promise.all([
      this.db.many<
        {
          category: string | null;
          category_id: string | null;
          status: string;
          price_cents: number;
          buyable: boolean;
        } & Partial<Pick<StorefrontProductRow, 'id' | 'compare_at_cents' | 'series'>>
      >(live ? FACETS_SALE_SQL : FACETS_SQL),
      this.categories(),
    ]);
    const squareCategories = new Map<string, number>();
    const status = { in: 0, pre: 0, out: 0 };
    const buckets = [
      { label: 'Under $25', min: 0, max: 25 as number | null, count: 0 },
      { label: '$25–75', min: 25, max: 75 as number | null, count: 0 },
      { label: '$75–150', min: 75, max: 150 as number | null, count: 0 },
      { label: '$150+', min: 150, max: null as number | null, count: 0 },
    ];
    // Totals per shop category include everything in its subcategories. They count sold-out items and closed pre-orders too, so what
    // can be ordered now is counted beside them: the website leaves a category with nothing to order out of its menus. Unlike
    // BUYABLE_SQL this includes open pre-orders ('pre'; a closed one is 'closed'), if priced: checkout takes nothing without a price.
    const parent = new Map(categories.map((c) => [c.id, c.parentId]));
    const categoryTotals: Record<string, number> = {};
    const categoryBuyable: Record<string, number> = {};
    for (const { buyable, ...row } of rows) {
      const orderable = buyable || (row.status === 'pre' && row.price_cents > 0);
      if (row.category)
        squareCategories.set(row.category, (squareCategories.get(row.category) ?? 0) + 1);
      if (row.status === 'in' || row.status === 'low') status.in += 1;
      else if (row.status === 'pre') status.pre += 1;
      else if (row.status === 'out' || row.status === 'closed') status.out += 1;
      const price =
        Number(live ? shownPrice(row as StorefrontProductRow).priceCents : row.price_cents) / 100;
      const bucket = buckets.find((b) => price >= b.min && (b.max === null || price < b.max));
      if (bucket) bucket.count += 1;
      for (
        let at = row.category_id, guard = 0;
        at && parent.has(at) && guard < 50;
        at = parent.get(at) ?? null, guard++
      ) {
        categoryTotals[at] = (categoryTotals[at] ?? 0) + 1;
        if (orderable) categoryBuyable[at] = (categoryBuyable[at] ?? 0) + 1;
      }
    }
    return {
      success: true as const,
      total: rows.length,
      categories: [...squareCategories]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      shopCategories: categories
        .filter((c) => categoryTotals[c.id])
        .map((c) => ({
          ...c,
          total: categoryTotals[c.id],
          buyable: categoryBuyable[c.id] ?? 0,
        })),
      status,
      price: buckets,
    };
  }

  /** Visible shop categories as a flat list (parentId links build the tree). */
  async categories() {
    const rows = await this.db.many<{
      id: string;
      parent_id: string | null;
      name: string;
      sort_order: number;
    }>(
      'select id, parent_id, name, sort_order from public.store_categories where is_visible order by sort_order, name',
    );
    // A hidden category hides its whole branch from navigation.
    const visible = new Set(rows.map((r) => r.id));
    const ok = (r: { parent_id: string | null }): boolean =>
      r.parent_id === null ||
      (visible.has(r.parent_id) && ok(rows.find((x) => x.id === r.parent_id)!));
    return rows
      .filter(ok)
      .map((r) => ({ id: r.id, parentId: r.parent_id, name: r.name, sortOrder: r.sort_order }));
  }

  private buyableCache: { count: number; at: number } | null = null;

  /** How many products can be bought now (BUYABLE_SQL), kept for a minute so the homepage doesn't count on every visit. */
  private async buyableCount(): Promise<number> {
    const c = this.buyableCache;
    if (c && Date.now() - c.at < HOME_COUNTS_TTL_MS) return c.count;
    const row = await this.db.one<{ n: number }>(
      `select count(*)::int as n from public.storefront_products where ${BUYABLE_SQL}`,
    );
    const count = row?.n ?? 0;
    this.buyableCache = { count, at: Date.now() };
    return count;
  }

  /** The count is a nice-to-have: if it can't be read, the rest of the homepage is still sent without it. */
  private async buyableCountField(): Promise<{ buyableCount?: number }> {
    try {
      return { buyableCount: await this.buyableCount() };
    } catch {
      return {};
    }
  }

  /**
   * The events shoppers may read about, in date order: visible, confirmed by staff and with a start date. Only what the Events page
   * shows: never the booth details, the id, or that an unconfirmed event exists.
   */
  publicEvents() {
    return this.db.many<PublicEvent>(
      `select name, venue, city, start_date as start, end_date as "end", link
         from public.store_events
        where is_visible and is_confirmed and start_date is not null
        order by start_date, sort_order, created_at`,
    );
  }

  async homepage() {
    const [
      slides,
      featured,
      preorders,
      ranking,
      newInStock,
      events,
      categories,
      settings,
      promo,
      sold,
      series,
    ] = await Promise.all([
      this.db.many<HeroSlideRow>(
        // an ad tied to an event also waits for it: there, visible, confirmed, and its last day (none: never) not past in shop time
        `select * from public.hero_slides ad
            where is_visible and (starts_at is null or starts_at <= now()) and (ends_at is null or ends_at > now())
              and (ad.event_id is null or exists (
                select 1 from public.store_events ev
                 where ev.id = ad.event_id and ev.is_visible and ev.is_confirmed
                   and coalesce(ev.end_date, ev.start_date, 'infinity') >= ${shopWallSql('now()')}::date))
            order by sort_order, created_at limit ${MAX_ADS}`,
      ),
      this.db.many<StorefrontProductRow>(
        `select * from public.storefront_products where is_featured order by sort_order, id limit ${FRONT_PAGE_SLOTS}`,
      ),
      this.db.many<StorefrontProductRow>(
        "select * from public.storefront_products where status = 'pre' order by order_by_date asc nulls last, id limit 12",
      ),
      this.ranking(HOME_RANKING),
      this.db.many<StorefrontProductRow>(
        "select * from public.storefront_products where status in ('in','low') order by created_at desc, id limit 5",
      ),
      // named one by one: venue and link go to shoppers only through publicEvents(), once the event is confirmed
      this.db.many<Omit<StoreEventRow, 'venue' | 'link'>>(
        `select id, name, city, start_date, end_date, booth_info, is_confirmed, is_visible, sort_order, created_at, updated_at
           from public.store_events where is_visible order by sort_order, created_at`,
      ),
      this.categories(),
      this.db.one<{ free_shipping_threshold_cents: number }>(
        'select free_shipping_threshold_cents from public.store_settings where id = true',
      ),
      this.db.one<{ closing_soon: number; max_discount: number }>(
        // the biggest reduction on something that can be bought now: not a sold-out item, and not one without an online price (0)
        `select count(*) filter (where status = 'pre' and order_by_date <= now() + interval '30 days')::int as closing_soon,
                coalesce(max(round((1 - price_cents::numeric / compare_at_cents) * 100)) filter (where compare_at_cents > price_cents and price_cents > 0 and status in ('in', 'low', 'pre')), 0)::int as max_discount
           from public.storefront_products`,
      ),
      // what sold lately, with a photo: proof the shop sells, and where a shopper can ask for another (POST /requests)
      this.db.many<StorefrontProductRow>(
        // the snapshot's date is when its stock last changed: when it ran out
        `select sp.* from public.storefront_products sp
           join public.inventory_snapshots i on i.square_variation_id = sp.variation_id
          where sp.status = 'out' and cardinality(sp.images) > 0
          order by i.updated_at desc, sp.id limit 12`,
      ),
      this.topSeries(),
    ]);
    const freeShippingCents = Number(settings?.free_shipping_threshold_cents ?? 7500);
    // Until staff add their own, the storefront shows these welcome slides and convention list.
    const ads: (HeroSlideRow | ReturnType<typeof defaultSlides>[number])[] = slides.length
      ? slides
      : defaultSlides(freeShippingCents);
    return {
      success: true as const,
      slides: await this.withBackdrops(ads),
      featuredItems: featured.map(publicProduct),
      preorders: preorders.map(publicProduct),
      ranking,
      newInStock: newInStock.map(publicProduct),
      recentlySold: sold.map(publicProduct),
      // "Shop by series": the series with the most to buy now, each with a photo of its newest product
      topSeries: series,
      events: events.length ? events : DEFAULT_EVENTS,
      categories,
      // Numbers for the two promo cards beside the hero.
      promos: {
        closingSoon: promo?.closing_soon ?? 0,
        maxDiscountPct: Math.max(promo?.max_discount ?? 0, liveSaleMaxPercent()),
      },
      freeShippingThresholdCents: freeShippingCents,
      ...(homeCountsEnabled() ? await this.buyableCountField() : {}),
    };
  }

  /**
   * The weekly ranking, best first (see RANKING_SQL): one product per series, buyable ones first. Each product's `rank` is its place
   * in this list, so the number shown beside it matches the order.
   */
  async ranking(limit: number) {
    const rows = await this.db.many<StorefrontProductRow>(RANKING_SQL, [
      Math.min(Math.max(limit, 0), RANKING_MAX),
    ]);
    return rows.map((row, i) => publicProduct({ ...row, rank: i + 1 }));
  }

  /**
   * The series with the most products a shopper can buy now (at least two, with a photo), most first: the name, how many, and the
   * newest product's first photo with where the face is in it, for the home page's "Shop by series" tiles.
   */
  private async topSeries() {
    const rows = await this.db.many<{
      series: string;
      count: number;
      product_id: string;
      image: string;
      cutout: boolean;
    }>(
      `select series, count(*)::int as count,
              (array_agg(id order by created_at desc, id))[1] as product_id,
              (array_agg(images[1] order by created_at desc, id))[1] as image,
              (array_agg(coalesce(images[1] = any(cutout_images), false) order by created_at desc, id))[1] as cutout
         from public.storefront_products
        where series is not null and btrim(series) <> '' and status in ('in','low','pre') and cardinality(images) > 0
        group by series having count(*) >= 2
        order by count(*) desc, series limit 12`,
    );
    const points = rows.length
      ? await this.db.many<{
          square_item_id: string;
          image_url: string;
          x: number;
          y: number;
          zoom: number;
        }>(
          'select square_item_id, image_url, x, y, zoom from public.photo_focus where square_item_id = any($1::text[])',
          [rows.map((r) => r.product_id)],
        )
      : [];
    return rows.map((r) => {
      const point = points.find(
        (f) => f.square_item_id === r.product_id && f.image_url === r.image,
      );
      return {
        name: r.series,
        count: r.count,
        productId: r.product_id,
        image: r.image,
        cutout: r.cutout,
        focus: point ? { x: point.x, y: point.y, zoom: point.zoom } : null,
      };
    });
  }

  /** Adds to each banner ad the products whose photos show behind it (`products`; none for an ad with its own photo). */
  private async withBackdrops<A extends { backdrop: Backdrop; product_ids: string[] }>(ads: A[]) {
    const picked = [
      ...new Set(ads.flatMap((ad) => (ad.backdrop === 'chosen' ? ad.product_ids : []))),
    ];
    const wanted = ads.filter((ad) => ad.backdrop !== 'photo').length * BACKDROP_PHOTOS;
    const [chosen, pool] = await Promise.all([
      picked.length
        ? this.db.many<StorefrontProductRow>(
            'select * from public.storefront_products where id = any($1::text[]) and cardinality(images) > 0',
            [picked],
          )
        : [],
      wanted
        ? this.db.many<StorefrontProductRow>(
            `select * from public.storefront_products where status in ('in','low','pre') and cardinality(images) > 0
              order by created_at desc, id limit $1`,
            [wanted],
          )
        : [],
    ]);
    // a banner picture is framed on the face: each product carries the focus points of its photos (photo_focus)
    const shown = [...chosen, ...pool];
    const points = shown.length
      ? await this.db.many<{
          square_item_id: string;
          image_url: string;
          x: number;
          y: number;
          zoom: number;
        }>(
          'select square_item_id, image_url, x, y, zoom from public.photo_focus where square_item_id = any($1::text[])',
          [shown.map((p) => p.id)],
        )
      : [];
    const focusOf = (id: string) =>
      Object.fromEntries(
        points
          .filter((r) => r.square_item_id === id)
          .map((r) => [r.image_url, { x: r.x, y: r.y, zoom: r.zoom }]),
      );
    const withFocus = (p: StorefrontProductRow) => ({ ...publicProduct(p), focus: focusOf(p.id) });
    const byId = new Map(chosen.map((p) => [p.id, withFocus(p)]));
    const dealt = dealBackdrops(ads, byId, pool.map(withFocus));
    return ads.map((ad, i) => ({ ...ad, products: dealt[i] }));
  }

  /**
   * The spellings of a series whose address form is `slug` ("Re:Zero" and "Re: Zero" are both `re-zero`), that of the newest
   * product first: the order of `feed`, so the app names a series as the website's build does.
   */
  private async seriesNamed(slug: string) {
    const rows = await this.db.many<{ series: string; aliases: string[] | null }>(
      `select sp.series, s.aliases
         from public.storefront_products sp
         left join public.series s on lower(btrim(s.name)) = lower(btrim(sp.series))
        where sp.series is not null
        group by sp.series, s.id
        order by max(sp.created_at) desc, (array_agg(sp.id order by sp.created_at desc, sp.id))[1]`,
    );
    return rows
      .filter((r) => slugify(r.series) === slug)
      .map((r) => ({ name: r.series, japanese: japaneseName(r.series, r.aliases) }));
  }

  /**
   * Every product shoppers can see, including the longer fields list responses leave out (description, JAN code) and the full category
   * path. For search engines: the website's build turns it into the sitemap, a page per product, and the Google Shopping feed.
   */
  async feed() {
    return this.db.many<
      StorefrontProductRow & { category_path: string | null; series_aliases: string[] | null }
    >(
      `${CATEGORY_PATHS}
      -- the barcode: ours (product details) first, else the one Square holds on the variation (scanned or typed into Square)
      select p.*, coalesce(nullif(p.jan_code, ''), nullif(v.upc, '')) as jan_code, cp.path as category_path,
             s.aliases as series_aliases
      from public.storefront_products p
      left join cat_paths cp on cp.id = p.category_id
      left join public.catalog_variations v on v.square_variation_id = p.variation_id
      left join public.series s on lower(btrim(s.name)) = lower(btrim(p.series))
      order by p.created_at desc, p.id
      limit 10000`,
    );
  }

  /** One product by id, in any case: product links use the id in lower case (Netlify serves pages from lower-case paths). */
  async product(id: string): Promise<StorefrontProductRow | null> {
    return this.db.one<StorefrontProductRow>(
      'select * from public.storefront_products where id = $1 or lower(id) = lower($1) order by (id = $1) desc limit 1',
      [id],
    );
  }

  /** Products as shoppers see them while units are kept for someone (orders/item-holds.ts): the same list with ITEM_HOLDS off. */
  asShown<T extends PublicProduct>(products: T[]) {
    return withoutKept(this.db, products);
  }

  async inventory(variationIds: string[]) {
    const rows = await this.db.many<{ square_variation_id: string; quantity: number | null }>(
      'select square_variation_id, quantity from public.inventory_snapshots where square_variation_id = any($1::text[])',
      [variationIds.slice(0, 100)],
    );
    return Object.fromEntries(rows.map((r) => [r.square_variation_id, r.quantity]));
  }
}
