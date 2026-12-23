-- Shipping labels bought through EasyPost from Admin > Orders. One row per order (the primary key), so an order never has two labels:
--   quoted: prices were fetched and nothing is bought; fetching them again replaces the row's shipment and rates
--   buying: a purchase was asked for and its outcome is not known yet; only this same shipment may be asked for again, and EasyPost
--           sells a shipment's label once
--   bought: the label exists and was paid for; the row never changes again
create table if not exists public.order_shipping_labels (
  order_id bigint primary key references public.orders(id) on delete cascade,
  status text not null default 'quoted' check (status in ('quoted', 'buying', 'bought')),
  -- EasyPost's shipment, the parcel it was priced for ({ weightG, lengthCm, widthCm, heightCm }) and the rates it can be bought at
  shipment_id text not null unique,
  parcel jsonb not null,
  rates jsonb not null,
  -- the rate the owner confirmed; cost_cents becomes what EasyPost says it charged
  rate_id text,
  carrier text,
  service text,
  cost_cents integer check (cost_cents >= 0),
  attempted_at timestamptz,
  -- how many times it was asked for, so an old attempt that ends late can't undo a newer one
  attempts integer not null default 0,
  -- what was bought (empty when EasyPost's answer had none)
  tracking_number text,
  label_url text,
  bought_by uuid references public.profiles(id) on delete set null,
  bought_at timestamptz,
  created_at timestamptz not null default now(),
  check (status = 'quoted' or (rate_id is not null and carrier is not null and service is not null and cost_cents is not null and attempted_at is not null)),
  check ((status = 'bought') = (bought_at is not null))
);

alter table public.order_shipping_labels enable row level security;
revoke all on public.order_shipping_labels from anon, authenticated;
create policy "Service role manages order shipping labels" on public.order_shipping_labels for all to service_role using (true) with check (true);
