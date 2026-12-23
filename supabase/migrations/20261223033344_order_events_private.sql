-- An order's history (order_events) is the shop's own record: who did each step, notes, and which staff addresses an alert reached.
-- The first migration let a signed-in account read its own orders' events directly. The website never does: it reads them through the
-- API, which leaves the shop's part out (src/modules/orders/buyer-view.ts). Direct reads end here; the API's own connection and the
-- service role keep theirs. No rows change.

drop policy if exists "Users read their order events" on public.order_events;
revoke all on public.order_events from anon, authenticated;
