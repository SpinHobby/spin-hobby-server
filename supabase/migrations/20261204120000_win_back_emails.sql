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
alter table public.win_back_emails enable row level security;
revoke all on public.win_back_emails from anon, authenticated;
