/**
 * The shape of one row in each main table, as the `pg` driver returns it (see the type parsers in
 * db.service.ts): bigint and numeric columns are numbers, timestamps are ISO strings, dates are
 * "YYYY-MM-DD" strings, jsonb is already parsed. Keep these in step with supabase/migrations.
 *
 * Use them as the type argument of a query, and `Pick` when a query selects only some columns:
 *
 *   const order = await this.db.one<Pick<OrderRow, 'id' | 'status'>>('select id, status from public.orders where id = $1', [id]);
 */

export type OrderStatus =
  'pending' | 'paid' | 'preorder_reserved' | 'fulfilled' | 'shipped' | 'cancelled' | 'refunded';
export type PaymentProvider = 'paypal' | 'square';
export type ShippingMethod = 'standard' | 'express';
import type { PhotoSide } from '../common/photo-side.js';
import type { AppRole } from '../modules/auth/roles.js';
export type { AppRole };
export type ProductAvailability = 'auto' | 'preorder' | 'backorder' | 'hidden';

/**
 * A postal address as stored (jsonb) on an order: whatever the checkout form sent. The `name` and `address`
 * objects are an older shape that early orders still use.
 */
export interface AddressJson {
  firstName?: string;
  lastName?: string;
  address1?: string;
  address2?: string;
  city?: string;
  province?: string;
  postalCode?: string;
  country?: string;
  phone?: string;
  name?: { first?: string; last?: string };
  address?: { primary?: string; secondary?: string };
}

export interface ProfileRow {
  id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  avatar_url: string | null;
  role: AppRole;
  square_customer_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface OrderRow {
  id: number;
  user_id: string | null;
  status: OrderStatus;
  provider: PaymentProvider;
  provider_payment_id: string | null;
  square_order_id: string | null;
  receipt_url: string | null;
  provider_metadata: Record<string, unknown>;
  subtotal_cents: number;
  /** What a discount code took off the goods; total = subtotal - discount + shipping + tax. */
  discount_code: string | null;
  discount_cents: number;
  /** Not a column: the code gave free shipping (discounts/free-shipping-code.ts), where a query asks for it. */
  free_shipping_code?: boolean;
  shipping_cents: number;
  tax_cents: number;
  total_cents: number;
  currency: 'CAD';
  shipping_method: ShippingMethod;
  tracking_number: string | null;
  carrier: string | null;
  shipped_at: string | null;
  /** When the payment was confirmed (not the same as updated_at, which also moves on shipping and refunds). */
  paid_at: string | null;
  billing_email: string;
  billing_address: AddressJson;
  shipping_address: AddressJson;
  created_at: string;
  updated_at: string;
  /** The courier option chosen at checkout (live rates); null on older orders and flat-price ones. */
  shipping_carrier?: string | null;
  shipping_service?: string | null;
  shipping_days?: number | null;
}

export interface OrderItemRow {
  id: number;
  order_id: number;
  square_item_id: string;
  square_variation_id: string;
  name: string;
  image_url: string | null;
  unit_price_cents: number;
  quantity: number;
  is_preorder: boolean;
  created_at: string;
}

/** Where a hand-entered product went when it was moved into Square (its own row is deleted). Past orders keep the old ids. */
export interface MovedProductRow {
  old_item_id: string;
  old_variation_id: string;
  square_item_id: string;
  square_variation_id: string;
  /** False when the shop kept no count for it as it moved. */
  stock_tracked: boolean;
  moved_at: string;
}

export interface OrderEventRow {
  id: number;
  order_id: number;
  actor_id: string | null;
  event_type: string;
  data: Record<string, unknown>;
  created_at: string;
}

/** An order with its line items attached as JSON (see ITEMS_AS_JSON in modules/orders/order-sql.ts). */
export type OrderWithItems = OrderRow & { order_items: OrderItemRow[] };
/** ...and its history too (EVENTS_AS_JSON). */
export type OrderWithDetails = OrderWithItems & { order_events: OrderEventRow[] };

export interface CatalogProductRow {
  square_item_id: string;
  name: string;
  description: string | null;
  category: string | null;
  category_ids: string[];
  default_variation_id: string | null;
  is_active: boolean;
  is_visible: boolean;
  /** `square` for items synced from Square, `manual` for items staff created in the admin. */
  source: 'square' | 'manual';
  /** Set on a hand-entered product that was moved into Square: the id of its Square replacement. */
  replaced_by: string | null;
  square_updated_at: string | null;
  /** When the item was created in Square (our `created_at` is when we first saw it). */
  square_created_at: string | null;
  synced_at: string;
  created_at: string;
  updated_at: string;
}

export interface CatalogVariationRow {
  square_variation_id: string;
  square_item_id: string;
  name: string | null;
  sku: string | null;
  /** The barcode (UPC / EAN / JAN) Square holds on the variation. */
  upc: string | null;
  price_cents: number;
  currency: 'CAD';
  is_sellable: boolean;
  square_updated_at: string | null;
  synced_at: string;
  created_at: string;
  updated_at: string;
}

export interface ProductMetadataRow {
  square_item_id: string;
  availability: ProductAvailability;
  release_month: string | null;
  order_by_date: string | null;
  series: string | null;
  /** The entry in the `series` list this product belongs to; null when it has none. */
  series_id: string | null;
  character: string | null;
  manufacturer: string | null;
  /** The product line ("Relax Time", "Luminasta"): the range the maker sells it in. */
  product_line?: string | null;
  /** What kind of product it is ("Prize Figure", "Plush", "Keychain"). */
  product_type?: string | null;
  /** The version its box names ("Flower Dress", "SUMMER ver."). */
  product_version?: string | null;
  /** The item's condition and its box's (modules/catalog/product-condition.ts); null: not said. */
  condition?: string | null;
  box_condition?: string | null;
  /** The photos show the very box the buyer gets. Only staff say so: it is a promise to the buyer. */
  photos_show_box?: boolean;
  jan_code: string | null;
  compare_at_cents: number | null;
  max_per_customer: number | null;
  deposit_cents: number | null;
  is_featured: boolean;
  sort_order: number;
  category_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProductImageRow {
  id: string;
  square_item_id: string;
  square_image_id: string | null;
  image_url: string;
  alt_text: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface InventorySnapshotRow {
  square_variation_id: string;
  /** null when Square does not track a count for the variation. */
  quantity: number | null;
  square_updated_at: string | null;
  synced_at: string;
  updated_at: string;
}

/** A product's 3D model as the `storefront_products` view gives it: the file's address, never the file. */
export interface StorefrontModel {
  url: string;
  kind: 'box' | 'scan' | 'ai';
  /** The sentence shown with the model, saying what it is. */
  label: string;
  /** The item's real height; null when not known. */
  heightMm: number | null;
  posterUrl: string | null;
}

/** A product's 3D model, set by staff (`product_models`). */
export interface ProductModelRow {
  square_item_id: string;
  model_url: string;
  kind: 'box' | 'scan' | 'ai';
  label: string;
  height_mm: number | null;
  poster_url: string | null;
  hidden: boolean;
  created_at: string;
  updated_at: string;
}

/** A saved product list (`product_lists`): a catalogue for a consignment partner. */
export interface ProductListRow {
  id: string;
  name: string;
  /** The partner the list is for ("Oomomo Calgary"); '' when not set. */
  partner: string;
  /** The partner's cost as a share of the selling price, in percent (65 = 65%). */
  share_percent: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** One variation picked for a saved product list, in list order. */
export interface ProductListItemRow {
  list_id: string;
  variation_id: string;
  position: number;
}

/** A row of the `storefront_products` view: what the public shop shows for one catalog item. */
export interface StorefrontProductRow {
  id: string;
  variation_id: string | null;
  name: string;
  series: string | null;
  character: string | null;
  category: string | null;
  category_id: string | null;
  description: string | null;
  jan_code: string | null;
  images: string[];
  /** Which of `images` are transparent cut-outs (shown on the shop background). */
  cutout_images?: string[];
  /** Moved or zoomed photos, by address: the point kept in view (x, y in %) and the zoom (photo_frames). */
  photo_frames?: Record<string, { x: number; y: number; zoom: number }>;
  /** What a photo shows, in words, by address (product_images.alt_text); photos without one are left out. */
  image_alts?: Record<string, string>;
  /** The maker (brand), for search engines. */
  manufacturer?: string | null;
  /** The product line ("Relax Time", "Luminasta"). */
  product_line?: string | null;
  /** What kind of product it is ("Prize Figure", "Plush", "Keychain"). */
  product_type?: string | null;
  /** The version its box names ("Flower Dress", "SUMMER ver."). */
  product_version?: string | null;
  /** The item's condition and its box's (modules/catalog/product-condition.ts); null: not said. */
  condition?: string | null;
  box_condition?: string | null;
  /** The photos show the very box the buyer gets. Only staff say so: it is a promise to the buyer. */
  photos_show_box?: boolean;
  /** Its 3D model, when it has one that is not hidden (product_models; built by the view with these camelCase keys). */
  model?: StorefrontModel | null;
  price_cents: number;
  compare_at_cents: number | null;
  currency: string;
  /** `in`, `low`, `out`, `pre` or `closed` (see public.product_status). */
  status: string;
  stock_count: number | null;
  release_month: string | null;
  order_by_date: string | null;
  rank: number | null;
  max_per_customer: number | null;
  is_featured: boolean;
  sort_order: number;
  source: 'square' | 'manual';
  created_at: string;
  updated_at: string;
}

export interface HeroSlideRow {
  id: string;
  headline: string;
  subheading: string | null;
  image_url: string | null;
  link_url: string | null;
  /** The small tag above the headline ("Pre-orders"). */
  label: string | null;
  button_text: string | null;
  /** The ad shows from here to there; null is "no limit" on that side. */
  starts_at: string | null;
  ends_at: string | null;
  /** The event the ad waits for (store_events; the event may be gone); null is an ad tied to none. */
  event_id: string | null;
  /** What shows behind the words: product photos, the one photo in `image_url`, or the products in `product_ids`. */
  backdrop: 'products' | 'photo' | 'chosen';
  /** The point the photo in `image_url` is framed on (%), and how far in; null is its middle. */
  photo_focus: { x: number; y: number; zoom: number } | null;
  product_ids: string[];
  sort_order: number;
  is_visible: boolean;
  created_at: string;
  updated_at: string;
}

export interface StoreEventRow {
  id: string;
  name: string;
  /** The building it is held in ("Genesis Centre"). */
  venue: string | null;
  city: string | null;
  /** The event's own website (https). */
  link: string | null;
  start_date: string | null;
  end_date: string | null;
  booth_info: string | null;
  /** Staff marked the event as certain: a banner ad tied to it may show. */
  is_confirmed: boolean;
  is_visible: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface BoothPhotoRow {
  id: string;
  image_url: string;
  caption: string | null;
  event_name: string | null;
  is_visible: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface GlossaryTermRow {
  id: string;
  term: string;
  meaning: string;
  created_at: string;
  updated_at: string;
}

export interface TaxRateRow {
  country: 'CA' | 'US';
  province: string;
  /** A fraction, e.g. 0.05 for 5%. */
  rate: number;
  enabled: boolean;
  updated_at: string;
}

export interface StoreSettingsRow {
  payment_provider: PaymentProvider;
  shipping_standard_cents: number;
  shipping_express_cents: number;
  free_shipping_threshold_cents: number;
  low_stock_threshold: number;
  fx_cad_usd: number;
  handling_days_min: number;
  handling_days_max: number;
  maintenance_mode: boolean;
  maintenance_message: string | null;
  /** The storefront's Shop playlist (a YouTube playlist id); null hides it. */
  music_playlist_id: string | null;
  /** Where parcels leave from, for live courier rates (shipping-rates.service.ts); no postal code means flat prices. */
  ship_from_postal: string | null;
  ship_from_city: string | null;
  ship_from_province: string | null;
  /** The default packed size of one item (grams, cm), used when neither the product nor its category says. */
  parcel_weight_g: number;
  parcel_length_cm: number;
  parcel_width_cm: number;
  parcel_height_cm: number;
  /** What the box and padding add to every order (grams). */
  packaging_weight_g: number;
  /** The storefront layout (Admin > Homepage > Page layout); null is the default. Read it through storefrontLayout(). */
  storefront_layout: unknown;
  /** The storefront's look (Admin > Homepage > Theme). Read it through storefrontTheme(). */
  storefront_theme: string;
  /** The longest side product photos are kept at; null until the owner chooses. Read it through StoreService.photoSide(). */
  photo_max_side: PhotoSide | null;
  updated_at: string;
}

export interface ProductReviewRow {
  id: string;
  square_item_id: string;
  order_id: number;
  user_id: string | null;
  author_name: string;
  rating: number;
  title: string | null;
  body: string;
  status: 'pending' | 'approved' | 'rejected';
  reply: string | null;
  created_at: string;
  reviewed_at: string | null;
}

/** public.search_misses: a shop search that found nothing (folded words only), and how often it came up. */
export interface SearchMissRow {
  query: string;
  times: number;
  first_at: Date;
  last_at: Date;
}

/** public.search_synonyms: names shoppers use for the same thing, edited in Admin > Search. */
export interface SearchSynonymRow {
  id: string;
  kind: 'type' | 'series' | 'maker' | 'other';
  terms: string[];
  created_at: Date;
  updated_at: Date;
}
