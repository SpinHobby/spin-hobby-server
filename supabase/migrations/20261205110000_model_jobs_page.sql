-- The product's page given by staff for a 3D model job (contract amendment A4, 2026-12-05). When the photo computer's own lookup does
-- not find the maker's page for the product, or finds the wrong one, a person who has the page open gives its address; the photo computer
-- then takes the photos from that page and searches nothing. Null when staff gave none. The server only keeps a public https address
-- without its fragment (model-job-rules.ts parsePage); Retry keeps it, and Start again without a page makes a new job without one.
alter table public.model_jobs
  add column if not exists page text check (page is null or length(page) <= 2000);
