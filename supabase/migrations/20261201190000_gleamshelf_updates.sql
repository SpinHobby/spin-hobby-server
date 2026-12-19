-- Updates for the Gleamshelf app on shops' computers (gleamshelf installer/mac: Gleamshelf.app asks here whether there is a newer
-- version). The app's code is not public, so the files sit in a private bucket and each shop asks with its own key, which the app
-- carries; the answer holds short-lived download links. A release is uploaded in parts of under 50 MB (the storage's file limit).

create table if not exists public.gleamshelf_update_keys (
  id uuid primary key default gen_random_uuid(),
  -- whose key it is, to know which to revoke
  shop text not null check (length(btrim(shop)) between 1 and 120),
  key_hash text not null unique,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create table if not exists public.gleamshelf_releases (
  -- the app's version, as `npm run pack:app` writes it: 2026.12.01.1803-1b63871 (sorts by time as text)
  tag text primary key check (tag ~ '^\d{4}\.\d{2}\.\d{2}\.\d{4}-[0-9a-f]{7,40}$'),
  -- the whole zip, which the app checks after joining the parts
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  size bigint not null check (size > 0),
  -- [{ "path": "<tag>/part-1", "sha256": "...", "size": n }, ...] in order
  parts jsonb not null,
  notes text not null default '' check (length(notes) <= 2000),
  created_at timestamptz not null default now(),
  -- set once every part is uploaded; only published releases are offered
  published_at timestamptz,
  -- taken back (a bad release): no longer offered, the one before it is
  withdrawn_at timestamptz
);
create index if not exists gleamshelf_releases_offered_idx on public.gleamshelf_releases (tag desc)
  where published_at is not null and withdrawn_at is null;

alter table public.gleamshelf_update_keys enable row level security;
alter table public.gleamshelf_releases enable row level security;
revoke all on public.gleamshelf_update_keys, public.gleamshelf_releases from anon, authenticated;
create policy "Service role manages Gleamshelf update keys" on public.gleamshelf_update_keys for all to service_role using (true) with check (true);
create policy "Service role manages Gleamshelf releases" on public.gleamshelf_releases for all to service_role using (true) with check (true);

-- private: nobody reads it without a signed link from the API
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('gleamshelf-releases', 'gleamshelf-releases', false, 52428800, array['application/octet-stream'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;
