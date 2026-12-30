-- Refunds and restocks that add up. Each refund of an order is one row here, written (pending) before the payment provider is
-- asked and completed once it said yes, so the amount still refundable is always the order total minus what was really refunded,
-- and the provider's idempotency key comes from the refund's own number (spin-hobby-refund-{order}-n{seq}), never from its amount.
-- orders.restocked_at marks that a refunded or cancelled order's items went back on sale, so that happens at most once.
--
-- Additive only. Existing refunds (until now only 'refunded' order events) are copied in as completed rows: one per order and
-- distinct amount, because the old idempotency key was built from the amount, so a repeated amount was refunded by the provider
-- only once even when the shop recorded it twice. No existing row changes.

create table if not exists public.order_refunds (
  id bigint generated always as identity primary key,
  order_id bigint not null references public.orders(id) on delete cascade,
  seq integer not null check (seq > 0),
  amount_cents integer not null check (amount_cents > 0),
  -- pending: reserved, the provider's answer not known yet (it still counts against the remainder); failed: the provider said no
  status text not null default 'pending' check (status in ('pending', 'completed', 'failed')),
  -- whether staff asked for the items to go back on sale with this refund
  restock boolean not null default false,
  -- set when this refund cancelled the order (the admin's Cancel order)
  cancel boolean not null default false,
  -- the admin's own key for one press of the button, so a repeated request returns the first one's result
  request_key text check (request_key is null or length(request_key) between 8 and 100),
  actor_id uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (order_id, seq),
  unique (order_id, request_key)
);

alter table public.orders add column if not exists restocked_at timestamptz;

insert into public.order_refunds (order_id, seq, amount_cents, status, created_at, completed_at)
select order_id, row_number() over (partition by order_id order by first_at)::int, amount_cents, 'completed', first_at, first_at
  from (
    select e.order_id, (e.data ->> 'amount_cents')::int as amount_cents, min(e.created_at) as first_at
      from public.order_events e
     where e.event_type = 'refunded'
       and jsonb_typeof(e.data -> 'amount_cents') = 'number'
       and (e.data ->> 'amount_cents')::numeric between 1 and 2147483647
     group by e.order_id, (e.data ->> 'amount_cents')::int
  ) legacy
 where not exists (select 1 from public.order_refunds r where r.order_id = legacy.order_id);

alter table public.order_refunds enable row level security;
revoke all on public.order_refunds from anon, authenticated;
create policy "Service role manages order refunds" on public.order_refunds for all to service_role using (true) with check (true);
