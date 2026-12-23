-- "One use per customer" on a discount code: when on, checkout refuses the code to a buyer (same email or same account) who already
-- has a paid order with it. Off for every existing code, which keep working as before.
alter table public.discount_codes add column if not exists once_per_customer boolean not null default false;
