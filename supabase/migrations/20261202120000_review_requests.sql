-- "How is your order?": one email some days after an order shipped, asking for a review of what was in it. When it was sent is kept on
-- the order (never twice), and each order has its own token for the email's stop link, so a link stops that shopper and names no one.
alter table public.orders
  add column if not exists review_request_at timestamptz,
  add column if not exists review_token uuid not null default gen_random_uuid();
create unique index if not exists orders_review_token_idx on public.orders(review_token);
-- the orders still to ask about are found by when they shipped
create index if not exists orders_review_due_idx on public.orders(shipped_at)
  where status = 'shipped' and review_request_at is null;
