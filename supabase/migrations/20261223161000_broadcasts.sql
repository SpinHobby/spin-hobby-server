-- "Send news" (Admin > Send news, owner only): an email the owner writes to the shop's confirmed email list. Two new tables; nothing
-- existing is changed.
--
-- `broadcasts` is the email itself. `tested_at` is when these exact words and products were last sent to the owner as a test; a change
-- clears it, and nothing goes to the list without it. The words and products are fixed once it has started.
create table if not exists public.broadcasts (
  id uuid primary key default gen_random_uuid(),
  subject text not null check (length(btrim(subject)) between 1 and 150),
  body text not null check (length(btrim(body)) between 1 and 5000),
  product_ids text[] not null default '{}' check (cardinality(product_ids) <= 12),
  status text not null default 'draft' check (status in ('draft', 'sending', 'stopped', 'sent')),
  stop_reason text,
  tested_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Who a broadcast goes to, written when the owner confirms: both the queue and the record of who was sent what. One row per address
-- (the primary key), and a row leaves `waiting` before its email is sent, so nobody is sent the same broadcast twice.
create table if not exists public.broadcast_recipients (
  broadcast_id uuid not null references public.broadcasts (id) on delete cascade,
  email text not null check (email = lower(email)),
  status text not null default 'waiting' check (status in ('waiting', 'claimed', 'sent', 'skipped', 'failed')),
  detail text,
  claimed_at timestamptz,
  sent_at timestamptz,
  primary key (broadcast_id, email)
);
-- each round looks only at what is not settled yet
create index if not exists broadcast_recipients_open_idx on public.broadcast_recipients (broadcast_id)
  where status in ('waiting', 'claimed');

alter table public.broadcasts enable row level security;
alter table public.broadcast_recipients enable row level security;
revoke all on public.broadcasts, public.broadcast_recipients from anon, authenticated;
