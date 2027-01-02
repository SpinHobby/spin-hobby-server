# Gleamshelf imports

Gleamshelf is the photo studio app that cleans a product photo and writes a title, description, category and series for it, using models that run on the
shop's own computer. This is how its drafts reach the admin. Nothing it sends is a product until a person adds it.

## The flow

1. **Connect once.** An owner opens Admin, Imports, "Connect the app", and presses "Show a new code". The code is 8 digits, works once and expires after 10
   minutes. In the Gleamshelf folder: `npm run connect -- <the address shown> --code <the code>`. The app is given a token (kept only by its hash here) that
   can send drafts and read the category and series lists, nothing else. The owner can disconnect it at any time.
2. **Run photos.** `npm run batch -- <photos> --out <folder> --write-listing` (it uses this shop's categories and series for the listings once connected).
3. **Send them.** `npm run push -- <folder>` (`--dry-run` shows what would be sent). One draft per source photo: sending the same photo again replaces the
   draft while nobody has handled it.
4. **Review.** Admin, Imports. Each draft has the cleaned photo, title, description, category, series, maker and product line (when the box or a
   product page gives them; the line is in the title too, the maker only in its field, both saved with the product), the product type ("Prize Figure", "Plush", "Keychain": worked out by the app, never guessed; `product_metadata.product_type`), the character's name alone and the version on the box ("Rem", "Flower Dress": `product_metadata.character` and `product_version`), whether the product was found online, and flags
   worth a look. A person types the **price and stock** (Gleamshelf never guesses them), then adds it or rejects it.

## What "add" does

`POST /admin/imports/:id/add` takes the same body as the quick add (`POST /admin/products/quick-add`; `stockCount` is required unless it is a pre-order) and calls it with the draft's photo, so a draft becomes
a product the same way a hand-typed one does: Square item, series, storefront details, and undone again if any step fails. The draft stays a draft when
the add fails. The form keeps the product off the website by default.

The app's **condition** and **box condition** (`condition`, `boxCondition`: what a person chose there) come with the draft as the shop's own values where they
mean the same (New: `new`, Used: `used`, Damaged: `damaged`, No box: `no_box`; the shop's values are taken as they are). A word the shop has no value for (Opened
for the item; Good and Minor wear for the box) is kept as that word: the card shows it beside an empty choice, and staff choose. Anything else is dropped. They
are only a start for the card's two fields: a product gets what the add sends.

**Photo size.** Staff can choose a size for the photos they send in "Make drafts from photos": `photoSide` (2048, 3072 or 4096, the longest side) in the upload's
`options`. The photo computer is handed it in the job's `options` (`POST /gleamshelf/listing-jobs/claim`), it stays on the draft (`details.photoSide`, set from the
job, never from the app's draft; a draft the app sends again without a job keeps the size it had), and adding the draft keeps the product's photos in Square at
that size instead of the shop's setting. Left out, the job has no `photoSide` and the shop's setting holds. A photo is never enlarged to reach a size when it is sent to Square, and the upload limits stay as they are.

The draft's **alt text** (`altText`, what the photo shows in words, made by the app from the title and series; `details.altText`, at most 125 characters, one
line of plain text, never HTML) can be changed on the draft's card. Adding the product saves it on its first website photo (`product_images.alt_text`), and
the storefront gets it as `alts` (by photo address). It is the shop's own: it is not sent to Square, and the Square sync, a reorder and a photo redone in
place keep it. A photo without one is described by the product's name. On a product already in the shop, staff change it per photo in the product's
editor (`GET /admin/products/:id/photo-alts`, `PUT …/photo-alt` with `{ url, altText }`, cleaned the same way). It is kept too while a Square photo is
hidden, and when a photo of a product kept only in our database is edited (`photoReplaces` in `PATCH …/catalog`: the new photo's address and the old one's).

## Routes

| Route | Who | What |
| --- | --- | --- |
| `POST /gleamshelf/pair` | anyone (10 a minute per address, 20 wrong codes in 10 minutes in all) | trades a code for the app's token |
| `GET /gleamshelf/ping`, `GET /gleamshelf/config` | the app's token | still connected? the category and series lists |
| `POST /gleamshelf/already-listed` | the app's token | does the shop already list what is in this photo? See "Already listed" below |
| `POST /gleamshelf/imports` | the app's token | a draft (JSON in the `draft` field) with its photo (the `photo` file, up to 6 MB) and, optionally, its cut-out (the `cutout` file: a PNG or WebP with a transparent background) |
| `GET /admin/imports?status=draft\|added\|rejected` | staff | the list and the counts. Drafts to review come with what their cards show (not `highlights`, `unverifiedNumbers`, `character`, `version` and `generator`: `GET /admin/imports/:id` has everything); added and rejected ones only with their title, date, product and reason |
| `GET /admin/imports/:id`, `POST …/:id/add`, `POST …/:id/reject` | staff | look, add, reject |
| `POST /admin/imports/pairing`, `GET /admin/imports/connections`, `DELETE …/connections/:id` | owner | connect and disconnect apps |

Tables: `import_pairings`, `import_tokens`, `product_imports` (migration `20261013120000_gleamshelf_imports.sql`). Photos of drafts are kept in the image
storage under `imports/` and removed when the draft is added or rejected.

## Better photos for many products at once (the photo queue)

Gleamshelf is also a photo computer: a gaming PC left on overnight that improves the photos of products already in the shop.

1. **Send.** In Admin, Products, tick products and press **Improve photos**. Choose the main photo or every photo, whole box or character, and which steps (price stickers off,
   sharper and bigger, livelier colours; all on). Each Square photo becomes a job (`POST /admin/photo-batches`). Products kept in our own database are left out, and the dialog says so.
2. **Work.** `npm run worker` on the PC asks the shop for a job (`POST /gleamshelf/jobs/claim`), downloads the original, runs the whole chain at the best settings and sends the result
   back (`/gleamshelf/jobs/:id/result`). It only ever asks, so it needs no open port and works from behind a home router. A job is leased for 30 minutes and goes back in the queue if the
   worker vanishes (failed after three tries); a photo the worker cannot do is reported (`/fail`) and the next one is taken.
3. **Check.** Admin, **Photos**: whether the photo computer is on, a progress bar per batch, and each new photo beside the old one. **Use this photo** puts it in the old one's place through the
   existing photo editing (the original is hidden, never deleted); **Don't use** discards it; **Try again** queues it again; **Use all** applies every finished photo of a batch.

**The shop's older photos.** Admin, Photos also lists the products shoppers can see whose main photo is not on the shop background yet
(`GET /admin/product-backgrounds/transparent-candidates`, staff, read only) and sends the ticked ones in groups of 100: main photo only, cut out from the real
photo, never drawn. Turned-down photos (also when the old one was brought back) and drawn ones are listed apart and not ticked. Photos with a cut-out and a background of their own, products whose first photo
in Square is not on the website, and products kept in our own database are only named, with where to change them.

The Photos, Descriptions and Make drafts from photos screens do not ask for their lists on a timer: they wait at `GET /admin/job-news?kind=photos|descriptions|listings&since=<version>` (staff;
answered when a job changes, or after 200 s) and load the list again only then. A finished or failed job is told at once; with `quiet=<seconds>` progress and
staff's own changes are held back that long. A screen that shows only which photo computers are connected asks `GET /admin/listing-jobs/workers`
(staff; `{ workers }`, the same as in `GET /admin/listing-jobs`, without the jobs). The versions are in the server's memory (`src/modules/admin/job-news`) and move with the requests that change a
job; claims are not counted, because the photo computer claims even when there is no work. The exception is a claim that gives up on a draft
job whose photo computer vanished three times: that failure is told at once, here and to open Imports pages (`GET /admin/imports/changes`).

Tables: `photo_batches`, `photo_jobs` (migration `20261013130000_photo_jobs.sql`). A photo is in the queue once (a partial unique index). Nothing is applied automatically.

**Try search now.** When web search stops answering, the photo computer rests and says so in its note (Admin, Imports, Make drafts from photos). Staff can press
**Try search now** (`POST /admin/listing-jobs/retry-search`, answers `{ asked }`): it sets `import_tokens.search_retry_requested_at` on every connected photo computer
(shown as `searchRetryRequestedAt` in `GET /admin/listing-jobs`) and wakes one that is waiting. Its next `POST /gleamshelf/jobs/claim` reads and clears it in one update
and answers `retrySearch: true` once, and the photo computer tests web search at once. From that answer until its next claim, `searchRetryChecking` is true in `GET /admin/listing-jobs`: once both are
empty again, its note is the answer. Only a request: if search is still down, the note comes back. A photo computer in the middle of a photo
picks it up when that photo is done; one that is off, when it is next on. An app too old to know `retrySearch` ignores it, and its note stays.

## Already listed (asked before a draft is made)

A photo of something the shop already lists should become stock on that listing, not a second one. The photo computer asks right after it
downloads the photo, and stops there when the answer is yes. **This section is the contract** between this API, Gleamshelf
(`connectors/spinhobby.ts`, `worker.ts`) and the admin (`Imports.tsx`): the names below are used as they are in all three.

**The question.** `POST /gleamshelf/already-listed` (the app's token), JSON:

| Field | What |
| --- | --- |
| `barcode` | the one barcode read off the photo (EAN-13, UPC-A or EAN-8; digits), or null |
| `identity` | what the box says, or null: `maker`, `line`, `character`, `characterEnglish`, `version`, `series`, `title`, each text or null. `characterEnglish` is sent only when the box prints it: a model's own spelling could be another character |

**The answer.** `{ success, alreadyListed }`. `alreadyListed` is null (not listed, or it cannot be told), or `{ by, products }`: `by` is
`barcode` or `identity`, and `products` is 1 to 3 of `{ id, name, stockCount, imageUrl, hidden }`.

- **By barcode**: the product's JAN code, or the barcode of the variation its stock is counted on, however it was typed (a UPC-A is its EAN-13 with a
  leading 0). Two or three products with the same barcode are all named, for a person to choose; more than three count as none.
- **By identity**: exactly one listing with the same character, line and version. Every word of the listing's name must be on the box and every
  word of the box's title in the listing, so another version, another line or a second character is never a match. A symbol such as + or ★ counts
  like a word. A box whose version was not read (`version` null, only words like "figure", or only the name of a series or a maker) never
  matches by identity, even a listing that names no version: the version may be printed where it was missed. The names are the box's and the
  listing's own, what the listing's title has in brackets, every series (with its other spellings) and maker the shop has, and the common prize
  makers in English and Japanese. The photo computer does not ask by identity when it read none. Nor is a listing whose own barcode differs from the box's a match.
  The rules are in `src/modules/admin/imports/already-listed.ts`: **a miss is better than a false match**.
- **Known limit:** a version read only in part can still match. A box that prints "Snow Special Color" but was read as "Snow" matches the
  listing whose version is "Snow", when nothing else read off the box says more. That is why the card shows the photo beside the listing, and
  staff compare them before adding stock. So can a "version" that is really a series or a maker the shop has nowhere but in that listing's title,
  outside brackets, or that writes one in a way the shop does not know.
- Hidden products count, those archived in Square too (`hidden` is true for both). Retired ones do not, nor ones sold as used, opened or damaged.
- Any error, and a 404 from an API from before this, means "carry on as always" to the photo computer.

**The mark on a draft.** The short draft (the photo as taken, the listing's name as title) carries `alreadyListed: { by, productIds }`, kept in `details`.
Ids the shop does not have are dropped on receipt, so `productIds` can be empty. `GET /admin/imports` puts those listings first in `matches`, and says `beingMade: true`
while the draft's photo is waiting for, or with, the photo computer to be made again. `waitingJobId` is that job's id until the photo computer
takes it, then null: with it the card offers to cancel (`POST /admin/listing-jobs/:id/cancel`; the draft keeps its photo).

**What staff do.** "Add 1 to its stock" is the existing `POST /admin/imports/:id/restock` (`{ productId, quantity }`; it also works for a product kept only
in our database). "Make the full draft anyway" is `POST /admin/listing-jobs/drafts/:importId` with `{ fullDraft: true }` and no photos: the photo
goes back in the queue with `fullDraft: true` in the job's `options`, the photo computer does not ask, and the full draft replaces the short one. A
draft made again with base photos has `fullDraft` too. Left out of `options` otherwise.

**A photo uploaded again.** While its draft waits for review, the new draft replaces it. When that draft was added or rejected, the upload gives a new draft
beside it (its `source_key` ends in the listing job's id); the handled one stays as it is. `POST /gleamshelf/imports` (`npm run push`) still never brings a
handled draft back, nor does a draft that was handled while it was being made again.

## Backgrounds (the shop's own, not Square's)

Gleamshelf sends each finished photo twice: on its white studio square (`photo`) and as the product alone on a transparent background (`cutout`, on every
`/gleamshelf/imports`, `/gleamshelf/jobs/:id/result` and `/gleamshelf/listing-jobs/:id/result`; optional, so older apps still work). A cut-out without
see-through pixels is refused, so a white photo is never taken for one. A job's result can also carry the cut-out already placed on its finished
see-through square (`transparent`, below).

- **The library.** Admin, Photos, **Backgrounds**: upload pictures (at least 600 px a side, up to 40), rename, delete, and choose the **default** (or
  White). They live in our image storage (`backgrounds/`), never in Square. Routes: `GET/POST /admin/photo-backgrounds`, `PATCH/DELETE
  /admin/photo-backgrounds/:id`, `PUT /admin/photo-backgrounds/default`.
- **Using a photo.** When a queued photo is used (`POST /admin/photo-batches/photos/:id/apply`, body `{ backgroundId }`) or a draft is added
  (`POST /admin/imports/:id/add`, `backgroundId` next to the quick-add fields), the server places the cut-out on the background (`compose-photo.ts`:
  centred inside an 8% margin, a soft shadow, the product's pixels only scaled) and sends that to Square. Left out, the default is used; `null` (White)
  keeps Gleamshelf's own white photo. The admin shows a live preview of each choice.
- **Changing it later.** The cut-out is kept with the product (`product_cutouts`: the Square photo it made, the background). A product's photos list
  returns `cutouts`, and `PUT /admin/products/:id/photos/:imageId/background` (`{ backgroundId }`, `null` for white) makes the photo again on the new
  background; it takes the old one's place and the old one (made here from the same cut-out) is deleted, so swaps do not pile up hidden photos.

Tables: `photo_backgrounds`, `product_cutouts`, and `cutout_url` on `photo_jobs` and `product_imports` (migration `20261016120000_photo_backgrounds.sql`).

## The photo cropped to the product (`cropped`, optional)

A draft made from an uploaded photo offers that photo as taken and cropped to the product. The photo computer holds the photo already, so it can
make the crop itself and send it with `POST /gleamshelf/listing-jobs/:id/result` (multipart, next to `draft`, `details`, `photo`, `cutout` and
`clean`). The server then keeps that file (`product_imports.cropped_url`, under `imports/` like its own) and does not make one.

- **Field:** a file named `cropped`, at most one, content type `image/jpeg`. Only this route takes it: `/gleamshelf/imports` and
  `/gleamshelf/jobs/:id/result` refuse it (`400`, "Unexpected file field - cropped").
- **Size:** up to 6 MB, at least 16 pixels a side. Keep it under 5 MB and at most 4096 pixels on the long side: a bigger one is accepted, but
  the server has to unpack it and save it again, which is the work this avoids.
- **The crop:** of the job's own photo (`sourceUrl`), turned upright first (its EXIF orientation), to `details.productRect` with **4% of the
  product's own width added left and right and 4% of its height added above and below**, stopping at the photo's edges. In pixels, with `W` and
  `H` the upright photo's size: left `floor((x - 0.04 * width) * W)`, right `ceil((x + 1.04 * width) * W)`, top and bottom the same with `y`,
  `height` and `H`. Nothing repainted, enlarged or straightened. The server saves its own at JPEG quality 92 (`cropToProduct` in
  `compose-photo.ts`). It does not check the crop against `productRect`; send `productRect` as before.
- **In the file:** sRGB, and the picture only: no EXIF, XMP, IPTC or comment. A JPEG that carries any of these is saved again without them, so
  the place a photo was taken never gets through.
- **Refused** with `400`, nothing stored and the job still held: another content type, a file that is not a JPEG whatever it is called, one that
  cannot be read, or one under 16 pixels a side. A file over 6 MB is refused too (`413`). When the crop cannot be made or would be too small, leave the field out.
- **Not checked:** the picture data itself. The server looks at the file's structure, not its pixels, so a JPEG with part of its picture data
  missing can be accepted and kept as it is. Send only a file that was written completely.
- **Left out:** exactly as before. The server makes the crop from `productRect`, and there is none without a `productRect`.
- **An API from before this field** refuses the whole result (`400`, `error` "Unexpected file field - cropped"; older versions of the upload
  library said "Unexpected field"): send it again without `cropped`, before leaving out `clean` or `cutout`. The job is still held. Look for
  both wordings (`/unexpected (file )?field/i`).

## The finished transparent photo (`transparent`, optional)

A photo made from a cut-out goes to Square as the product on a see-through square. Making it is the heaviest picture work this server does, so the
photo computer can make it and send it beside `cutout`, with `POST /gleamshelf/jobs/:id/result` and `POST /gleamshelf/listing-jobs/:id/result`. The
server keeps the file (`transparent_url` on `photo_jobs` and `product_imports`, migration `20270103140100_transparent_photo.sql`) and uses it, as it
is, when the photo is used or the draft is added on the shop background.

- **Field:** a file named `transparent`, at most one, content type `image/png`. `/gleamshelf/imports` refuses it ("Unexpected file field - transparent").
- **The picture:** the `cutout` sent with it, and nothing else: see-through edges trimmed off, scaled to fit inside a 3072 x 3072 square with 8% left
  free on each side, centred, over a soft black shadow (its outline at 22%, blurred by 1/80 of the square, moved down by 1/100). The numbers are
  `PHOTO_SIZE`, `PHOTO_PADDING` and `PHOTO_SHADOW` in `compose-photo.ts`, and `FINISHED_PHOTO` in gleamshelf's `apps/local/src/finishedphoto.ts`:
  change both together. Both repositories test the same example (`test/fixtures/finished-photo` here).
- **The file:** exactly 3072 x 3072, an alpha channel, sRGB, under 5 MB (5 x 1024 x 1024 bytes: what Square and our storage take), with the picture
  only: no text, date, EXIF or XMP. When it cannot be packed under 5 MB, leave the field out.
- **Refused** with `400`, nothing stored and the job still held: any other file, and one without a `cutout`. The `error` starts with "The transparent
  photo". A file over 6 MB is refused too (`413`).
- **Not checked:** the picture itself. The server reads the file's header and its list of parts, never the pixels (that is the memory this saves), so a
  wrong or damaged picture would reach the shop: a person sees the photo only after it is used.
- **Left out:** exactly as before. The server makes the picture from the cut-out when it is needed.
- **Still made here:** a photo size smaller than 3072 (2048, chosen for the shop or the upload) is made smaller here; eBay and link previews get the cut-out
  on the shop background, and "make transparent" on an older photo starts from its cut-out.
- **Deleted** with the other files: when the draft is added, restocked, rejected or sent again, and when the photo is used or rejected.
- **An API from before this field** refuses the whole result, as for `cropped` above: send it again without `transparent` first, before leaving out
  `cropped`, `clean` or `cutout`.

## Descriptions for products already in the shop

Most products came from Square with no description. The photo computer can write them, for free, on the shop's own computer.

1. **Send.** Admin, **Descriptions**: "Describe every product without one", or Admin, **Products**: tick products and **Redo with Gleamshelf**
   (title, description, series, maker, category). Each product with a photo becomes a job (`POST /admin/describe-jobs`, `{ missing: true }` or
   `{ ids }`, with `parts`: some of `title`, `description`, `details` (series, maker and product line), `category`, kept on the job so the review ticks them
   first); a product is in the queue once.
2. **Work.** `npm run worker` takes the jobs that need the vision model and web search (`POST /gleamshelf/describe-jobs/claim` with the feature `describe`):
   it reads the product's main photo, looks the product up with the shop's own product name as extra search words, and sends back a proposed title,
   description, series, maker and category (`/gleamshelf/describe-jobs/:id/result`, JSON; apps from before November 2026 send no title). Nothing is
   written to the product.
3. **Review.** Each proposal shows the photo, the current description and the proposed one (editable), with the sources and what the lookup found.
   **Apply** writes the parts a person ticks (`POST /admin/describe-jobs/:id/apply`, each of `title`, `description`, `series`, `manufacturer`,
   `category_id` optional, at least one): the title and description to Square (only those: the item is read and sent back as it was), the series,
   maker and shop category to the product;
   **Skip** leaves the product as it is; **Ask again** queues it once more.

Table: `describe_jobs` (migration `20261022120000_describe_jobs.sql`).

## 3D models of products (model jobs)

Staff can ask the photo computer for a product's 3D model. Nothing is shown to shoppers until a person has looked at the model and shown it.

1. **Start.** On a product, staff press "Start 3D" (`POST /admin/products/:id/model-job`). The shop queues a job, or returns the one already
   working for that product. A product has one job at a time: starting again replaces a `found`, `made`, `failed` or `cancelled` job (its small
   copies are deleted; the product's model is not touched). Without a paired photo computer the answer is a plain refusal.
   **The product's page (A4).** When the lookup does not find the maker's page, or finds the wrong one, staff who have the page can give its
   address: Start takes an optional body `{ page?: string | null }`. It must be a public `https://` address of at most 500 characters, with no
   user name or password, a host name (not an IP address, not `localhost`, `.local` or `.internal`) and no port other than 443; it is stored
   without its fragment. Anything else is refused with 400 and "Give the full address of the product's page, starting with https://." A page
   given while a job of the product is working (also when another Start for the product wins at the same moment) is refused with 409 and "A
   3D job is already running for this product. Cancel it first, then give the page." The job's `page` (null when none was given) is in the
   staff job and the claimed job; Retry keeps it, and starting again without a page clears it.
2. **Find.** `npm run worker` claims it (`POST /gleamshelf/model-jobs/claim` with the feature `model3d`, phase `find`; the job carries the product
   from the catalog: name, barcode, series, character, maker, product line, product type and the shop's own photos, main photo first). It looks for
   photos of the item from different sides (the maker's, the web's, the shop's), sends a small copy of each (`…/thumb`: a JPEG of at most 512 px and
   300 KB, kept in the image storage under `model-jobs/`) and then what it found (`…/sources`: every photo with what it shows and whether it can be
   used, whether there are enough, which photos it would use, the engines this computer can run with the sentence each would put on the model
   (`engines[].wouldSay`, at most 400 characters), and `confirm`: plain words staff must agree to, or null). `confirm` is set when the photos
   were found on a shop's page and matched by its title only (such photos are `from: 'web'` with their site, never `maker`). The job is then `found`.
   With a page given by staff the photo computer searches nothing: it opens that page, takes its product pictures and asks the vision model
   which one shows the product in the shop's photo. The photos are `from: 'maker'` when the page is on a maker's site Gleamshelf knows, else
   `from: 'web'` with their site; `confirm` is set when the page is not on a known maker's site, and when the vision model could not tell that
   the page's pictures show this product (the pictures are still sent, so a person decides). A page that cannot be opened, is not a public
   https address or has no product picture still ends `found`, with the shop's own photos and a note in plain words, so staff can give another
   page. A server from before A4 ignores the body and answers with a job that has no `page` key; the admin says so.
3. **Generate.** Staff look at the photos and the verdict, and press "Generate" (`POST /admin/model-jobs/:jobId/generate` with `{ photoIds,
   engine, heightMm?, confirmed? }`): only when there are enough photos; 2 to 6 usable photos of this job, or for a one-photo engine a usable
   front alone or followed by ONE usable back (the engine makes the shape from the front; the photo computer lays the real photos over it); an
   engine the photo computer offered as ready; the real height 5 to 3000 mm, or null; and, when `sources.confirm` is set, `confirmed: true`
   (staff ticked a box that is not pre-ticked; pressing Generate alone is not their word). `request.confirmed` keeps it, and the claimed
   job's `make.confirmed` passes it to the photo computer.
4. **Make.** The worker claims it again (phase `make`, with the chosen photos), makes the model, asks for an upload address (`…/upload` with the
   file's size and sha256: a GLB of at most 30 MB) and puts the file straight into the public `product-models` bucket (the signed address works for Supabase's fixed 2 hours
   and cannot replace a file once one is there). The API never carries the file. It then reports the model (`…/result`, which may carry
   `laid: { front, back }` or null: which real photos were laid over the shape, kept in the job's `model`): the shop checks the file is in storage at its size and starts like a GLB (before any transaction), then, in one transaction
   with the job's row locked (`select … for update`), checks the job is still this computer's and making, marks it `made`, and writes it as the
   product's model through the same rules as `PUT /admin/products/:id/model` (`kind` `ai`, the sentence the model carries, the height,
   **hidden**) ONLY when the product has no model or its model is hidden. A model shoppers can see is left exactly as it is; the new one stays
   with the job. A cancel that lands meanwhile therefore leaves the product unchanged.
5. **Show.** Staff preview it. "Show on the website" is `POST /admin/model-jobs/:jobId/use` with `{ hidden?: boolean }` (default false): only
   from `made`, it writes this job's model as the product's model, replacing whatever is there, through the same rules as the by-hand route
   (the job's row is locked meanwhile, so a Start at the same moment cannot delete the file). The job's `model.onProduct`, worked out each time
   the job is read, says whether the product's stored model is this one (the same `url`). Hiding and removing stay with the product's model routes.

States: `queued` -> `finding` -> `found` -> `make_queued` -> `making` -> `made`; `failed` (with `error`) and `cancelled` (by staff). A claim leases
the job for 60 minutes, each report renews it, a lease that runs out puts it back in the queue of its phase, and the third failure is final.
**Retry** (`POST /admin/model-jobs/:jobId/retry`) puts a failed job back: to look again, or to make again if staff had asked to make it.
**Cancel** (`POST /admin/model-jobs/:jobId/cancel`) stops any job that is not made; the photo computer's next report is refused. Its small
copies stay, so staff can still look at what was found, until Start replaces the job. A model file that is not the product's model is deleted
when its job is cancelled, retried or replaced by Start (a made model not on the product included). Starting, generating and retrying wake a waiting photo computer (`GET /gleamshelf/wait`).

| Route | Who | What |
| --- | --- | --- |
| `POST /admin/products/:id/model-job`, `GET …/model-job` | staff | start with `{ page? }` (or the working job), read (`job` null when there has never been one) |
| `POST /admin/model-jobs/:jobId/generate`, `…/cancel`, `…/retry` | staff | make the model, cancel, try a failed job again |
| `POST /admin/model-jobs/:jobId/use` | staff | `{ hidden?: boolean }`: a made job's model becomes the product's model (`{ success, job }`) |
| `POST /gleamshelf/model-jobs/claim` | the app's token | the next job, or `job: null` |
| `POST /gleamshelf/model-jobs/:id/progress`, `…/thumb`, `…/sources` | the app's token | `{ progress, step }`; a small copy (`thumb` file, `photoId` field); what it found |
| `POST /gleamshelf/model-jobs/:id/upload`, `…/result`, `…/fail` | the app's token | an upload address and the file's public `url`; the made model; `{ error }` |

Without Supabase (`npm run dev:local`) the upload address points at this API (`PUT /gleamshelf/model-jobs/files/:job/:name`, signed, for an hour),
the file is kept in `LOCAL_UPLOAD_DIR`, and its `url` is under `/uploads/product-models/`, which a website on the same computer can load.

Table: `model_jobs` (migration `20261205090000_model_jobs.sql`, which also makes the `product-models` bucket; `page` from
`20261205110000_model_jobs_page.sql`). The rules are in
`admin/model-jobs/model-job-rules.ts`.

## Where the face is (large pictures framed on it)

A large, cropped picture of a product (behind a home page banner ad) is framed on the photo's focus point (`photo_focus`): x and y in percent,
and a zoom of 1 to 4. Staff can set one by hand; the photo computer can find the rest. Only with `FACE_POINTS=on`: otherwise a claim
answers an empty list and a report keeps nothing.

1. **Claim.** `POST /gleamshelf/face-points/claim` answers `{ photos: [{ productId, imageUrl }] }`: the main photos of up to 20 products
   shoppers can see that have no point and have not been answered or cleared before, in product order. Send `{ after: <the last productId> }`
   for the next ones, until the list is empty. Nothing is reserved.
2. **Report.** `POST /gleamshelf/face-points/report` with `{ productId, imageUrl, point: { x, y, zoom } }`, or `point: null` when there is no
   face. A photo it could not look at is not reported, so it is offered again on the next run. `saved` is false when the answer was not used.

The first answer for a photo is kept and a person's choice always wins: a point staff set is never changed, and a photo whose point they
cleared is not asked about again. A new main photo is. Both routes need the app's token.

Table: `photo_face_looks`, and `photo_focus.set_by` (`person` or `app`), in the migration `20261223195754_face_points.sql`.

## Not done yet

- A badge in the sidebar with the number of drafts and of new photos waiting to be checked.
- Pushing straight from the Gleamshelf editor (today it is the `push` command).
- Other shops: the draft is shop-neutral; a connector for Shopify or WooCommerce is a second file next to `connectors/spinhobby.ts` in Gleamshelf.

## The shop assistant (talking avatar on the storefront)

The storefront's chat button asks `POST /assistant/ask` (public, 8 a minute per visitor). The question waits in memory for the shop's
Gleamshelf app, which runs the models on the shop's own computer for free:

- The app turns the assistant on or off with `POST /gleamshelf/assistant/profile` (its name, whether it talks, its portrait).
- It waits for questions with `POST /gleamshelf/assistant/claim` (a long poll of up to 25 s; waiting is what counts as online) and answers
  with `POST /gleamshelf/assistant/:id/answer` (the words, the products it is about, and the answer in its voice as a WAV).
- A visitor waits up to 20 s. If no app is answering, or it is too slow, the shop answers with text itself (`assistant/match.ts`: the
  products the question matches, and that the talking assistant is away).
- `GET /assistant` says whether it is on the site (`SHOP_ASSISTANT`, on by default except on the live site; staging counts as on) and answering now;
  `GET /assistant/audio/:id` plays an answer's voice for ten minutes; `GET /assistant/portrait` is its picture.

Nothing is stored: the queue lives in this one server's memory (Spin Hobby runs one), and the app sends its profile again when it reconnects.

## Updates for the Gleamshelf app (`src/modules/gleamshelf-updates`)

Each shop's Mac app (gleamshelf `installer/`) asks here whether there is a newer version. The app's code is not public, so:
- Each shop's app carries its own key: `gsu_...`, built into its disk image. The key is revocable, and only its hash is kept.
- Releases sit in the private `gleamshelf-releases` bucket, in parts under 50 MB (the bucket's limit). An app gets links to them that work for an hour, and downloads straight from storage, not through this API.
- Publishing and making keys need `GLEAMSHELF_PUBLISH_KEY` (24 characters or more) in this server's environment. gleamshelf's `npm run installer:publish` and `npm run installer:key` send it.

| Route | Who | What |
| --- | --- | --- |
| `GET /gleamshelf/updates/latest` | an app, `Authorization: Bearer gsu_...` | the newest published release `{ tag, sha256, size, notes, parts: [{ url, sha256, size }] }`, or `{ tag: null }` |
| `POST /gleamshelf/updates/keys` `{ shop }` | publish key | a new key, shown once |
| `GET /gleamshelf/updates/keys`, `DELETE /gleamshelf/updates/keys/:id` | publish key | list, revoke |
| `POST /gleamshelf/updates/releases` | publish key | starts a release: `{ tag, sha256, size, parts, notes }` in, an upload link per part out |
| `POST /gleamshelf/updates/releases/:tag/publish` | publish key | offers it, once every part is in storage at its size |
| `POST /gleamshelf/updates/releases/:tag/withdraw`, `GET /gleamshelf/updates/releases` | publish key | takes a bad release back (the one before is offered again); the list |

A published release is never replaced: a new build has a new tag. Without Supabase (`npm run dev:local`), the parts are kept in `LOCAL_UPLOAD_DIR` and served by this API, behind the same kind of signed link.

### Weekly counts (only when a shop switches them on)

The app keeps its own weekly counts on the shop's computer (gleamshelf `apps/local/src/usage.ts`, `npm run usage`). Sending them is off
by default; the shop owner switches "Share weekly counts with Gleamshelf" on in the app, after seeing exactly what would be sent. Then the
app sends one report a week with its update key:

- Counts only: the week (the date of its Monday), the app's version, listings made, photos cleaned, drafts sent to a shop, 3D models
  made, and the median seconds per listing (`null` in a week with no listing). Never photos, titles, product names, prices or customer
  data: there is no field for them, and any other field is dropped, never stored.
- Each count is a whole number with an upper bound (`USAGE_LIMITS` in `dto/usage.dto.ts`); the week must be a Monday within the last year.
- One row per key per week: a later report for the same week replaces the earlier one. Revoking a key stops its reports; deleting it
  removes them.

| Route | Who | What |
| --- | --- | --- |
| `POST /gleamshelf/updates/usage` | an app, `Authorization: Bearer gsu_...` (10 an hour per address) | `{ week, appVersion, listings, photos, draftsSent, models, medianSecondsPerListing }` → `{ saved: true, week }` |
| `GET /gleamshelf/updates/usage?weeks=12` | owner | newest week first: `{ week, shops, shopNames, listings, photos, draftsSent, models, medianSecondsPerListing }` (the totals of the shops that reported; the median is the middle of the shops' own medians). `shopNames` are the names the keys were made for |

### Sign-ups from gleamshelf.com

The website's "Get the app" form posts here. Nothing is emailed from this server; the owner reads the list and sends the download.

| Route | Who | What |
| --- | --- | --- |
| `POST /gleamshelf/signups` | anyone (5 an hour per address) | `{ email, shopName, sells, computer: 'mac' \| 'windows' \| 'both', news?: boolean, lang?: 'en' \| 'ja', heardFrom?: 'search' \| 'friend' \| 'shop_or_event' \| 'social' \| 'marketplace_group' \| 'other' }` → `{ saved: true }`, the same answer with or without news |
| `GET /gleamshelf/signups` | owner | newest first: the shop's details, `heardFrom` (null when they did not say), `news`, and with news the words of the news box the person ticked, in the form's language (`SIGNUP_CONSENT` in `dto/usage.dto.ts`), and when |
| `POST /gleamshelf/signups/:id/stop-news` | owner | for someone who wrote in to stop news: `news` false and the consent words cleared, the rest of the row kept → `{ stopped: true }`; 404 for an unknown id |
| `DELETE /gleamshelf/signups/:id` | owner | for someone who wrote in to be deleted: the row is gone for good → `{ deleted: true }`; 404 for an unknown id |

Asking for the download never needs agreeing to news (the owner's decision): `news` is its own box, not pre-ticked, false when left out.
A sign-up without news is kept with `news` false and no consent words; with news, the words of the box are kept. One row per email address
(lowercased): signing up again replaces the shop's details, the news choice and the time.

`heardFrom` is the person's own answer to the form's optional "How did you hear about Gleamshelf?": left out, `null` or blank is kept as
null, any other word is a 400. Signing up again replaces it only with a new answer; leaving it out keeps the earlier one. An API older than
the field drops it and takes the sign-up as before.

Nothing deletes a sign-up on a schedule: the owner stops
news for one or deletes it when the person asks (the admin's dashboard, Gleamshelf sign-ups). Tables: `gleamshelf_usage_reports`,
`gleamshelf_signups` (migrations `20261204150000_gleamshelf_usage.sql`, `20261205100000_gleamshelf_signup_news.sql` and
`20270103140000_gleamshelf_signup_heard_from.sql`), readable only by the service role.

Browsers: `https://gleamshelf.com`, `https://www.gleamshelf.com` and `GLEAMSHELF_SITE_ORIGINS` (its previews) may call the sign-up route
and nothing else (`app.setup.ts`).

