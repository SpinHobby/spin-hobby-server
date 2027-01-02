-- Where each hand-entered product went when it was moved into Square. Its own row is deleted after the move, while its past orders
-- keep the old ids: a refund that puts an item back on sale finds the Square product through this table (OrderRefundsService).
-- No foreign keys: the old product is gone, and Square may drop the new one.
create table if not exists public.moved_products (
  old_item_id text primary key,
  old_variation_id text not null,
  square_item_id text not null,
  square_variation_id text not null,
  -- false: the shop kept no count for it when it moved, so Square keeps none either and no unit is ever put back
  stock_tracked boolean not null default true,
  moved_at timestamptz not null default now()
);

-- only the API reaches this table, like the shop's other private tables
alter table public.moved_products enable row level security;
revoke all on public.moved_products from anon, authenticated;

-- Products moved before this table: the admin log has both ids, and a hand-entered product's one variation was named after it.
-- The log does not say whether the shop kept a count, so one Square does not count (an empty quantity here) is taken as not tracked.
insert into public.moved_products (old_item_id, old_variation_id, square_item_id, square_variation_id, stock_tracked, moved_at)
select distinct on (l.target) l.target, l.target || '-v', p.square_item_id, p.default_variation_id,
       not exists (select 1 from public.inventory_snapshots s
                    where s.square_variation_id = p.default_variation_id and s.quantity is null),
       l.created_at
  from public.admin_logs l
  join public.catalog_products p on p.square_item_id = l.data ->> 'squareId' and p.default_variation_id is not null
 where l.action = 'product.moved_to_square'
 order by l.target, l.created_at desc
on conflict (old_item_id) do nothing;
