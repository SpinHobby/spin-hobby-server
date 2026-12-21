-- Sale events (Admin > Sales): a percent off a chosen set of products, from `starts_at` up to `ends_at`. The server works out a
-- covered product's price whenever it is read or charged (src/modules/sales/sale-price.ts); nothing here or in Square changes a
-- product's own price, so a sale that ends (or is deleted) leaves every price as it was.
--
-- What a sale covers is `scope`: every product, a storefront menu section (`section`, e.g. 'figures'), a shop category and its
-- subcategories (`category_id`), a series (`series`, by name), or products picked by hand (`product_ids`). `exclude_preorders` and
-- `exclude_own_sale` leave out pre-orders and products that already have their own lower price.
-- A new table only: nothing existing is changed.
create table if not exists public.sale_events (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 80),
  percent_off integer not null check (percent_off between 1 and 90),
  scope text not null check (scope in ('all', 'section', 'category', 'series', 'products')),
  section text check (section is null or section ~ '^[a-z]{1,20}$'),
  category_id uuid references public.store_categories (id) on delete set null,
  series text check (series is null or length(series) between 1 and 200),
  product_ids text[] not null default '{}' check (cardinality(product_ids) <= 500),
  exclude_preorders boolean not null default true,
  exclude_own_sale boolean not null default true,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at)
);
-- the server reads the sales that have not ended yet
create index if not exists sale_events_ends_at_idx on public.sale_events (ends_at);

alter table public.sale_events enable row level security;
revoke all on public.sale_events from anon, authenticated;
