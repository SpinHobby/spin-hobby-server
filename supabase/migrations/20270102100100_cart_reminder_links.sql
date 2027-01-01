-- Each cart reminder sent: who got it, when, and the secret in its links. It holds the limits on reminders (one a week to an address, so
-- many a day from the whole shop) and lets a reminder's stop link go on working after the saved cart is gone. Never the cart itself.
create table if not exists public.cart_reminder_links (
  token uuid primary key,
  email text not null check (email = lower(email)),
  sent_at timestamptz not null default now()
);
create index if not exists cart_reminder_links_email_idx on public.cart_reminder_links (email, sent_at);
create index if not exists cart_reminder_links_sent_idx on public.cart_reminder_links (sent_at);
alter table public.cart_reminder_links enable row level security;
revoke all on public.cart_reminder_links from anon, authenticated;

-- the reminders already sent whose cart is still saved
insert into public.cart_reminder_links (token, email, sent_at)
select token, email, reminded_at from public.cart_reminders where reminded_at is not null
on conflict do nothing;
