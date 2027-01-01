-- An order email that Resend could not take (an outage, no answer) now waits in email_queue too. idempotency_key is the key its first
-- try was sent with: every later try uses the same one, so an email whose answer was lost is not sent a second time.
alter table public.email_queue add column if not exists idempotency_key text;
