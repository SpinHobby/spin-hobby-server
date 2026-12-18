-- A shopper's private note on one wishlist product: one note per user per product.
create table if not exists public.notes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  product_id text not null,
  body text not null check (char_length(body) between 1 and 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, product_id)
);

-- "View notes" for one product, and listing a user's notes
create index if not exists notes_product_id_idx on public.notes (product_id);
