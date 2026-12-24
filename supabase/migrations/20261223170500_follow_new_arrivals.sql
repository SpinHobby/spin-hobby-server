-- "Email me when something new arrives from Good Smile Company / with Hatsune Miku": news of newly listed products in stock, from a maker
-- or character a shopper asked about. Kept apart from public.follows on purpose: those shoppers agreed to pre-order news only, and
-- nothing here reads or changes them.

-- One row per address that follows something: when it last got the email (at most one a day), and the secret in the link that stops
-- all of them. It outlives the last follow by a day, so stopping and asking again cannot bring a second email the same day.
create table if not exists public.arrival_followers (
  email text primary key check (email = lower(email)),
  token uuid not null unique default gen_random_uuid(),
  last_sent_at timestamptz
);

-- What each address asked about. `token` stops this one; `created_at` is when they (last) said yes, and only what arrives later is sent.
create table if not exists public.arrival_follows (
  id bigint generated always as identity primary key,
  email text not null references public.arrival_followers(email) on delete cascade,
  kind text not null check (kind in ('maker', 'character')),
  name text not null check (length(name) between 1 and 120),
  token uuid not null unique default gen_random_uuid(),
  created_at timestamptz not null default now()
);
create unique index if not exists arrival_follows_one_idx on public.arrival_follows (email, kind, lower(name));

-- Every product already seen, so each is news once. `is_news` is false for what was there on the first round, and for a product listed
-- long before it was first seen in stock.
create table if not exists public.arrivals_seen (
  square_item_id text primary key,
  seen_at timestamptz not null default now(),
  is_news boolean not null
);

alter table public.arrival_followers enable row level security;
alter table public.arrival_follows enable row level security;
alter table public.arrivals_seen enable row level security;
revoke all on public.arrival_followers, public.arrival_follows, public.arrivals_seen from anon, authenticated;
