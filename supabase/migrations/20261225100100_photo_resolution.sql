-- How big the shop keeps its product photos (Admin > Settings > Photo size): the longest side in pixels. A photo is never enlarged to
-- reach it. Null until the owner chooses: the admin then uploads at the sizes it used before there was a setting, because bigger photos
-- need more of the server's memory.
alter table public.store_settings add column if not exists photo_max_side integer
  check (photo_max_side in (2048, 3072, 4096));
