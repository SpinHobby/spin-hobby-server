-- A pre-order takes orders until the end of its order-by day in shop time (Calgary).
--
-- The admin types the order-by day as a plain day and product_metadata.order_by_date (timestamptz) keeps it as 00:00 UTC on
-- that day, so the day is the stored moment's date in UTC. product_status compared that moment with now(), so a pre-order
-- showed "closed" from 6 p.m. Calgary time on the evening BEFORE the day printed. It now closes at the next midnight in
-- Calgary after the day, the same moment as the API's src/common/order-by.ts.
--
-- Calgary is at UTC-6 all year from 2026-03-08 (the API's src/common/shop-time.ts), whatever time-zone data this database
-- carries; before that, the database's own data for America/Edmonton is used, as in the API's shopInstantSql.
--
-- Additive and safe to run twice: it replaces one function with the same arguments and result and adds one; no row changes.

create or replace function public.order_by_closes_at(order_by_date timestamptz)
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select case
    when order_by_date is null then null
    when ((order_by_date at time zone 'UTC')::date + 1)::timestamp >= timestamp '2026-03-08 03:00:00'
      then ((order_by_date at time zone 'UTC')::date + 1)::timestamp at time zone interval '-06:00'
    else ((order_by_date at time zone 'UTC')::date + 1)::timestamp at time zone 'America/Edmonton'
  end;
$$;

create or replace function public.product_status(
  availability public.product_availability,
  order_by_date timestamptz,
  quantity integer,
  low_stock_threshold integer
)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when availability = 'hidden' then 'hidden'
    when availability in ('preorder', 'backorder') and order_by_date is not null
      and now() >= public.order_by_closes_at(order_by_date) then 'closed'
    when availability in ('preorder', 'backorder') then 'pre'
    when quantity is null then 'in'
    when quantity <= 0 then 'out'
    when quantity <= low_stock_threshold then 'low'
    else 'in'
  end;
$$;
