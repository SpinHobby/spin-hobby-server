-- "New since your last order": one email to a shopper whose last order was a while ago, showing what came in since then and is in
-- stock. One row per email sent (never more than one a year per address), each with its own token for the email's stop link, so a
-- link stops that shopper and names no one.
create table if not exists public.win_back_emails (
  id bigint generated always as identity primary key,
  email text not null check (email = lower(email)),
  token uuid not null default gen_random_uuid(),
  last_order_id bigint,
  sent_at timestamptz not null default now()
);
create unique index if not exists win_back_emails_token_idx on public.win_back_emails(token);
create index if not exists win_back_emails_email_idx on public.win_back_emails(email, sent_at desc);
-- each round finds a shopper's other orders by address
create index if not exists orders_billing_email_idx on public.orders(billing_email);
alter table public.win_back_emails enable row level security;

-- Addresses that used any stop link (cart reminder, review request, win-back). Unlike email_opt_outs, which ticking the cart-reminder
-- box at checkout clears (a new yes to cart reminders), nothing clears this: it keeps marketing email (the win-back email) off for
-- good, for that address and the same customer's other addresses. Starts with everyone who has said stop so far.
create table if not exists public.marketing_stops (
  email text primary key check (email = lower(email)),
  stopped_at timestamptz not null default now()
);
insert into public.marketing_stops (email, stopped_at)
select email, created_at from public.email_opt_outs
on conflict do nothing;
alter table public.marketing_stops enable row level security;

revoke all on public.win_back_emails, public.marketing_stops from anon, authenticated;
