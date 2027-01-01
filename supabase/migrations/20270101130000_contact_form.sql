-- The website's contact form. A message that waits in the queue (Resend's limit reached) keeps the shopper's address as its Reply-To, and
-- the messages of a day are counted apart from the other emails, for their own daily limit (CONTACT_DAILY_LIMIT).
alter table public.email_queue add column if not exists reply_to text;
alter table public.email_usage add column if not exists contact integer not null default 0;
