-- Two versions of one thing on the website, compared on real visits: one new table, nothing existing is changed. Safe to run twice.
--
-- analytics_tests_daily: the four funnel steps (visits, product views, add-to-carts, checkouts) counted per shop day, test and version.
-- Like analytics_daily, only numbers: no cookies, ids or addresses. Version a is the shop as it was, b the change being tried. A new
-- test needs its name added to the check here (in a new migration) and to src/modules/analytics/experiments.ts.
--
-- Rollback: drop table if exists public.analytics_tests_daily;
create table if not exists public.analytics_tests_daily (
  day date not null,
  test text not null check (test in ('box_art', 'banner_rotation')),
  version text not null check (version in ('a', 'b')),
  event text not null check (event in ('visit', 'product_view', 'add_to_cart', 'checkout_view')),
  count integer not null default 0 check (count >= 0),
  primary key (day, test, version, event)
);
alter table public.analytics_tests_daily enable row level security;
revoke all on public.analytics_tests_daily from anon, authenticated;
