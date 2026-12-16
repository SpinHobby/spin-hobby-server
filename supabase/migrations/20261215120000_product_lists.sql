-- Product lists: catalogues staff send to consignment partners ("Oomomo Calgary"). A saved list keeps only which variations
-- were picked and in what order, with the partner's name and share; prices, stock, SKUs and barcodes are always read live
-- when the list is opened or exported. Not tied to catalog_variations by a foreign key: the Square sync writes variations
-- again on every change, and a variation that is gone is reported when the list is opened rather than silently dropped.

create table if not exists public.product_lists (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 80),
  partner text not null default '' check (length(partner) <= 80),
  -- the partner's cost as a share of the selling price, in percent
  share_percent numeric(5,2) not null default 65 check (share_percent > 0 and share_percent <= 100),
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger product_lists_set_updated_at before update on public.product_lists
  for each row execute procedure public.set_updated_at();

create table if not exists public.product_list_items (
  list_id uuid not null references public.product_lists(id) on delete cascade,
  variation_id text not null check (length(variation_id) between 1 and 200),
  position integer not null,
  primary key (list_id, variation_id)
);

alter table public.product_lists enable row level security;
alter table public.product_list_items enable row level security;
revoke all on public.product_lists from anon, authenticated;
revoke all on public.product_list_items from anon, authenticated;
create policy "Service role manages product lists" on public.product_lists for all to service_role using (true) with check (true);
create policy "Service role manages product list items" on public.product_list_items for all to service_role using (true) with check (true);
