# How the server is organised

Read this once and you'll know where everything lives. It takes about 15 minutes.
If you're brand new, start with [`INTERNS.md`](INTERNS.md).

## The big picture

```
                    ┌──────────────────────────── this server (NestJS) ─────────────────────────────┐
 website (browser)  │                                                                               │
 admin pages        │  Controller ──► Service ──► Db ──────────────────────────► Postgres (Supabase)│
 cashier tool ─────►│  (the URL)      (the rules)  (SQL)                                            │
                    │                    │                                                          │
                    │                    └──► Integrations ──► Square · PayPal · Supabase Auth ·    │
                    │                         (outside world)    Resend (email) · Claude · Storage  │
                    └───────────────────────────────────────────────────────────────────────────────┘
```

The server has no screens of its own. It answers requests with JSON, and the website
(`spin-hobby` repo) turns that into pages.

## Folder map

```
src/
  main.ts            starts the server
  app.module.ts      lists every feature module (read this to see what exists)
  app.setup.ts       settings shared by the server and the tests: CORS, security headers, validation
  app.docs.ts        the /docs page
  load-env.ts        loads .env at start-up

  modules/           FEATURES: one folder per part of the shop
  integrations/      OUTSIDE SYSTEMS: the only code that talks to Square, PayPal, Supabase, ...
  common/            small shared helpers (errors, guards, validation)
  config/            SETTINGS: the only code that reads environment variables
  database/          the Db class, typed table rows, and the migration runner

supabase/migrations/ the database schema, as numbered SQL files
test/e2e/            tests that call real routes against a real (in-memory) Postgres
test/support/        helpers for those tests
scripts/             dev-local.mjs (npm run dev:local), the staging seed script and the payment sandbox check
                     (npm run payments:sandbox, docs/PAYMENTS-SANDBOX.md)
```

### The feature modules (`src/modules`)

| Folder | What it does |
|---|---|
| `catalog` | The public shop: product lists, filters, homepage content, categories |
| `checkout` | The shopper's checkout routes: config, price a cart, start a payment |
| `orders` | An order's life: price it (`QuoteService`; the pricing rules are plain functions in `quote-math.ts`), create it, hold stock, mark paid, expire it |
| `payments` | Charges the card through PayPal or Square and tells `orders` what happened |
| `webhooks` | Messages Square and PayPal send *to us* (payment finished, stock changed) |
| `square-sync` | Copies the Square catalog and stock into our database |
| `auth` | Who is signed in: login, sign-up, tokens, roles, the access guard |
| `account` | A signed-in customer's wishlist and restock alerts |
| `notes` | A signed-in customer's own notes on wishlist products |
| `store` | Shop-wide settings: shipping rates, free-shipping threshold, maintenance mode |
| `admin` | Everything staff do: dashboard, products, orders, homepage banners, events, categories, settings |
| `cashier` | The in-person tool: photo → Claude → new Square item |
| `ops` | Owner-only: AI spending limits, database size, the checklist of server settings (`setup-checklist.ts`: a new setting the owner must know about gets a line there) |
| `health` | `/health` checks for the host and for debugging |
| `sample` | Sample products for staging and local runs (never loaded in production) |

### Inside one module

Every feature module is laid out the same way:

```
modules/ops/
  ops.module.ts          the table of contents: which controllers and services this module has
  ops.controller.ts      the routes (URLs). Thin.
  ops.service.ts         the real work: rules and SQL
  dto/ai-budget.dto.ts   what the PUT /ops/ai-usage/:tool request may contain
```

Bigger modules (like `admin`) have one sub-folder per screen with the same shape inside.

## What happens to a request

Take `POST /admin/orders/42/ship` as an example:

1. **`requestContext`** (`common/middleware`) gives the request an id and logs it when done.
2. **Origin check and CORS** (`app.setup.ts`): browsers on unknown websites are refused.
3. **`RateLimitGuard`** (`common/guards`): too many requests from one IP → `429`.
4. **`AccessGuard`** (`modules/auth/access.ts`): reads the `Authorization` header, loads the user,
   and compares their role with the route's `@Access('staff')`. No token → `401`, wrong role → `403`.
5. **`AppValidationPipe`** (`common/validation`): checks the body against the route's DTO class.
   Wrong input → `400` with a readable message, before any of your code runs.
6. **The controller method** calls one service method.
7. **The service** applies the rules and runs SQL through `Db`.
8. **The reply** is JSON. Errors thrown anywhere go through **`JsonErrorFilter`**, which always
   answers `{ "success": false, "error": "…" }`.

## The six rules (and who checks them)

| # | Rule | Checked by |
|---|---|---|
| 1 | **Controllers only route.** A controller method validates nothing itself and calls one service method. No SQL, no business rules. | Code review |
| 2 | **Services own the rules and the SQL.** SQL stays next to the logic that needs it. | Code review |
| 3 | **Every request body or query has a DTO class** with a doc comment on each field. | Code review, `/docs` |
| 4 | **Only `integrations/` talks to outside systems** (Square, PayPal, Supabase, email, Claude). | Code review |
| 5 | **Only `config/` reads environment variables.** Everyone else imports a named function like `squareLocationId()`. | **Lint** |
| 6 | **Throw `AppError` for problems a user should see.** Anything else becomes a logged `500` with a request id. | Convention |

Also enforced by lint: no `any` (type database rows in `database/rows.ts`; outside payloads use
`ExternalJson`), no forgotten `await`, and no `console.log` (use Nest's `Logger`).

## Key building blocks

### Access levels

Put `@Access('…')` on a controller (applies to all its routes) or on a single route:

| Level | Who may call it |
|---|---|
| `public` (default) | Anyone. If they're signed in, we still know who they are. |
| `user` | Any signed-in account |
| `staff` | Staff or owner |
| `owner` | Owner only |

Get the signed-in person in a controller with `@CurrentUser() user: AppUser`.

### DTOs and validation

A DTO is a class listing what a request may contain. Decorators say what's valid and carry the
exact error message:

```ts
export class ShipOrderDto {
  /** The carrier's tracking number; it is emailed to the customer. */
  @Text('trackingNumber', 200)   // required text, trimmed, max 200 characters
  trackingNumber!: string;

  /** e.g. `Canada Post`. */
  @OptionalText(100)             // optional; blank becomes null
  carrier: string | null = null;
}
```

The building blocks (`@Text`, `@OptionalText`, `@PositiveInt`, `@Flag`, `@EmailAddress`, or `@Rule(fn)` for
anything custom) live in `src/common/validation/decorators.ts`; the rules behind them are in `rules.ts`.
Fields the DTO doesn't list are ignored. The doc comments feed the `/docs` page.

### Errors

```ts
throw new AppError('Only paid orders can be shipped.');         // 400 (default)
throw new AppError('Order not found.', 404);
throw new AppError('Checkout expired.', 409, 'ORDER_EXPIRED');  // optional machine-readable code
throw notFound('Order');                                         // shortcut for "Order not found." (404)
```

The message is shown to the user as-is, so write it for a shopper or staff member, never for developers.

### The database

- **`Db`** (`database/db.service.ts`) is our thin wrapper over the Postgres driver:
  `many(sql, params)` returns rows, `one(sql, params)` returns one row or `null`, `exec(sql, params)`
  runs a statement, `transaction(fn)` makes several statements succeed or fail together.
  Always pass values as parameters (`$1`, `$2`, …), never paste them into the SQL text.
- **Where a query goes: always in the service file**, next to the code that uses its rows, so there is one place to
  look. A query used more than once in that service becomes a named constant at the top of the file, with a comment
  saying what it returns (for example `JOBS_WITH_PRODUCT` in `admin/imports/describe-jobs.service.ts`). No separate
  `.sql` files. A query another service also needs is exported from the service that owns it (for example the order
  JSON snippets in `orders/order-history.service.ts`). Connectors in `integrations/` never query the database: when one
  needs stored data it asks a small service through an interface (see `EbayTokenStore` in `ebay.client.ts`). The sample
  data loader (`modules/sample/seed.ts`) is development tooling and keeps its own inserts.
- **`database/rows.ts`** has a TypeScript type for each main table. Use them as the type argument:
  ```ts
  const order = await this.db.one<Pick<OrderRow, 'id' | 'status'>>(
    'select id, status from public.orders where id = $1', [id]);
  ```
  What the driver returns: bigint and numeric columns are numbers, timestamps are ISO text, jsonb is
  already an object.
- **Migrations** live in `supabase/migrations`, named `YYYYMMDDHHMMSS_what_it_does.sql`. The server
  applies new ones when it starts (`MigrationService`). To change the schema, **add a new file**.
  Never edit one that already exists.

### Settings (environment variables)

All settings are read in `src/config/*.config.ts` (`square.config.ts`, `supabase.config.ts`, …),
each as a small function with a comment saying what it's for and its default. To add a setting:
add a function there, add a line to `.env.example`, and use the function. A test fails if a setting is
missing from `.env.example`, and lint fails if you read `process.env` anywhere else. On start the server
also warns about badly formatted values (`config/validate-env.ts`).

### Integrations (`src/integrations`)

| Folder | Talks to |
|---|---|
| `square` | Square, through two clients: `SquareHttpClient` (plain `fetch`: payments, orders, refunds, catalog sync) and `SquareCatalogClient` (the official SDK: the cashier tool's searches, item edits and stock counts) |
| `paypal` | PayPal: create and capture orders, refunds, webhook verification |
| `supabase` | Supabase Auth: sign in, sign up, password reset |
| `storage` | Photo uploads (Supabase Storage, or the local disk in development) |
| `email` | Resend: confirmations, shipping notices, restock alerts |
| `easypost` | EasyPost: courier rates at checkout, and buying shipping labels (Admin > Orders, off without `SHIPPING_LABELS=on`) |
| `sentry` | Optional error reporting |

Keep these dumb: they translate between our code and the outside service. Business decisions
("is this refundable?") belong in a module's service.

## Following the money: checkout

```
1  POST /cart/quote        price the cart: item prices, shipping, tax, and warnings (out of stock, limits…)
2  POST /checkout/intent   re-price on the server, create a pending order, HOLD the stock,
                           and start the payment with PayPal or Square
3  (shopper pays in the PayPal or Square card form on the website)
4a POST /paypal/capture    or
4b POST /square/payments   charge it, then OrdersService.markPaid(): order becomes `paid`
                           (or `preorder_reserved`), a confirmation email is sent
5  webhooks                Square/PayPal also tell us; we ignore duplicates
```

The server never trusts prices from the browser: step 2 always recalculates from the database.

### What a parcel weighs, and what shipping it costs

`ShippingRatesService` prices a cart as one parcel. Each part of an item's packed size (weight, length, width, height) comes from the
product, else the nearest category that has it, else the shop's default (`shipping/packed-size.ts`). Staff endpoints
(`AdminShippingService`) use the same sizes and rates:

- `GET /admin/shipping/packed-sizes`: how many visible products use their own size, their category's, or only the shop's default, with
  the list of the last ones and the shop categories whose size would cover them. A product counts as having its own size when any part
  of it is set.
- `PUT /admin/shipping/packed-sizes`: saves the own size of up to 200 products at once, all or none.
- `POST /admin/products/:id/shipping-range`: the cheapest courier's full price for one of the product to a few fixed places, before the
  free-shipping rule. It asks EasyPost (kept for 20 minutes, like checkout's), buys nothing, and says when it is the shop's flat price.

### Where a product lives: Square or our database

Every product is one row in `catalog_products`, and `source` says where it is managed: `square` (synced from Square) or `manual` (added in the admin, id starts with `manual-`). The admin list shows this, where its photos are kept (`photoSource`: Square, our storage, elsewhere, none) and whether it is on the website.

- **Show / hide** (`PUT /admin/products/:id/visibility`): sets `is_visible`. For a Square item it also adds or removes the "not for the website" category *in Square* (`SquareCatalogClient.setItemHidden`), so Square and the website agree. The product is never deleted.
  - **What Square says is hidden** is decided in one place, `integrations/square/visibility.ts`, and used by the sync, the webhook refresh and the toggle: the item carries our "not for the website" category, **or** Square itself says so (online visibility "Hidden", or the item is not sold at our location). Our toggle can only write the category, so showing an item that Square itself hides returns a clear 409 ("show it in the Square Dashboard") instead of silently doing nothing. The sync log line reports how many items are hidden.
- **Move to Square** (`POST /admin/products/:id/transfer-to-square`, owner only; `ProductTransferService`): creates the item in Square, copies the photos and stock, carries over what only we hold (metadata, rewards rules, wishlists, shoppers' notes, restock alerts), marks the old row as replaced (`replaced_by` points at the new id), then deletes its photo files from our storage and finally the old row itself, so the product exists once. Past orders keep their own copy of the name, price and photo, so they are unaffected; `moved_products` keeps which Square variation each old id became, so a refund that restocks such an order adds the unit to Square's count. Before anything is deleted here it **checks the copy** (as our database sees it after a sync: name, price, stock, photo count, hidden state). If the check or any step fails, it **reverts**: the copy is deleted from Square again (`SquareCatalogClient.deleteItem`) and the product stays exactly as it was. If Square will not delete the copy, `replaced_by` stays on the old row so the next try reuses it instead of making a second one. Photos are only deleted after Square has accepted all of them and the check passed. The move is refused (409 `OPEN_CHECKOUT`) while an unpaid order for the product is open, and (409 `PREORDERS_TO_SHIP`, naming the orders) while a paid pre-order of it has not shipped: its units are kept back here, and Square would sell them to others; while it runs the product can't be bought, and if its stock changes meanwhile the move is undone. A payment that arrives after the move, for an order cancelled before it, takes nothing off Square's count: the "Paid after it was cancelled" email names those units, and staff take them off in Square. A move cut short by a restart leaves the product off sale until **Move to Square** is pressed again.
- **Staying up to date:** the app updates its own rows right after each action, and Square's `catalog.version.updated` webhook asks `SquareSyncService.requestSync()` for a (debounced) re-sync, so edits made in the Square dashboard show up within seconds. The 15-minute sync is the safety net. After each sync, `PhotoCleanupService` finishes any move that stopped before cleanup (photos, then the old row).

### Photos of a Square product

They live in Square only (nothing is kept in our storage). Square has no per-photo "hidden" flag, so a photo is **shown** when it is in the item's photo list (`image_ids`, first = main) and **hidden** when it is taken out of that list: the picture stays in Square's catalog and can be put back. `hidden_photos` only remembers which pictures belong to which product, and their alt text, which the sync puts back when a photo is shown again. Editing never overwrites: the editor's result is uploaded as a **new** photo in the original's place and the original is hidden. A photo is deleted from Square only by `DELETE /admin/products/:id/photos/:imageId`, which the admin presses explicitly. `GET /admin/photo-proxy` hands a Square-hosted picture to the browser editor (browsers will not let a page edit another site's picture); it only fetches Square's own picture host. See `SquarePhotosService`.

**What Square gets** (`cashier/image-processing.ts`): a photo that is already finished goes as it is, without being unpacked: a JPEG or PNG of at most the shop's photo size and 5 MB, in sRGB, with nothing in the file but the picture (`finished-photo.ts`). This holds for edited photos and for a new product's see-through PNGs (those are unpacked once, only to see whether they are see-through). Every other photo is made again (upright, scaled down, and without what the camera wrote into the file, its location included); one the server cannot read is refused, never sent as it came. The photo size is `store_settings.photo_max_side` (Admin > Settings: 2048, 3072 or 4096 px on the long side; a photo is never enlarged). It is null until the owner chooses: the admin then uploads at the sizes it used before there was a setting (1200 px, and 1600 px for a photo added to a Square product), because bigger photos need more memory (one of 3072 px about 100 MB while it is worked on, one of 4096 px up to 190 MB: look at the server's memory before choosing), and the server's own limit is 3072 px. It is read through `StoreService.photoSide()` by whatever sends a photo to Square; one photo added to a Square product can ask for another size (`maxSide`). Photos composed on a background stay at 3072 px (`compose-photo.ts`). A new product's JPEGs are always made again, because their plain edges are trimmed, unless `PHOTO_FORWARD_JPEGS=on`. Work that unpacks a photo takes turns through `oneAtATime` (`common/photo-queue.ts`), so those photos are never unpacked two at once; put new photo work in it too. The files of photos that wait their turn are in memory meanwhile. eBay's own copy (`ebayCopy`) is always a JPEG on white and is never made smaller: a finished JPEG of at most 4096 px goes as it is, whatever photo size the shop chose, and any other photo is made again. The AI is always shown a copy of at most 1200 px (`photoForAi`), whatever is uploaded: it is paid by the size of the picture.

### A product's 3D model

Staff can give a product a 3D model to turn round on its page and see at real size (AR). Where the model files are kept is not decided yet, so the shop stores only the **web address** of the file, never the file: it does not fetch it, and no API response carries its bytes. One model per product, in `product_models` (keyed by `square_item_id`, apart from `product_images`, which the Square sync writes again): `model_url` (a `.glb`), `kind` (`box` built from photos of the box's faces, `scan` measured from many photos, `ai` made by AI from photos), `label` (the sentence shoppers always see with the model, saying what it is), `height_mm` (the item's real height; null when not known, and then the website offers no AR), `poster_url` (an optional still picture) and `hidden` (kept but not shown).

- **Shoppers:** the `storefront_products` view's last column `model` is `{ url, kind, label, heightMm, posterUrl }` for a product whose model is not hidden, else null; every public product (`GET /products`, `GET /square/catalog/:id`, ...) then has `model`, and has no `model` key otherwise. The model is never one of `images`.
- **Staff** (`AdminProductModelsController`, `ProductModelsService`): `GET /admin/products/:id/model` (the model with `hidden`, or null), `PUT /admin/products/:id/model` with `{ url, kind, label, heightMm?, posterUrl?, hidden? }` (the whole model each time; left out is null / not hidden) and `DELETE /admin/products/:id/model`. Addresses must be `https://` and at most 2,000 characters (outside production `http://localhost` and `http://127.0.0.1` too, for local testing; staging runs as production), `url`'s path must end in `.glb`, `label` is 10 to 300 characters, `heightMm` a whole number from 5 to 3000 or null. The rules are in `admin/products/product-model.ts`.
- **Made by the photo computer:** staff can ask Gleamshelf to find photos of the item and make an `ai` model, written here hidden when the product has no model or a hidden one (a shown model stays until staff use the new one with `POST /admin/model-jobs/:jobId/use`); see "3D models of products" in `docs/GLEAMSHELF.md`.

### Polishing product photos (`POST /cashier/polish`)

Everything that costs money is a separate, optional step the admin ticks; nothing runs by default. **Free:** cutting a product out of a plain green backdrop (a chroma key in `photo-polish.ts`, no AI) returns a transparent PNG cropped to the product; the backdrop is only removed if the photo's border really is green. **Paid (Claude, about 1.4-2 cents):** finding shop price stickers so they can be painted over, and writing the title/description. Asking for both sends `findStickers=true` to `POST /cashier/identify`, one request that costs less than two. When the sticker boxes are already known they are sent to `/cashier/polish`, which then makes no AI call. Photos with transparency keep it all the way to Square (`processForSquare`); the storefront draws the background and shadow behind them.

### Stock and holds

- For items synced from Square, **Square owns the stock count** (we copy it in with the sync and
  the inventory webhook). For hand-entered products, **we own it** and take sold units off when
  an order is paid.
- When a shopper starts checkout, their items are **held** for `ORDER_HOLD_MINUTES` (30). Available
  stock everywhere is `stock − holds`, so two people can't buy the last one.
- A paid **pre-order of a hand-entered product** takes nothing off our count. Its units are kept back from everyone else
  (`RESERVED_PREORDER`, `orders/reserved-preorder.ts`) until the order ships, which takes them off the count (a refund of the shipped order
  with "put back on sale" adds the same units back). So when the
  stock arrives, staff enter **every** unit they have; the product's admin page says how many the shop keeps back. Product
  pages show the count itself, so one can still say "in stock" until the cart refuses it.
- **Square never hears of a PayPal sale**, so its next stock update puts the sold unit back in our copy of the count. With
  `HOLD_PAYPAL_UNITS=on` (off by default) quotes and checkout keep such a unit out of reach until its order is shipped,
  refunded or cancelled, or 30 days after payment (`orders/outside-square.ts`, the rule the oversell alerts always use).
  Staff then lower Square's count when they ship the order: before that the unit is taken off twice, and if nobody does it
  the unit is for sale again. Product pages show the snapshot itself, so one can still say "in stock" until the cart or
  checkout refuses it.
  - An in-stock unit bought **together with a pre-order** is held too, until the whole order ships: for 30 days after its
    payment or after the end of the latest release month among its pre-orders, whichever is later, and for 180 days after
    payment when a pre-order has no release month. The month is read from the product as it is now.
  - An order whose items were recorded as back on sale (`orders.restocked_at`) holds nothing. Only the refund that completes
    an order's refund can put its items back, and then all of them.
  - **Limit:** a part refund does not say which units it was for, so the order keeps holding all of them until it ships, is
    refunded in full or runs out of time. A unit held for nothing is better than one sold twice.
  - The same orders are the ones the oversell alerts suspect, whether the setting is on or off.
- **A found item can be kept for the shopper who asked for it.** With `ITEM_HOLDS=on` (off by default), staff answering a request
  in Admin > Requests may pick one of the people waiting and 1 to 7 days. Their email's link carries a token (only its hash is
  stored, in `item_holds`), and until the time passes that unit counts as held for every quote and checkout without the token
  (`orders/item-holds.ts`). Shoppers' pages show the item as sold out with `kept: true` while no other unit is left.
  - A hold never creates stock: a unit sold at a booth meanwhile is gone for its shopper too, and Admin shows the hold as broken.
    With several holds and too few units, the first kept is served first. Each shopper can only have their own kept
    unit and what no hold needs. A product moved to Square takes its holds along.
  - A checkout made with the token is linked to the hold, which is not counted beside that order. The payment closes it; an order
    let go unpaid gives the unit back to the hold. Nothing ends a hold on a timer: the queries compare the times.
  - The email with the link never waits in the email queue. If it is refused, nothing is kept and the request waits again.
- A background job cancels unpaid orders after the hold ends, except one whose charge is unsure (asked for, with no
  definite answer yet): that one keeps its items and its code use held, with no time limit, until the provider answers
  or staff cancel it (`orders/unsure-charge.ts`). A payment arriving for an expired order is refused (`ORDER_EXPIRED`)
  *before* any card is charged.
- **Stock is re-checked before every charge**, however young the order (`OrdersService.assertCapturable`): available is
  the stock snapshot minus everyone else's holds. A hold only keeps other online shoppers away; a unit sold at the
  counter lowers the snapshot (Square's inventory webhook) during the hold. If the order no longer fits, it is cancelled
  (`sold_out` in its history) and the buyer is told the item just sold, without being charged. A retry of an order
  whose charge was already asked for (`capture_started_at`, below) is re-checked too, but when it no longer fits the
  provider is asked first (`PaymentRecoveryService.chargeAtProvider`), since the first charge may itself have lowered
  Square's count: if the provider holds the money, the retry goes on and the payment key returns the first answer; if
  it certainly holds nothing (the first charge never reached it), the order is cancelled as sold out with nothing
  charged; with no certain answer the order keeps its hold (`PAYMENT_UNCONFIRMED`) and the payment check settles it.
- **A charge in progress is marked.** Right before asking Square, PayPal or the test payment for money,
  `OrdersService.beginCapture` checks the order is still pending and stamps `capture_started_at` in its
  `provider_metadata`. From then on the order is only cancelled by a definite "no" from the provider, or by staff once
  its charge has had no answer for 15 minutes (`OrdersService.cancelUnpaid`); the hold running out never cancels it
  (`orders/unsure-charge.ts`). A cancelled order stays in the payment check until the provider says it took nothing, for
  a week from its cancel at most. A payment that still lands is recorded late, by the check or by the provider's signed
  webhook (whatever the check was told before), marked in the admin and emailed to the owner and staff as "Paid after it
  was cancelled" for a decision (`orders/paid-after-cancel.ts`). A completed payment that is not recorded is logged.
- **A webhook or a retry is not the last word.** What a payment webhook carries, or what the payment key gives back to a
  repeated attempt, can be older than a refund made since, so the provider is asked for the payment as it is now
  before it is recorded (`PaymentRecoveryService.paymentNow`). A webhook whose payment could not be recorded is answered
  503 and taken again when the provider sends it again.
- **Only a person settles some answers.** A payment of another amount, or one already refunded at the provider, is never
  recorded as an ordinary paid order: the admin and the alert email say what the provider holds (`needs_person`). No
  webhook or retry overrides that. When the order is cancelled and the provider still holds some of the money, the owner
  and staff get one "Payment to settle" email and `/health` counts the order until the provider says the rest was
  returned, for a month at most (`orders/held-payment.ts`).
- **A Square payment recorded after the fact is dated when Square took it** (`paid_at`; `payment_recorded_at` in its
  metadata is when the shop learned of it), so a stock count Square sent in between is known to include the sale.
- **A refund with no certain answer stays pending.** Only a final refusal (the rule charges go by,
  `payments/square-answers.ts`) marks a refund failed. A timeout, a 5xx or a conflict keeps it counted as refunded, staff
  are told it is not confirmed yet (`REFUND_UNCONFIRMED`), and the next request for the order finishes it with its own
  key before anything else (`OrderRefundsService`). If the provider turns our keys down on that repeat, it still waits.
- **A refund the provider accepted is not done until it says COMPLETED.** Until then its row stays pending, a
  `refund_pending` event holds the provider's id for it, staff read `REFUND_PENDING`, and the buyer is not emailed, no unit
  goes back on sale and the order can't be shipped or handed over when the refund covers all that is left (its label is
  "Refund pending", `refundingRest` in `admin/orders/order-stage.ts`). It is then looked up, never sent again, by the next
  request for the order and by `RefundCheckService`, every `REFUND_CHECK_INTERVAL_MINUTES` (default 5; 0 = never). One that
  ends FAILED, REJECTED or CANCELLED is marked failed (`refund_failed` event), no longer counts, and can be refunded again;
  when the check found it, the owner and staff get one "Refund did not go through" email.
- **A refund puts back what the payment took.** A hand-entered unit that was already gone when the payment arrived is
  noted in the order's `check_stock` event, and the refund does not put it on sale. A unit it does free goes first to a
  paid, unshipped order that was short of it (a `stock_moved` event on both), and only then on sale
  (`orders/short-stock.ts`). The refund, cancel and restock answers then say which orders got units and how many went on
  sale (`unitsWent`).
- **The buyer's open checkout learns how an unsure payment ended.** For a buyer who proves the order is theirs (the
  tab's `holdToken` or their account), `POST /cart/quote` carries `paymentChecking` while their charge is unsure, then
  `paymentSettled` (`QuoteService.ownSettled`, about the latest of their orders this quote is about, and only that
  one) for a day once it is settled (a payment recorded late: once the shop recorded it): which order, paid or not, and
  what it bought. A paid one names the unit and the code it took as theirs instead of "sold out" or "used up", and the
  website ends on the order's confirmation. Without proof the answer is unchanged. A new checkout with the same
  `holdToken` for an item of an order whose payment was recorded late is refused with that quote (`CART_CHANGED`): the
  website sends the token only until it has heard. A quote sent with `aboutOrder`, the number of the order a tab is
  still waiting on, also says how that order's payment stands (`QuoteService.ownPayment`: paid, refunded, unpaid or
  still being checked), however long ago it was made and whatever was ordered since. It answers null without the same
  proof, and when the shop itself doesn't know.
- **A declined card frees the item.** When Square refuses the card (error category `PAYMENT_METHOD_ERROR`, or a payment
  answered `FAILED`/`CANCELED`), the order is cancelled (`payment_failed`) and its hold and code use are released, so
  the buyer's next Pay press (a new checkout) gets the item. A final refusal of the request itself
  (`payments/square-answers.ts`) does the same, only on the order's first attempt, with no newer one started. When the
  outcome is unknown (a timeout, a 5xx), the order and its hold stay: the money may still move.
  PayPal is treated the same way: a definite refusal (a 4xx whose issue is
  `INSTRUMENT_DECLINED`, `TRANSACTION_REFUSED` and the like, captures all `DECLINED`/`FAILED`, or an order PayPal never
  completed; see `payments/paypal-refusal.ts`) cancels the order at once; a timeout, a network error or a 5xx is left
  to the payment check.
- **A declined order is closed at Square too** when `SQUARE_CANCEL_DECLINED=true` (off unless set): after the shop
  cancels the checkout for a decline, or the payment check lets one go because Square holds only failed payments,
  `SquareOrderCloser` reads the Square order (RetrieveOrder) and moves it to `CANCELED` with its current version
  (UpdateOrder), once. Best effort: a failure is logged and changes nothing. A failed cancel is never retried (the
  payment check does not look at an order the shop already cancelled), so staff cancel that order in Square's dashboard
  when the log says "could not cancel its Square order"; on shutdown the server waits up to 10 seconds for cancels
  still under way. It has only run against a stand-in for Square.
- **The same buyer checking out again replaces their earlier unpaid checkout** when it shares an item or carries the
  same code (the browser closed, a 3-D Secure step or the PayPal window abandoned, then the cart changed): it is
  cancelled (`superseded`) inside the new checkout's transaction. A signed-in buyer is known by their account, a guest
  by the tab's `holdToken` (`orders/own-hold.ts`; an email address is not proof of who someone is). One whose charge was
  started is never replaced: while that charge is unsure, a new checkout for its items or its limited code is refused
  (`PAYMENT_UNCONFIRMED`). A guest without the token (another browser, or a closed tab) finds the items held until the
  hold ends.
- If Square's order call fails before the charge, the order is cancelled so the buyer can check out again, unless a
  charge for it was started meanwhile by another request for the same order (a double press).
- **One payment key per order** (`spin-hobby-payment-{orderId}` for Square, `spin-hobby-capture-{orderId}` for PayPal)
  keeps double charges impossible: a retry returns the first answer, and trying again after a decline means a new
  order with a new key while the old order can no longer be charged. The reasoning is written where the key is built
  (`PaymentsService.captureSquare`).
- A sale that Square hasn't reported back yet still counts until the next sync or webhook passes it.

### Discount and points codes

- **Kinds** (`discount_codes.kind`): `percent` and `amount` take money off the goods. `shipping` ("Free shipping") takes nothing off
  them: the order's cheapest shipping option is free and dearer ones cost only the difference, exactly as when the goods reach the
  free-shipping amount (`shippingOptions`), and tax is on the goods plus the shipping really charged. Such a code has no value of
  its own: the server stores 1. Minimum order, dates, use limit, once per customer and on/off work as for the other kinds.
- An order with a free-shipping code keeps it in `discount_code` with `discount_cents` 0, so **never read "a code was used" from
  `discount_cents`**. Order answers and receipts that show the code ask for `free_shipping_code` (`free-shipping-code.ts`; sent
  only when true) and show "Free shipping" beside the code; a quote says it as `discount.freeShipping`.
- On a **pickup** order a free-shipping code is refused with a plain message (pickup is already free), so it is not used up for nothing.
- A code's `uses` never passes `max_uses`. **Creating a checkout** with a code takes a per-code lock (after the stock
  locks) and counts open checkouts that carry the code, inside their hold, toward its limit. A shopper whose code is
  taken that way gets `CART_CHANGED` with the quote saying "That code has been used up." and sees the new price before
  paying.
- **Right before the charge**, `beginCapture` claims the use: it adds one to `uses` only if that stays within
  `max_uses`, and marks the order `code_claimed`. If the code is used up by then (an older checkout whose hold had
  lapsed, or one from before this rule), the order is cancelled (`code_used_up`) and the buyer is told
  (`DISCOUNT_USED_UP`) **without being charged**: nobody pays a price they did not see.
- **"One use per customer"** (`once_per_customer`, off unless the owner turns it on for a code): the quote refuses the code
  ("You've already used this code.") when a paid order with it has the same email (in any capitals) or the same
  signed-in account. A refunded order still counts, as it does in `uses`; unpaid and cancelled ones don't. With no email yet
  and nobody signed in, the code applies. It is asked again when the checkout is created (`CART_CHANGED`) and by
  `beginCapture` before the charge (`DISCOUNT_USED_UP`), where another order of theirs whose charge is under way counts too.
- A cancelled order (declined, replaced, sold out, expired) gives its claimed use back.
- **A read-only check of the counts** (`CodeUsesCheckService`): an order that crosses a deploy or a rollback between the old
  way of counting (when paid) and this one can leave a count one off. At start-up the log names every code whose `uses`
  differ from the orders holding a use (paid ones, and open checkouts that claimed one; search for "Discount code uses"),
  and `GET /health` shows how many under `checks.discountCodes` (not which: that page is public). Nothing is rewritten.
- `markPaid` counts the use only for an order that did not claim it (a late payment for an expired checkout), and
  never past the limit. If the limit was reached meanwhile, the money has already moved at the price the buyer saw:
  the order stands, the code is not counted again, and `code_over_limit` in the order's history tells the owner.
- The cashier tool keeps in-person-only items (convention one-offs) off the website by putting them in a special Square category (`CASHIER_CATEGORY_ID`). The sync still copies them, but marks them not visible, so the shop never shows them and the admin lists them as "hidden".
- An item archived in Square ("Zero & hide", or by hand there) is copied too, and is hidden until it is unarchived.
- A stock count from Square's webhook is used only for the shop's own location, and only when it is not older than the count already held.
- The sync hides products deleted in Square (never hand-entered ones, nor one added while it was reading), unless that would hide more
  than `SQUARE_SYNC_RETIRE_MAX_RATIO` of them: that looks like a mistake, so it's skipped.

## Slowing down guesses

Beside the limits per IP address (`common/guards/rate-limit.guard.ts`), two counters look at what is being tried. Both are off with
`THROTTLE_DISABLED=true`.

- **Passwords, per account** (`auth/password-tries.ts`, `common/guards/failure-backoff.ts`): after 10 wrong passwords in 15 minutes
  for one email, from any addresses, `POST /auth/login` answers 429 `TOO_MANY_TRIES` with `Retry-After` for 1 minute, then lets one
  try through, and waits 2, 5 and then 15 minutes after each further wrong one. An hour without a wrong password starts it again. An
  email that has no account is answered the same. An address where the account signed in with its password, set one (a reset link, or
  sign-up), or used a session (`GET /auth/me`, `POST /auth/refresh`; so also Google and Discord, and a session from before a deploy)
  in the last 30 days has a count of its own, so someone else's guesses don't keep the owner out there. After a deploy a browser that
  is signed out is not recognised until it signs in or sets a new password. Only the answer "wrong password" counts, never an outage or Supabase's own limit. Google, Discord and the password reset are not affected.
- **Discount codes that do not exist, per address** (`discounts/unknown-codes.ts`): each distinct code counts once. After 15 in an
  hour the ones already sent are answered without a look-up; after 40 only codes that address has had right are looked up, and any
  other is answered "That code isn't valid." The cart is always priced and checkout is never blocked.

An IPv6 address counts as its /64 network. Emails, codes and addresses are kept only as keyed hashes, and the log line written when a
limit is first reached names none of them. The counters are in memory: **they start again on every deploy and restart, and each
process has its own**.

## One copy of the server at a time

The server is built to run as **one instance**. Three things live in that one process's memory, so a second
instance (Render's "scale to 2") would not share them:

- **Rate limits** (`common/guards/rate-limit.guard.ts`): each instance would count on its own, so every limit doubles.
  The same goes for the counters under "Slowing down guesses".
- **The timers**: the Square sync, the eBay order check and reconcile, and expiring unpaid orders
  (`square-sync.service.ts`, `ebay-sync.service.ts`, `orders.service.ts`). Each instance would run its own.
- **In-process signals** (`common/inventory-events.ts`, `common/photo-events.ts`): only heard on the instance that sent them.

Before running two instances, move the rate limits and signals to something shared (Postgres or Redis) and give
each timer a database lock so one instance does the work. Until then, scale up (a bigger instance), not out.

## Testing

| Kind | Where | Speed | Use it for |
|---|---|---|---|
| Unit tests | `src/**/*.spec.ts`, next to the code | about 1 s total | Pure logic: validation rules, formatting, small helpers |
| End-to-end tests | `test/e2e/*.e2e-spec.ts` | about 30 s total | Whole routes: send a real HTTP request, check the reply and the database |

The e2e tests start the real app on an in-memory Postgres with the real migrations. Payment, email,
Square and Claude calls are faked, so tests need no network and no accounts. `test/support/shop.ts`
gives you a ready shop (`startShop()`): sample products and three signed-in users (`owner`, `staff`,
`shopper`). Look at any file in `test/e2e/` to copy the pattern.

One special test, `test/e2e/routes.e2e-spec.ts`, lists **every route** with its access level. If you add,
remove or change a route on purpose, update that list in the same commit; if it fails and you didn't
mean to change a route, you've found a mistake.

## Where does X go? (cheat sheet)

| I need to… | Put it in… |
|---|---|
| Add a URL | The module's `*.controller.ts` (and a DTO if it takes input) |
| Add a business rule or SQL | The module's `*.service.ts` |
| Talk to a new outside service | A new folder in `src/integrations/` |
| Add a setting | `src/config/` + `.env.example` |
| Change the database | A **new** file in `supabase/migrations/`, then update `database/rows.ts` |
| Share a tiny helper between modules | `src/common/` (only if two modules really need it) |
| Add a whole new feature | A new folder in `src/modules/` with a `*.module.ts`, then list it in `app.module.ts` |
