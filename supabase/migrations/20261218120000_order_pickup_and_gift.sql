-- Local pickup in Calgary and a gift note at checkout.
--   delivery_method: 'ship' (every order until now) or 'pickup' (the buyer collects it; no shipping charged, Alberta tax).
--   gift_message: an optional plain-text note from the buyer (at most 200 characters), shown only to staff and the buyer.
--   gift_hide_prices: the buyer ticked "this is a gift": nothing priced goes in the box.
-- Additive only: existing rows take the defaults ('ship', no note, not a gift) and nothing else changes. Adding a column with a
-- constant default does not rewrite the table.

alter table public.orders
  add column if not exists delivery_method text not null default 'ship'
    constraint orders_delivery_method_check check (delivery_method in ('ship', 'pickup'));
alter table public.orders
  add column if not exists gift_message text
    constraint orders_gift_message_length check (gift_message is null or char_length(gift_message) <= 200);
alter table public.orders
  add column if not exists gift_hide_prices boolean not null default false;
