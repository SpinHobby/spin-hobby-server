-- A found item kept for one of the shoppers who asked for it (item_requests), for the days staff chose. The email's link carries a
-- secret token; only its SHA-256 is kept here. A hold counts while it has not ended and its time has not passed (queries compare the
-- times, so no job ends it). Only used while the server's ITEM_HOLDS setting is on.
create table if not exists public.item_holds (
  id uuid primary key default gen_random_uuid(),
  -- one hold per request: answering again never makes a second
  request_id uuid not null unique references public.item_requests(id) on delete cascade,
  square_variation_id text not null,
  quantity integer not null default 1 check (quantity = 1),
  email text not null check (char_length(email) between 3 and 320),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  -- the latest checkout made with it: while that order holds the unit itself, the hold is not counted beside it
  order_id bigint references public.orders(id) on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  ended_at timestamptz,
  ended_reason text check (ended_reason in ('bought', 'expired', 'released')),
  check (expires_at > created_at),
  check ((ended_at is null) = (ended_reason is null))
);
create index if not exists item_holds_open_idx on public.item_holds (square_variation_id, expires_at) where ended_at is null;
create index if not exists item_holds_order_idx on public.item_holds (order_id) where order_id is not null;
alter table public.item_holds enable row level security;
revoke all on public.item_holds from anon, authenticated;
create policy "Service role manages item holds" on public.item_holds for all to service_role using (true) with check (true);
