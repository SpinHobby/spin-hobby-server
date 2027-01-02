-- What the website's Content-Security-Policy refused, or would refuse, counted per shop day, so the owner can see in Admin > Settings
-- whether a week was clean before the policy is enforced. Nothing about who sent a report is kept: no address, user agent or query.
-- The API writes at most 300 different rows a day; the rest of that day is counted in one more, with directive 'other' and the
-- other texts empty. Rows older than 60 days are deleted.
--
-- Rollback: drop table if exists public.csp_reports_daily; drop table if exists public.csp_reports_counting;
create table if not exists public.csp_reports_daily (
  day date not null,
  directive text not null,
  blocked text not null,
  page text not null,
  -- the file that did it, without its build hash or line; '' when the browser did not say
  source text not null default '',
  -- true: the policy was only being tested, and nothing was actually blocked
  report_only boolean not null,
  count integer not null default 0 check (count >= 0),
  first_seen timestamptz not null,
  last_seen timestamptz not null,
  primary key (day, directive, blocked, page, source, report_only)
);

-- One row: since when reports are counted. Without it an empty table could mean a clean week or a counter added yesterday.
create table if not exists public.csp_reports_counting (
  id boolean primary key default true check (id),
  since timestamptz not null default now()
);
insert into public.csp_reports_counting (id) values (true) on conflict (id) do nothing;

-- only the API reaches these tables, like the shop's other private tables
alter table public.csp_reports_daily enable row level security;
alter table public.csp_reports_counting enable row level security;
revoke all on public.csp_reports_daily from anon, authenticated;
revoke all on public.csp_reports_counting from anon, authenticated;
