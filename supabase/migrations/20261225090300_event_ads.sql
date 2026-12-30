-- A banner ad can be tied to one event (Admin > Homepage), and then shows only while that event is visible, confirmed and not over.
-- Events start unconfirmed, and ads start tied to none, so nothing on the home page changes until staff use it.
alter table public.store_events
  add column is_confirmed boolean not null default false;

-- On purpose no foreign key: an ad whose event was deleted keeps the id and so stays off the home page. "On delete set null" would
-- turn it into an ad that always shows. The API checks that the event exists when an ad is tied to it.
alter table public.hero_slides
  add column event_id uuid;
