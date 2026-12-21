-- Booth photos: pictures of the shop's table at conventions. The owner uploads them in Admin and a public page shows the visible ones in
-- the owner's order. Only the address of the uploaded photo is kept here. Safe to run twice.
--
-- Rollback:
--   drop table if exists public.booth_photos;
create table if not exists public.booth_photos (
  id uuid primary key default gen_random_uuid(),
  image_url text not null check (length(image_url) between 1 and 1000),
  caption text check (caption is null or length(caption) <= 120),
  event_name text check (event_name is null or length(event_name) <= 80),
  is_visible boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.booth_photos enable row level security;
revoke all on public.booth_photos from anon, authenticated;
drop policy if exists "Service role manages booth photos" on public.booth_photos;
create policy "Service role manages booth photos" on public.booth_photos for all to service_role using (true) with check (true);
drop trigger if exists booth_photos_set_updated_at on public.booth_photos;
create trigger booth_photos_set_updated_at before update on public.booth_photos
  for each row execute procedure public.set_updated_at();
