-- A shopper's private note on one wishlist product: one note per user per product. Read and written only through the API
-- (GET, POST and DELETE /notes), which answers each shopper with their own notes.
create table if not exists public.notes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  product_id text not null,
  body text not null check (char_length(body) between 1 and 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, product_id)
);

-- moving a product to Square moves its notes to the new id
create index if not exists notes_product_id_idx on public.notes (product_id);

-- only the API reaches this table, like the shop's other private tables
alter table public.notes enable row level security;
revoke all on public.notes from anon, authenticated;
