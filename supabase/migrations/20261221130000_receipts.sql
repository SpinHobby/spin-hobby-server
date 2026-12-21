-- Admin > Audit > Receipts: the shop's receipts, invoices and e-transfer screenshots, for the tax return.
--
-- The original files stay in one private folder of the shop's Google Drive, which the app may only read. Kept here: each file's Drive id and
-- its fingerprint, so a file that is gone or was changed later is noticed. What a paper says (vendor, date, amounts...) is an entry in
-- `receipts`; one file can hold several (a scan of three receipts). The shop's own computer may read a file and suggest values; a person
-- checks and confirms every entry. `receipt_history` keeps who changed what.

-- The shop's accountant: may look at Audit (documents, sales, receipts) and download it, and nothing else.
alter type public.app_role add value if not exists 'accountant' before 'staff';

create table if not exists public.receipt_files (
  id uuid primary key default gen_random_uuid(),
  -- the same file twice is refused by its fingerprint
  sha256 text not null unique check (sha256 ~ '^[0-9a-f]{64}$'),
  crc32 bigint not null check (crc32 between 0 and 4294967295),
  file_name text not null check (length(file_name) between 1 and 200),
  mime_type text not null,
  bytes bigint not null check (bytes > 0),
  drive_id text not null unique check (length(drive_id) between 1 and 200),
  -- Drive's name for the content that was added
  drive_revision text,
  -- as last seen in Drive: gone (or no longer shared), or other content than when it was added
  state text not null default 'ok' check (state in ('ok', 'missing', 'changed')),
  uploaded_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

-- The computers that may read receipts: connected with a one-time code; only the token's hash is kept.
create table if not exists public.receipt_readers (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  label text not null check (length(btrim(label)) between 1 and 80),
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create table if not exists public.receipt_reader_codes (
  code_hash text primary key,
  created_by uuid not null references public.profiles(id) on delete cascade,
  expires_at timestamptz not null
);

create table if not exists public.receipts (
  id uuid primary key default gen_random_uuid(),
  -- the number people use for it ("R-12"), also in the export's file names
  number bigint generated always as identity unique,
  file_id uuid not null references public.receipt_files(id),
  status text not null default 'to_review' check (status in ('to_review', 'confirmed', 'excluded')),
  exclude_reason text check (length(exclude_reason) <= 300),
  -- what the paper says; empty = not known yet (never guessed)
  doc_type text check (doc_type in ('receipt', 'invoice', 'etransfer', 'statement', 'other')),
  vendor text check (length(vendor) between 1 and 160),
  receipt_date date,
  currency text check (currency ~ '^[A-Z]{3}$'),
  total_cents bigint check (total_cents between 0 and 100000000000),
  gst_cents bigint check (gst_cents between 0 and 100000000000),
  other_tax_cents bigint check (other_tax_cents between 0 and 100000000000),
  -- what it cost in Canadian dollars (from the bank or card statement), when it was paid in another currency
  cad_total_cents bigint check (cad_total_cents between 0 and 100000000000),
  payment_method text check (payment_method in ('cash', 'debit', 'credit', 'etransfer', 'paypal', 'cheque', 'bank', 'other')),
  category text check (length(category) between 1 and 40),
  -- money a supplier gave back: counted as a minus
  is_refund boolean not null default false,
  business_percent integer not null default 100 check (business_percent between 1 and 100),
  gst_number text check (length(gst_number) <= 40),
  reference text check (length(reference) <= 80),
  note text check (length(note) <= 1000),
  -- fields a person has set, so a later reading never writes over them
  edited_fields text[] not null default '{}',
  -- entries a person said are NOT the same purchase, though they look alike
  not_duplicate_of uuid[] not null default '{}',
  -- reading by the shop's computer
  read_status text not null default 'waiting' check (read_status in ('waiting', 'reading', 'read', 'failed', 'off')),
  read_error text check (length(read_error) <= 500),
  read_attempts integer not null default 0,
  reading jsonb,
  lease_until timestamptz,
  reader_id uuid references public.receipt_readers(id) on delete set null,
  version integer not null default 1,
  confirmed_by uuid references public.profiles(id) on delete set null,
  confirmed_at timestamptz,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists receipts_date_idx on public.receipts (receipt_date);
create index if not exists receipts_file_idx on public.receipts (file_id);
create index if not exists receipts_reading_idx on public.receipts (read_status, created_at);
create trigger receipts_set_updated_at before update on public.receipts
  for each row execute procedure public.set_updated_at();

create table if not exists public.receipt_history (
  id bigint generated always as identity primary key,
  receipt_id uuid not null references public.receipts(id),
  -- empty: the shop's computer did it
  actor_id uuid references public.profiles(id) on delete set null,
  actor text not null,
  action text not null,
  -- { field: { from, to } }
  changes jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists receipt_history_receipt_idx on public.receipt_history (receipt_id, id);

-- One row: how the shop deals with GST. The shop is registered (owner, 2026-12-21); the owner can change it in Audit > Receipts.
create table if not exists public.receipt_settings (
  id boolean primary key default true check (id),
  gst_registered boolean not null default true,
  gst_from date,
  gst_method text not null default 'regular' check (gst_method in ('regular', 'quick')),
  -- when the Drive folder was last looked through
  folder_checked_at timestamptz,
  updated_at timestamptz not null default now()
);
insert into public.receipt_settings (id) values (true) on conflict (id) do nothing;

alter table public.receipt_files enable row level security;
alter table public.receipt_readers enable row level security;
alter table public.receipt_reader_codes enable row level security;
alter table public.receipts enable row level security;
alter table public.receipt_history enable row level security;
alter table public.receipt_settings enable row level security;
revoke all on public.receipt_files, public.receipt_readers, public.receipt_reader_codes, public.receipts, public.receipt_history,
  public.receipt_settings from anon, authenticated;
create policy "Service role manages receipt files" on public.receipt_files for all to service_role using (true) with check (true);
create policy "Service role manages receipt readers" on public.receipt_readers for all to service_role using (true) with check (true);
create policy "Service role manages receipt reader codes" on public.receipt_reader_codes for all to service_role using (true) with check (true);
create policy "Service role manages receipts" on public.receipts for all to service_role using (true) with check (true);
create policy "Service role manages receipt history" on public.receipt_history for all to service_role using (true) with check (true);
create policy "Service role manages receipt settings" on public.receipt_settings for all to service_role using (true) with check (true);
