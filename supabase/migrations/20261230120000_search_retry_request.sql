-- When a person pressed "Try search now" in the admin (Imports > Make drafts from photos) for a photo computer that rests because web search
-- is not answering. The photo computer reads and clears it the next time it asks for work (POST /gleamshelf/jobs/claim answers
-- retrySearch: true) and tests web search at once instead of waiting out its rest. Null when nobody asked, or the photo computer has seen it.
alter table public.import_tokens
  add column if not exists search_retry_requested_at timestamptz;
