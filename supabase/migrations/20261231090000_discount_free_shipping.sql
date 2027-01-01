-- A third kind of discount code, 'shipping' ("Free shipping"): the order's cheapest shipping option costs nothing, and nothing comes
-- off the goods. It only widens what public.discount_codes takes: every existing code stays valid and works as before.
--
-- `value` stays required and above 0 for every kind. For this one it means nothing, and the server always stores 1 (an API older than
-- this kind would read such a code as one cent off). An order paid with such a code keeps it in orders.discount_code, with
-- discount_cents 0 and, in shipping_cents, the shipping it really charged. Safe to run twice.
--
-- Rollback (delete or change the new codes first, or the old check cannot be added back):
--   alter table public.discount_codes drop constraint if exists discount_codes_kind_check;
--   alter table public.discount_codes add constraint discount_codes_kind_check check (kind in ('percent', 'amount'));
alter table public.discount_codes drop constraint if exists discount_codes_kind_check;
alter table public.discount_codes
  add constraint discount_codes_kind_check check (kind in ('percent', 'amount', 'shipping'));
