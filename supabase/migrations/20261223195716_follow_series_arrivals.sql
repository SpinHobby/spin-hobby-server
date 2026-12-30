-- "Tell me when more Re:Zero arrives": a series can be followed for new arrivals too, next to a maker and a character. It only widens
-- what public.arrival_follows takes: nobody is added, and those who follow a series for pre-orders (public.follows) stay there.
alter table public.arrival_follows drop constraint if exists arrival_follows_kind_check;
alter table public.arrival_follows
  add constraint arrival_follows_kind_check check (kind in ('series', 'maker', 'character'));
