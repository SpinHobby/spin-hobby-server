-- Two small things for the Gleamshelf app and its website.
--
-- 1. Weekly counts a shop's app sends when the shop owner has switched "Share weekly counts with Gleamshelf" on (it is off by
--    default). Counts only: never photos, titles, product names, prices or customer data. One row per shop key per week (the ISO
--    date of that week's Monday); a later report for the same week replaces the row.
-- 2. Sign-ups from gleamshelf.com's "Get the app" form: an email, the shop's name, what it sells, which computer it has, and the
--    consent the person ticked. One row per email address (signing up again replaces it). Nothing is emailed from here.

create table if not exists public.gleamshelf_usage_reports (
  key_id uuid not null references public.gleamshelf_update_keys (id) on delete cascade,
  -- the Monday that starts the week
  week date not null check (extract(isodow from week) = 1),
  app_version text not null check (app_version ~ '^[0-9A-Za-z.+-]{1,60}$'),
  listings integer not null check (listings between 0 and 50000),
  photos integer not null check (photos between 0 and 500000),
  drafts_sent integer not null check (drafts_sent between 0 and 50000),
  models integer not null check (models between 0 and 10000),
  -- null when the week made no listing
  median_seconds_per_listing integer check (median_seconds_per_listing between 0 and 86400),
  received_at timestamptz not null default now(),
  primary key (key_id, week)
);
create index if not exists gleamshelf_usage_reports_week_idx on public.gleamshelf_usage_reports (week desc);

create table if not exists public.gleamshelf_signups (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email) and length(email) <= 254),
  shop_name text not null check (length(btrim(shop_name)) between 1 and 120),
  sells text not null check (length(btrim(sells)) between 1 and 200),
  computer text not null check (computer in ('mac', 'windows', 'both')),
  -- the words of the box the person ticked, as the server had them when they signed up
  consent_text text not null check (length(consent_text) between 1 and 300),
  consented_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

alter table public.gleamshelf_usage_reports enable row level security;
alter table public.gleamshelf_signups enable row level security;
revoke all on public.gleamshelf_usage_reports, public.gleamshelf_signups from anon, authenticated;
create policy "Service role manages Gleamshelf usage reports" on public.gleamshelf_usage_reports for all to service_role using (true) with check (true);
create policy "Service role manages Gleamshelf sign-ups" on public.gleamshelf_signups for all to service_role using (true) with check (true);
