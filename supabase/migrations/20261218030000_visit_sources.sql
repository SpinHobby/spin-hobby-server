-- Where sales come from: two new tables, nothing existing is changed. Safe to run twice.
--
-- analytics_sources_daily: the four funnel steps (visits, product views, add-to-carts, checkouts) counted per shop day and per
-- coarse source (instagram, google, email...), utm medium and campaign, and the kind of page the visit landed on. Like
-- analytics_daily, only numbers: no cookies, ids, addresses or referrer links. 'unknown' holds steps sent without a source.
--
-- order_sources: the same source for an order, saved when the checkout creates it, so paid orders and revenue can be split by
-- source. An order without a row came from an older website or a browser that asks not to be tracked.
--
-- Rollback: drop table if exists public.order_sources; drop table if exists public.analytics_sources_daily;
create table if not exists public.analytics_sources_daily (
  day date not null,
  event text not null check (event in ('visit', 'product_view', 'add_to_cart', 'checkout_view')),
  source text not null check (
    source in ('instagram', 'discord', 'google', 'bing', 'facebook', 'tiktok', 'youtube', 'reddit', 'ebay', 'email',
               'direct', 'other', 'unknown')
  ),
  medium text not null default '' check (char_length(medium) <= 30 and medium ~ '^[a-z0-9._-]*$'),
  campaign text not null default '' check (char_length(campaign) <= 60 and campaign ~ '^[a-z0-9._-]*$'),
  landing text not null default '' check (landing in ('', 'home', 'section', 'series', 'product', 'events', 'other')),
  count integer not null default 0 check (count >= 0),
  primary key (day, event, source, medium, campaign, landing)
);
alter table public.analytics_sources_daily enable row level security;
revoke all on public.analytics_sources_daily from anon, authenticated;

create table if not exists public.order_sources (
  order_id bigint primary key references public.orders(id) on delete cascade,
  source text not null check (
    source in ('instagram', 'discord', 'google', 'bing', 'facebook', 'tiktok', 'youtube', 'reddit', 'ebay', 'email',
               'direct', 'other')
  ),
  medium text not null default '' check (char_length(medium) <= 30 and medium ~ '^[a-z0-9._-]*$'),
  campaign text not null default '' check (char_length(campaign) <= 60 and campaign ~ '^[a-z0-9._-]*$'),
  landing text not null default '' check (landing in ('', 'home', 'section', 'series', 'product', 'events', 'other'))
);
alter table public.order_sources enable row level security;
revoke all on public.order_sources from anon, authenticated;
