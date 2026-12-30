-- A banner ad's own photo can be framed on a point the owner marks (Admin > Homepage), as product photos are (photo_focus):
-- {"x", "y"} is the point kept in view (0-100 % across and down the photo) and "zoom" how far in (1 = none, up to 3).
-- Null: the photo is cropped on its middle. The API checks the numbers, and clears the point when the ad's photo changes.
alter table public.hero_slides
  add column photo_focus jsonb check (jsonb_typeof(photo_focus) = 'object');
