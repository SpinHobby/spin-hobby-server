-- What shoppers read about an event besides its name, city and dates: where it is held and its own website. Both are optional, and only
-- a confirmed, visible event with a start date is ever sent to shoppers (GET /events). The booth details stay with staff.
alter table public.store_events
  add column venue text,
  add column link text;
