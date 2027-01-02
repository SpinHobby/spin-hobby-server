-- The finished transparent photo (the cut-out on its see-through square, with its shadow) as the photo computer made it, so the server does
-- not make it: where it is kept, beside the cut-out it was made from. Null when none was sent: the server then makes it, as before.
-- Only adds nullable columns: an API older than this keeps working. Safe to run twice.
--
-- Rollback: alter table public.product_imports drop column if exists transparent_url;
--           alter table public.photo_jobs drop column if exists transparent_url;
alter table public.product_imports add column if not exists transparent_url text;
alter table public.photo_jobs add column if not exists transparent_url text;
