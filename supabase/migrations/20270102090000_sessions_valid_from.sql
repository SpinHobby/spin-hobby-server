-- When Google or Discord first confirms an account that was made with a password, its earlier sessions end: password sessions started
-- before this moment are no longer accepted. Empty for every other account.
alter table public.profiles add column if not exists sessions_valid_from timestamptz;
