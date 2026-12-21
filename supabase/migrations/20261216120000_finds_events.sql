-- Finds and Faces: more anonymous step counts in analytics_daily (face picks, corner views, toast cart clicks, "reach" adds, follow
-- submits, sold-page opens, home page clicks, sold-similar clicks). The four older names stay valid. Safe to run twice.
--
-- Rollback (delete the new rows first, or the old check cannot be added back):
--   delete from public.analytics_daily where event not in ('visit', 'product_view', 'add_to_cart', 'checkout_view');
--   alter table public.analytics_daily drop constraint if exists analytics_daily_event_check;
--   alter table public.analytics_daily add constraint analytics_daily_event_check
--     check (event in ('visit', 'product_view', 'add_to_cart', 'checkout_view'));
alter table public.analytics_daily drop constraint if exists analytics_daily_event_check;
alter table public.analytics_daily add constraint analytics_daily_event_check check (
  event in (
    'visit', 'product_view', 'add_to_cart', 'checkout_view',
    'face_pick', 'corner_view', 'toast_cart_click', 'reach_add', 'follow_submit', 'sold_open',
    'home_click_fresh', 'home_click_under35', 'home_click_faces', 'sold_similar_click'
  )
);
