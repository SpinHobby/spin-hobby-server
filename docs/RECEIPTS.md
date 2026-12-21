# Receipts (Admin > Audit > Receipts)

Keeps the shop's receipts, invoices and e-Transfer screenshots, and prepares the year for the accountant. It prepares records; it does not
file a return, and an accountant should check the result.

## How it works

1. Someone adds files (PDF, JPG, PNG, WebP, HEIC; 20 MB each). The original goes to the **private** Supabase bucket `receipts` (made by the
   migration), named by its fingerprint (SHA-256), so the same file is never kept twice. The app has no way to delete or change it.
2. The shop's own computer reads it (below) and suggests values. `reading.ts` fills in a value only when the copied text of the paper backs
   it up; anything else stays empty and is shown as "Not sure". Amounts are never worked out.
3. A person checks every entry and confirms it. Only confirmed entries count. Every change is kept in `receipt_history`.
4. "For the accountant" gives an Excel workbook, alone or in a .zip with every receipt.

## Reading, for free

`npm run receipts:read` runs on the shop's computer with [Ollama](https://ollama.com) and the model `qwen3-vl:8b-instruct`
(`ollama pull qwen3-vl:8b-instruct`, about 6 GB, once). Receipts go from our server to that computer only; no paid or outside service is
used. The first time it asks for the server address and a code, both shown in the page under "Reading". While it is off, new receipts wait
and values can be typed by hand. `node scripts/receipt-reader.mjs --file photo.jpg` tries one file without a server.

## Who may do what

| Who | Look and download | Add, change, confirm | GST settings, connect a computer |
| --- | --- | --- | --- |
| Owner | yes | yes | yes |
| Staff allowed into Audit | yes | yes | no |
| Accountant (role, set in Admin > Accounts) | yes | no | no |

An accountant opens nothing else in the admin.

## Tax rules in the code

The categories are the lines of the CRA's form T2125 (`receipt-categories.ts`, with the pages and the day they were checked). GST that is
claimed back is not part of the cost (`receipt-math.ts`). Check both against the CRA's pages before each year's return.
