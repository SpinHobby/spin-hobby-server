-- Orders and their items are read only through the API, like their history since 20261223033344. The first migration let a signed-in
-- account read its own rows directly, with the shop's part in them (provider_metadata, the payment provider's ids) that the API leaves
-- out (src/modules/orders/buyer-view.ts). The website never does. The API's own connection and the service role keep their access.
drop policy if exists "Users read their orders" on public.orders;
drop policy if exists "Users read their order items" on public.order_items;
revoke all on public.orders, public.order_items from anon, authenticated;

-- A quote looks for the tab's latest charged order by the hash of its token, however old the order is (OWN_SETTLED in
-- src/modules/orders/quote.service.ts). Without an index, a token that matches no such order has the whole table read. Building it
-- briefly holds up writes to orders.
create index if not exists orders_hold_token_idx on public.orders ((provider_metadata ->> 'hold_token_hash'))
  where provider_metadata ->> 'hold_token_hash' is not null;
