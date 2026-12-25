# Shop time

Every "day" and every printed time in the shop is Calgary's wall clock. One file defines it:
`src/common/shop-time.ts`. The website has the same rule in its own `src/shopTime.js`.

## The rule

Alberta stopped changing its clocks in 2026 (Bill 31). The clocks went forward on 2026-03-08 and did not go back
on 2026-11-01, so Calgary is at UTC-6 all year from 2026-03-08 09:00 UTC. The IANA time-zone database has recorded
this since release 2026c (July 2026).

A runtime's time-zone data is only as new as its release. On the owner's PC, Node 24's bundled data is 2025b and
still puts Calgary at UTC-7 from 2026-11-01. The live API's `node:22-slim` image, the database, and every shopper's
browser each have their own copy, and any of them may be just as old. So the rule is written into the code instead
of read from that data:

- from `SHOP_FIXED_SINCE` (2026-03-08T09:00:00Z) on, the offset is `SHOP_FIXED_OFFSET_MINUTES` (-360);
- before then, the runtime's own data for `America/Edmonton` is used, since every copy agrees about the past.

The packing slip, the orders export (its rows and its file name), shop days (`src/common/shop-day.ts`), emails
that print a date, and every SQL day expression use this rule. SQL uses `shopWallSql(instant)` and
`shopInstantSql(wallTime)`. Each one writes a `case` that applies the fixed offset with `at time zone interval '-06:00'`
from the change on, and asks the database's zone data only for earlier moments. This needs no migration, and stored
rows are not touched. `test/e2e/shop-time.e2e-spec.ts` checks that the database gives the same day as the code.

Times are labelled "Calgary time", never with an abbreviation. Old data says MST, current data says MDT, and
some tools print CST, so an abbreviation would be wrong somewhere.

`GET /health` has a `shopTime` line. It says whether Node's and the database's own data agree with the rule for
December 2026. The line is for information only and never fails readiness. When it says "out of date", the runtime
needs newer time-zone data (a newer Node or image, or a database update), but shop time is already correct.

If Alberta changes its clocks again, change `SHOP_FIXED_SINCE` and `SHOP_FIXED_OFFSET_MINUTES` here and in the
website's `src/shopTime.js` at the same moment. The test on each side (`src/common/shop-time.spec.ts`,
`scripts/shop-time.test.mjs`) checks that both hold the same value.

## A time sent without a zone

Every request that takes a moment reads it through `src/common/shop-moment.ts`: a sale's start and end, a banner ad's, the
announcement's and the sponsor badge's start and end, a discount code's dates and a points offer's end.

- An exact ISO time (ending in `Z` or an offset such as `-06:00`) is kept as sent. The website always sends these.
- A time **without** a zone (`2026-12-26T09:00`) is shop time: 9 a.m. in Calgary. Before this rule it was read on the
  server's own clock, which on the owner's PC is Calgary with stale data (UTC-7) and on the live server is UTC.
- A date alone (`2026-12-26`) names that whole day, shop time. As a **start** it is the midnight that begins the day; as an
  **end** (every `endsAt` above) it is the midnight that ends it, 00:00 on Dec 27, so "ends 2026-12-26" keeps the last day
  as a pre-order's order-by day does. Both used to be midnight UTC, 6 p.m. the evening before in Calgary, so a plain end day
  lost the whole day it named.
- Anything else (`Dec 26, 2026`, an impossible day) is refused with a 400 that says how to write the time.

Requests that take a plain day already meant a shop day and are unchanged: a suspension's last day (it ends at midnight
after that day, Calgary time), the orders export and audit periods, and "added between" in the product search.

A pre-order's order-by day is a plain day too (`order_by_date` in `PATCH /admin/products/:id`, `orderByDate` in
`POST /admin/products` and `POST /admin/products/quick-add`): `YYYY-MM-DD`, read by `src/common/order-by-day.ts`.
Only the day counts, so a time of day is refused with a 400 rather than dropped without a word (`2026-12-20T18:00-06:00`
used to become Dec 21). The one timestamp taken is the form the API gives back, 00:00 UTC on the day, so a value read can
be sent back unchanged.
`GET /admin/orders/new-paid?since=` takes back a moment the server itself gave.

## The last day of a pre-order

The admin types a pre-order's order-by day as a plain day. `product_metadata.order_by_date` is a `timestamptz`, so the
database keeps it as 00:00 UTC on that day, and the day is the stored moment's date in UTC: what the storefront, the admin
and the pre-order email print ("order by Dec 20").

**"Order by Dec 20" means orders are taken until the end of Dec 20 in Calgary**, so they stop at midnight that night
(06:00 UTC on Dec 21). One rule says so on each side:

- the API: `src/common/order-by.ts` (`orderByClosesAt`, `orderByPassed`), used by the cart quote and so by checkout;
- the database: `public.order_by_closes_at(order_by_date)`, used by `public.product_status`, which gives every
  product its `pre` or `closed` status (migration `20261219002300_preorder_last_day`);
- the storefront: `daysToOrderBy` in the website's `src/v3/storefront/nudges.ts` ("Last day to order"), and the admin's
  preview of a product's status.

The API and the database take an order at 11:59:59 p.m. and refuse one from 00:00:00. The storefront's countdown counts
to 11:59:59 p.m., so for under a second it may say closed while the cart still takes the order.

Before this, the database and the API closed a pre-order at the stored moment itself: 00:00 UTC on Dec 20, which is 6 p.m.
on Dec 19 in Calgary. So from 6 p.m. the evening before the day shown, and all through that day, the product page said
"Pre-order closed" and the cart refused it, while the date printed still said Dec 20.

## Dates a buyer sees

Everything staff see in the admin is shop time. For buyers the website's `docs/SHOP-TIME.md` lists each place: a time
that is the shop's promise or deadline (order by, a sale's or offer's end, an event's day, pickup, delivery estimates) is
shop time, and says "Calgary time" wherever a time of day is printed; a plain record of when the buyer did something (an
order placed, a review written) is also printed on the shop's clock, so a buyer and the shop name the same day.

## From Toronto days to Calgary days (branch `ops-orders`)

On `staging` before branch `ops-orders`, the API counted shop days in Toronto time (`America/Toronto`). A few places
used the server's UTC clock instead. `ops-orders` (commit `70fa6a0`, "Admin: count every shop day in Calgary time,
from one setting") moved all of them to Calgary time, so every shop day now ends later than a Toronto day:
one hour later in winter (Toronto at UTC-5) and two in summer (Toronto at UTC-4), since Calgary stays at UTC-6.
It changed these screens and reports:

- **Analytics days** (Admin > Analytics: the daily funnel, orders per day, traffic sources). Each visit and order
  is counted on its Calgary day.
- **The audit sales report** (Admin > Audit). A period's first and last days are Calgary days, so an order paid
  at 11 p.m. in Calgary falls in that day, not the next.
- **"Added between" dates in the product search** (Admin > Products).
- **A suspension's last day** (Admin > Accounts). A suspension ends at midnight after that day, Calgary time.
- **The dashboard's Today** (orders and sales since midnight). This counted from midnight on the server's UTC
  clock, which is 5 p.m. or 6 p.m. in Calgary. It now counts from Calgary midnight.
- Also the date in a saved product list's default name, and the week in the character-health report.

**Past analytics rows keep their Toronto days.** `analytics_daily` and `analytics_sources_daily` store the day they
were counted on. Rows written before the change carry a Toronto day, and nothing rewrites them. So the last hour
of each winter evening, and the last two of each summer evening, before the switch are counted on the next day. Orders per day are worked out from `paid_at`
each time, so they use Calgary days throughout.

**The one place to change it back** is `src/common/shop-time.ts`. Set `SHOP_TIME_ZONE` to `'America/Toronto'` and
`SHOP_FIXED_SINCE` to `null`, because the fixed-offset rule is Alberta's and Toronto still changes its clocks. Do the
same in the website's `src/shopTime.js`, so the admin shows the days the server counts.
