-- Which home page block a product was opened from: anonymous counts for the blocks analytics_daily did not take yet (banner, wall,
-- pre-orders, ranking, just arrived, series tiles, recently viewed, main grid, recently sold). Every older name stays valid. Safe to
-- run twice.
--
-- Rollback (delete the new rows first, or the old check cannot be added back):
--   delete from public.analytics_daily where event in (
--     'home_click_banner', 'home_click_wall', 'home_click_preorders', 'home_click_ranking', 'home_click_arrived',
--     'home_click_series', 'home_click_recent', 'home_click_grid', 'home_click_sold');
--   then run 20261216120000_finds_events.sql again.
alter table public.analytics_daily drop constraint if exists analytics_daily_event_check;
alter table public.analytics_daily add constraint analytics_daily_event_check check (
  event in (
    'visit', 'product_view', 'add_to_cart', 'checkout_view',
    'face_pick', 'corner_view', 'toast_cart_click', 'reach_add', 'follow_submit', 'sold_open', 'sold_similar_click',
    'home_click_fresh', 'home_click_under35', 'home_click_faces',
    'home_click_banner', 'home_click_wall', 'home_click_preorders', 'home_click_ranking', 'home_click_arrived',
    'home_click_series', 'home_click_recent', 'home_click_grid', 'home_click_sold'
  )
);
