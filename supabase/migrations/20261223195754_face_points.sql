-- Gleamshelf's photo computer can find the face in a product's main photo and send the point (photo_focus), so nobody has to set each one
-- by hand. A person's choice always wins, so a point says who set it. Every point from before this file was set by a person.
alter table public.photo_focus
  add column if not exists set_by text not null default 'person' check (set_by in ('person', 'app'));

-- The photos the photo computer is not asked about again: it answered (it found a face, or there is none: a box, a plush, a card), or a
-- person cleared the photo's point and wants the shop's own guess. Apart from photo_focus, whose rows the shop frames pictures on. By
-- photo address, so a product's new main photo is looked at.
create table if not exists public.photo_face_looks (
  square_item_id text not null,
  image_url text not null check (length(image_url) between 1 and 1000),
  outcome text not null check (outcome in ('face', 'no_face', 'cleared')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (square_item_id, image_url)
);
alter table public.photo_face_looks enable row level security;
revoke all on public.photo_face_looks from anon, authenticated;
create policy "Service role manages photo face looks" on public.photo_face_looks for all to service_role using (true) with check (true);
create trigger photo_face_looks_set_updated_at before update on public.photo_face_looks
  for each row execute procedure public.set_updated_at();
