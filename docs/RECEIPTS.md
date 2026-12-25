# Receipts (Admin > Audit > Receipts)

Reads the shop's receipts, invoices and e-Transfer screenshots from one private Google Drive folder, and prepares the year for the
accountant. It prepares records; it does not file a return, and an accountant should check the result.

## How it works

1. Someone puts files (PDF, JPG, PNG, WebP, HEIC; 20 MB each) in the Drive folder, or in folders inside it. The page looks in the folder when
   it opens and when asked ("Look for new receipts"). The same content is never added twice.
2. The shop's own computer reads each file (below) and suggests values. `reading.ts` fills in a value only when the copied text of the paper
   backs it up; anything else stays empty and is shown as "Not sure". Amounts are never worked out.
3. A person checks every entry and confirms it. Only confirmed entries count. Every change is kept in `receipt_history`.
4. "For the accountant" gives an Excel workbook, alone or in a .zip with every receipt.

## Why Google Drive (owner's choice, 2026-12-21)

Supabase's free plan has 1 GB of files for everything the shop keeps there. Going over it costs nothing, but Supabase may then refuse requests
for the whole organisation, and the shop with it. A few hundred phone photos could fill it. A personal Google account has up to 15 GB, shared
with its Gmail and Photos, and the Drive API is free without a payment card. When that account is full, Gmail stops too, so watch its space.

## The originals

The server is a Viewer of the folder and asks Google for read-only access: it can't change or delete a receipt. It asks only Google's own
address, for files it found in that folder. Kept in `receipt_files`: the Drive id, name, size, version and fingerprint (SHA-256) of each
file, so later changes are noticed:

| State | When | What happens |
| --- | --- | --- |
| `missing` | deleted, in the bin, moved out of the folder, or not shared any more (Google does not say which) | flagged; well again when it is put back, also as a new upload of the same file |
| `changed` | its content is not what was added | flagged and not shown; a person puts the old version back, or accepts the new one and checks the entry again |

A file is compared every time it is opened, and all of them at every look and export. When the folder itself can't be read, nothing is marked:
that is an error. The accountant's package lists every receipt whose file is not in it (`MISSING FILES.txt`, and red in the workbook).

## Connecting the folder (once, free)

1. In Google Drive, make a folder. Keep "General access" on **Restricted**. The server can't see this setting, so it can't warn about it.
2. In Google Cloud, make a project, enable the Google Drive API, and create a service account (no roles). No payment card is needed.
3. Share the folder with the service account's email address as **Viewer**, and with the staff who add receipts as Editor.
4. Create a JSON key for the service account. It is a secret: it goes into the server's settings and nowhere else.
5. On the server set `GOOGLE_SERVICE_ACCOUNT_JSON` (the whole file) and `RECEIPTS_DRIVE_FOLDER_ID` (the folder's id, or its
   whole address). Audit > Documents uses the same account with a folder of its own (`AUDIT_DRIVE_FOLDER_ID`): when that already works,
   share the new folder with the same address and add only `RECEIPTS_DRIVE_FOLDER_ID`; another key would cut Documents off.

`GET /health` shows `receiptsDrive: configured` when both are set.

## Reading, for free

`npm run receipts:read` runs on the shop's computer with [Ollama](https://ollama.com) and the model `qwen3-vl:8b-instruct`
(`ollama pull qwen3-vl:8b-instruct`, about 6 GB, once). Receipts go from Google Drive through our server to that computer; no paid or
outside AI service is used. The first time it asks for the server address and a code, both shown in the page under "Reading". While it is off, new receipts wait
and values can be typed by hand. `node scripts/receipt-reader.mjs --file photo.jpg` tries one file without a server.

## Who may do what

| Who | Look and download | Look in the folder, change, confirm | GST settings, connect a computer |
| --- | --- | --- | --- |
| Owner | yes | yes | yes |
| Staff allowed into Audit | yes | yes | no |
| Accountant (role, set in Admin > Accounts) | yes | no | no |

An accountant opens nothing else in the admin, and does not need access to the Drive folder.

## Tax rules in the code

The categories are the lines of the CRA's form T2125 (`receipt-categories.ts`, with the pages and the day they were checked). GST that is
claimed back is not part of the cost (`receipt-math.ts`). Check both against the CRA's pages before each year's return.

The CRA wants records kept in Canada unless it agrees otherwise in writing, and says records outside Canada that can be opened from Canada
don't count as kept in Canada. Google does not promise where a personal account's files are. So keep the paper, and a copy of the yearly .zip on
a disk at the shop: an e-Transfer screenshot has no paper. Ask the accountant whether that is enough.
