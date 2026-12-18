-- GET /health and the admin's Square readiness list report when Square's last webhook arrived
-- (select max(received_at) ... where provider = 'square'). Health is called often, so that lookup reads this index instead of
-- every stored webhook. Additive only: no rows change.

create index if not exists webhook_events_provider_received_idx
  on public.webhook_events (provider, received_at desc);
