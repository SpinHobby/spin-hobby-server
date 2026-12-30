-- Putting a refunded order's items back on sale has two halves: our own stock (hand-entered products) and Square's count
-- (Square-stocked products of a Square-paid order). They are now marked apart, so a Square outage never keeps our own units off
-- sale: orders.shop_restocked_at is set when our own stock got its units back, and orders.restocked_at (20261218010000) only
-- once both halves are done. Additive only: a new, empty column; no existing row changes.

alter table public.orders add column if not exists shop_restocked_at timestamptz;
