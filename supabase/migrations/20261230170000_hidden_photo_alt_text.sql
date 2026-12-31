-- A Square photo taken off its product keeps its alt text (product_images has no row for it meanwhile), so it is described again when it is shown again.
alter table public.hidden_photos add column if not exists alt_text text;
