-- The unit of a cancelled eBay order that is to go back to Square: set just before it is first sent, with the time of the cancellation.
-- While the line is still 'applied' the unit is owed to Square, and every later try sends this same time.
alter table public.ebay_order_lines add column if not exists restock_at timestamptz;
