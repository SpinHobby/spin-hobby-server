-- How big the shop keeps its product photos (Admin > Settings > Photo size): the longest side in pixels. A photo is never enlarged to
-- reach it. 3072 is what the server kept before there was a setting.
alter table public.store_settings add column if not exists photo_max_side integer not null default 3072
  check (photo_max_side in (2048, 3072, 4096));
