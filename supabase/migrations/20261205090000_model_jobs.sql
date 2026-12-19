-- 3D model jobs. Staff press "Start 3D" on a product; the photo computer (Gleamshelf) looks for photos of the item from different sides
-- (the maker's, the web's, the shop's own), says whether there are enough and sends them back as small copies; staff pick the photos and an
-- engine and press "Generate"; the photo computer makes the model and uploads the file straight to the product-models bucket through a
-- signed address (the API never carries it). The made model is written to product_models as kind 'ai', hidden until a person shows it.
--
-- One job per product: starting again replaces a finished job of that product (its small copies are deleted; the product's model is not
-- touched). Not tied to catalog_products by a foreign key, like product_models: the Square sync writes products again on every change.

create table if not exists public.model_jobs (
  id uuid primary key default gen_random_uuid(),
  square_item_id text not null check (length(square_item_id) between 1 and 200),
  status text not null default 'queued'
    check (status in ('queued', 'finding', 'found', 'make_queued', 'making', 'made', 'failed', 'cancelled')),
  -- while finding or making: how far the photo computer has got, in its own plain words
  progress integer check (progress is null or progress between 0 and 100),
  step text check (step is null or length(step) <= 120),
  error text check (error is null or length(error) <= 500),
  -- what the photo computer found (photos, verdict, engines), what staff asked to make, and the made model
  sources jsonb,
  request jsonb,
  model jsonb,
  -- the small copies of the photos it found, by photo id, kept in our image storage until the job is replaced or cancelled
  thumbs jsonb not null default '{}'::jsonb,
  -- the model file the photo computer was given a signed address for: { path, bytes, sha256 }
  upload jsonb,
  attempts integer not null default 0,
  -- a working job is given to one photo computer for a while; if it vanishes the job goes back in the queue
  lease_until timestamptz,
  worker_id uuid references public.import_tokens(id) on delete set null,
  created_by uuid references public.profiles(id) on delete set null,
  -- who pressed Generate (the made model is logged as theirs)
  requested_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- one job per product at a time
create unique index if not exists model_jobs_product_idx on public.model_jobs (square_item_id);
create index if not exists model_jobs_queue_idx on public.model_jobs (status, created_at);
create trigger model_jobs_set_updated_at before update on public.model_jobs
  for each row execute procedure public.set_updated_at();

alter table public.model_jobs enable row level security;
revoke all on public.model_jobs from anon, authenticated;
create policy "Service role manages model jobs" on public.model_jobs for all to service_role using (true) with check (true);

-- Public bucket for the made model files (.glb, at most 30 MB). Anyone can read (the website shows a model once staff show it); only
-- the photo computer writes, through a signed upload address the server gives it for one job.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('product-models', 'product-models', true, 31457280, array['model/gltf-binary'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;
