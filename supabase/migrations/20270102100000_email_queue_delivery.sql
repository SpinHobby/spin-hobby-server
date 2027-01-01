-- An order email that Resend could not take (an outage, no answer) now waits in email_queue too. idempotency_key is the key its first
-- try was sent with: every later try uses the same one, so an email whose answer was lost is not sent a second time.
alter table public.email_queue add column if not exists idempotency_key text;

-- Each waiting email is taken by one server before it is sent (sending_at), waits longer after every failed try (next_try_at), and is
-- given up once Resend refuses that email itself, such as an address it does not accept (failed_at).
alter table public.email_queue
  add column if not exists sending_at timestamptz,
  add column if not exists next_try_at timestamptz,
  add column if not exists failed_at timestamptz;
