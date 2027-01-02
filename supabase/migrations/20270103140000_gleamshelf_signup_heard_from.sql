-- gleamshelf.com's sign-up form asks, optionally, how the person heard about Gleamshelf. The answer is one of the form's own words, or
-- null when they did not say (every sign-up before this). Only adds a nullable column: an API older than this keeps working and
-- leaves it null. Safe to run twice.
--
-- Rollback: alter table public.gleamshelf_signups drop column if exists heard_from;
alter table public.gleamshelf_signups add column if not exists heard_from text;
alter table public.gleamshelf_signups drop constraint if exists gleamshelf_signups_heard_from_check;
alter table public.gleamshelf_signups add constraint gleamshelf_signups_heard_from_check
  check (heard_from in ('search', 'friend', 'shop_or_event', 'social', 'marketplace_group', 'other'));
