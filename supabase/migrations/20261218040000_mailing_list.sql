-- The shop's email list ("New arrivals and sales by email", the website's footer). Double opt-in, as Canada's anti-spam law (CASL)
-- expects: asking to join makes a `pending` row and emails a link; only that link makes it `confirmed`. One row per address: asking
-- again updates it, never adds a second. Each row keeps the record of consent: when (`requested_at`, `confirmed_at`), where the form
-- was shown (`source`) and the exact words next to the button (`consent_version`, `consent_text`).
--
-- `confirm_hash` is the SHA-256 of the secret in the latest confirmation link (the link itself is never stored), valid until
-- `confirm_expires_at` and cleared once used. `stop_token` is the secret in every email's unsubscribe link; it never changes, so an
-- old email's link still works. Unsubscribing keeps the row (`unsubscribed`, with the time): joining again starts a new `pending`.
-- A new table only: nothing existing is changed.
create table if not exists public.mailing_list (
  id bigint generated always as identity primary key,
  email text not null unique check (email = lower(email) and length(email) between 3 and 254),
  first_name text check (first_name is null or length(first_name) between 1 and 60),
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'unsubscribed')),
  source text not null check (source ~ '^[a-z0-9-]{1,40}$'),
  consent_version text not null check (length(consent_version) between 1 and 40),
  consent_text text not null check (length(consent_text) between 1 and 600),
  requested_at timestamptz not null default now(),
  confirm_hash text,
  confirm_expires_at timestamptz,
  confirmed_at timestamptz,
  unsubscribed_at timestamptz,
  stop_token uuid not null unique default gen_random_uuid()
);
create unique index if not exists mailing_list_confirm_idx on public.mailing_list (confirm_hash) where confirm_hash is not null;
create index if not exists mailing_list_status_idx on public.mailing_list (status, source);

alter table public.mailing_list enable row level security;
revoke all on public.mailing_list from anon, authenticated;
