-- Gleamshelf sign-ups: asking for the download no longer needs agreeing to news (the owner's decision, 2026-12-04). The form's news box
-- is its own choice: `news` says whether the person ticked it, and `consent_text` keeps the words of that box only when they did.
-- Rows from before this kept the words of the old box, which covered the download and news together: they said yes to news.
-- `consented_at` stays the time of the latest sign-up from that address.

alter table public.gleamshelf_signups add column if not exists news boolean not null default false;
alter table public.gleamshelf_signups alter column consent_text drop not null;
update public.gleamshelf_signups set news = true where consent_text is not null and not news;

alter table public.gleamshelf_signups drop constraint if exists gleamshelf_signups_news_words;
alter table public.gleamshelf_signups add constraint gleamshelf_signups_news_words
  check (news = (consent_text is not null));
