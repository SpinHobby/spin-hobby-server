-- A product's 3D model: the web address of its model file (a .glb), what kind of model it is, the sentence shown with it, and the item's real
-- height when it is known (the size a shopper sees it at in AR; null when not known: then no AR is offered). Where the files are kept is not
-- decided yet, so the shop stores only the address: it never holds or fetches the file. Staff set one per product; a hidden one stays stored
-- but is not shown. Kept by product, apart from product_images, which the Square sync writes again on every change.
create table if not exists public.product_models (
  square_item_id text primary key,
  model_url text not null check (length(model_url) between 1 and 2000),
  kind text not null check (kind in ('box', 'scan', 'ai')),
  label text not null check (length(label) between 10 and 300),
  height_mm integer check (height_mm is null or height_mm between 5 and 3000),
  poster_url text check (poster_url is null or length(poster_url) between 1 and 2000),
  hidden boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.product_models enable row level security;
revoke all on public.product_models from anon, authenticated;
create policy "Service role manages product models" on public.product_models for all to service_role using (true) with check (true);
create trigger product_models_set_updated_at before update on public.product_models
  for each row execute procedure public.set_updated_at();

-- The shop's products carry their model (same columns as before, the model added at the end): { url, kind, label, heightMm, posterUrl },
-- or null for a product without one or with a hidden one.
create or replace view public.storefront_products
with (security_invoker = true)
as
select
  p.square_item_id as id,
  v.square_variation_id as variation_id,
  p.name,
  coalesce(sc.name, p.category) as category,
  p.description,
  coalesce(m.series, null) as series,
  coalesce(m.character, null) as character,
  coalesce(m.jan_code, null) as jan_code,
  v.price_cents,
  v.currency,
  m.compare_at_cents,
  public.product_status(coalesce(m.availability, 'auto'), m.order_by_date, i.quantity, s.low_stock_threshold) as status,
  i.quantity as stock_count,
  m.release_month,
  m.order_by_date,
  stats.rank,
  m.max_per_customer,
  coalesce(m.is_featured, false) as is_featured,
  coalesce(m.sort_order, 0) as sort_order,
  coalesce(images.images, array[]::text[]) as images,
  coalesce(p.square_created_at, p.created_at) as created_at,
  p.updated_at,
  p.source,
  m.category_id,
  coalesce(images.cutout_images, array[]::text[]) as cutout_images,
  m.manufacturer,
  coalesce(frames.photo_frames, '{}'::jsonb) as photo_frames,
  m.product_line,
  m.product_type,
  m.product_version,
  -- the product's 3D model, when it has one the shop shows (hidden ones are left out): what the file is and how tall the item really is
  case when pm.square_item_id is null then null
       else jsonb_build_object('url', pm.model_url, 'kind', pm.kind, 'label', pm.label, 'heightMm', pm.height_mm, 'posterUrl', pm.poster_url)
  end as model
from public.catalog_products p
join public.catalog_variations v
  on v.square_variation_id = p.default_variation_id and v.is_sellable
left join public.product_metadata m on m.square_item_id = p.square_item_id
left join public.store_categories sc on sc.id = m.category_id
left join public.inventory_snapshots i on i.square_variation_id = v.square_variation_id
left join public.sales_stats stats on stats.square_item_id = p.square_item_id
cross join public.store_settings s
left join lateral (
  select array_agg(pi.image_url order by pi.sort_order) as images,
         array_agg(pi.image_url order by pi.sort_order) filter (where c.transparent) as cutout_images
  from public.product_images pi
  -- a Square photo is known by its Square id; a photo the shop keeps alone (a product added by hand) by its address
  left join public.product_cutouts c on c.image_id = coalesce(pi.square_image_id, pi.image_url)
  where pi.square_item_id = p.square_item_id
    -- photos an admin keeps in Square (the till, eBay) but not on the website
    and not exists (
      select 1 from public.website_hidden_photos w
       where w.square_item_id = pi.square_item_id and w.image_id = coalesce(pi.square_image_id, pi.image_url)
    )
) images on true
left join lateral (
  select jsonb_object_agg(f.image_url, jsonb_build_object('x', f.x, 'y', f.y, 'zoom', f.zoom)) as photo_frames
  from public.photo_frames f
  where f.square_item_id = p.square_item_id
) frames on true
left join public.product_models pm on pm.square_item_id = p.square_item_id and not pm.hidden
where p.is_active and p.is_visible and coalesce(m.availability, 'auto') <> 'hidden';
