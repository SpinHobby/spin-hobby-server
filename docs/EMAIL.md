# Email

Every email the shop sends goes through `EmailService.send()` (`src/integrations/email/email.service.ts`). This includes:

- order confirmations;
- the shop's own "New order" alert to the owner and staff;
- shipped and refund notices;
- sign-up codes;
- restock alerts;
- cart reminders;
- pre-order news.

Where it goes depends on `MAIL_TRANSPORT`:

| Where          | Setting                                                    | What happens                                                                 |
| -------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Your computer  | `npm run dev:local` sets `MAIL_TRANSPORT=mailpit` for you  | Emails land in Mailpit, a pretend inbox at http://localhost:8025. Nothing leaves the machine. |
| Staging        | `RESEND_API_KEY`, `FROM_EMAIL`, `STOREFRONT_URL`           | Real email to everyone who signs up or orders there (testers use their real email). |
| Production     | `RESEND_API_KEY`, `FROM_EMAIL`                             | Real email to customers.                                                    |
| Anywhere       | `MAIL_TRANSPORT=off`, or no Resend key                     | Nothing is sent. Sign-up codes are printed in the server log, except in production. |

## On your computer: Mailpit (free)

1. Install it once:
   - Mac: `brew install mailpit`
   - Windows or Linux: see https://mailpit.axllent.org/docs/install/
2. Run `npm run dev:local` as usual. It starts Mailpit with the API (or uses one that's already running). The start-up message shows `Emails: http://localhost:8025`.
3. Open that address and you'll see every email: the sign-up code, an order confirmation after a test checkout, and the rest.
   The shop's "New order #N" email goes to owner@spinhobby.test and staff@spinhobby.test (set `ORDER_ALERT_EMAILS` in the shell to choose others, or `off`).

Even with a Resend key in `.env`, a local run never sends real email. Without Mailpit, emails are not delivered and sign-up codes are printed in the server window instead.

## Staging: real email for testers

Staging has its own database with sample data, not copies of real customers. So testers sign up with their own real email and get
everything a customer would: the sign-up code, the welcome email, order emails. To test sign-up again with the same email, an
owner deletes that account in Admin > Accounts, and the email can sign up fresh.

Two kinds of address never get real email, anywhere:

- made-up sample addresses (`@spinhobby.test` and other reserved endings: `.example`, `.invalid`, `.localhost`): they can't receive mail, and sending to
  them would only bounce and hurt the shop's sender reputation;
- anyone not on `EMAIL_ALLOWLIST`, **only if** that list is set. It is optional and normally left empty. Set it (addresses
  and/or `@domain`s; `OWNER_EMAILS` and `STAFF_EMAILS` always pass) only to limit email on purpose, for example while trying
  something risky.

The log shows `Held back "<subject>" to ha***@…` for each one.

To set it up:

1. In Resend (resend.com), create a second API key named `staging`, with sending access only, on the domain production already uses.
2. In Render, on the staging API service, set:
   - `RESEND_API_KEY` to the staging key;
   - `FROM_EMAIL` to the same address as production, e.g. `Spin Hobby <orders@spinhobby.com>`;
   - `STOREFRONT_URL` to `https://spin-hobby-staging.netlify.app`, so links and pictures in the emails open staging, not the live shop.
3. Redeploy. To check it, sign up on the staging site with your email; the 6-digit code should arrive within a minute.

## New order alerts to the shop

When a web order is paid (the first time only: a retried payment or a replayed webhook sends nothing), the owner and staff get a
short "New order #N, $X" email: the total, each item with its quantity, the shipping method, the city, province or state and country
it ships to (the street stays in the admin), and a button to Admin > Orders. Cashier sales in the shop are not emailed.

| `ORDER_ALERT_EMAILS`                          | Who gets it                                         |
| --------------------------------------------- | --------------------------------------------------- |
| empty (the default)                           | everyone in `OWNER_EMAILS` and `STAFF_EMAILS`       |
| `orders@spinhobby.com, viet@example.com`      | only these addresses                                |
| `off`                                         | nobody                                              |

It is best effort: it is sent after the payment is recorded, and a mail problem never fails or undoes the payment (the server log says
what went wrong). The buyer's answer waits for it at most two seconds; if Resend is slower, it finishes in the background. It counts
as an order email in Resend's limits (below). With `EMAIL_ALLOWLIST` set, a named address must also be on the allowlist (owners and
staff always are). If nobody is named (no `OWNER_EMAILS`, `STAFF_EMAILS` or `ORDER_ALERT_EMAILS`), nothing is sent and the server
log says so once.

An order paid with a test payment says `[Test]` in the subject and "Not a real order" at the top; every order on the staging server
says `[Staging]`, so nobody packs a tester's order.

**Stock warning.** The same one-of-a-kind items are sold in person through Square. After each payment the server compares the order
with the stock count Square keeps fresh. If the paid web orders now outnumber what is left (a unit sold at the booth while the buyer
was paying, or a late payment for an order whose hold had run out), the order gets a `check_stock` event in its history and the
email starts with a "Check stock before packing" box naming the items (its subject starts with "Check stock:"), so someone can count
the shelf and contact the buyer the same day. Hand-entered units, whose only count is the shop's own, are checked as the payment is
recorded; for a payment that arrives after its order was cancelled, units another unanswered order holds count as gone. How fresh
Square's count is shows on `GET /health` under `checks.squareStock`.

Square's webhook often arrives a little after the buyer has paid, so a booth sale can be missed by the check above. When a later
webhook says Square's count for a unit has gone below zero (more sold than it had), the newest paid, unshipped web orders for that
unit (one per unit short) get the same `check_stock` event, and the shop gets a "Check stock: order #N" email. An order already
flagged for that unit is not flagged or emailed again. Square's count only takes off web orders paid through Square: those paid
through PayPal never reach it, so the unshipped ones are taken off Square's count first (a count of 0 with one PayPal order unshipped
is one short), and the email says how many it left out. That rule assumes nobody lowers Square's count by hand for a PayPal sale
before it ships; if staff do, the email is a false alarm, and it says so.

## Messages from the contact form

The website's help page has a contact form (behind its `contactForm` flag) for shoppers whose device has no mail app. Each message
(`POST /contact`, `src/modules/contact/`) is one email to `SUPPORT_EMAIL` with Reply-To set to the shopper, so **Reply** answers them.

- **It is off unless `CONTACT_FORM=on`.** Off, a message is refused with 404 and the code `CONTACT_FORM_OFF`. Switch it on before the
  website's flag, and check first that someone reads `SUPPORT_EMAIL` (default info@spinhobby.com).
- It holds the topic, name, email, message, and the order number and product when given. When an order has that number and that email,
  the email links to it in Admin; when none does, the email says so. Only staff see this: the shopper's answer is the same either way.
- The shopper gets no automatic reply, because anyone can type someone else's address.
- It counts as an order email in Resend's limits below, and waits in the queue like one at the limit or while Resend is down
  (`email_queue.reply_to` keeps the shopper's address). `CONTACT_DAILY_LIMIT` (default 20, UTC day, counted in `email_usage.contact`)
  keeps these from using up the room receipts need. One sender can try 10 times an hour, counting refused and failed tries.
- When the message is neither sent nor queued (no email set up, the address not on `EMAIL_ALLOWLIST`, the daily limit, Resend refusing that one
  email), the answer is an error, and the website keeps the text and offers the shop's email address. It never says sent when it was not.
- On staging the subject starts with `[Staging]`.

## Resend's limits: counted, and queued when reached

Resend's free plan allows about 100 emails a day and 3,000 a month (check resend.com/pricing). The API counts every email it sends
(`email_usage`, per UTC day) and, near a limit, keeps emails in a queue (`email_queue`) instead of losing them:

- news and reminders (restock alerts, cart reminders, pre-order news and its weekly digest) stop at 80% of the limit, leaving the rest for what matters;
- the owner's emails to the list (Send news) stop at 60%, leaving a part for the emails shoppers asked for;
- sign-up codes and order emails (receipts, shipped, refunds) keep going until the limit itself;
- anything Resend turns away with 429 is queued too;
- an order email (receipt, shipped, refund, pickup, the shop's "New order") that Resend could not take because it was down (5xx) or
  gave no answer in 8 seconds is queued as well, and goes out at a later round with the same `Idempotency-Key` as its first try, so
  it does not arrive twice. The same goes for one Resend turned away because of the shop's key or sending domain: it goes out once the
  settings are right. A sign-up code is not kept: the customer asks for a new one. The order's history and the admin count a
  waiting email as emailed;
- the emails about money that need a person ("Payment unanswered", "Paid after it was cancelled", "Payment to settle", for a
  cancelled order the provider still holds money for, and "Refund did not go through", for a refund the provider accepted and then
  ended unpaid, found by the refund check every `REFUND_CHECK_INTERVAL_MINUTES`, default 5) are never queued: until one is really
  sent it counts as not delivered, and it is written again from the order as it is at the next try;
- every 10 minutes (`EMAIL_QUEUE_INTERVAL_MINUTES`) waiting emails go out while there is room: codes first, then orders, welcome
  emails, news; oldest first within each.

Each waiting email is taken by one server before it is sent, so two servers during a deploy never send the same one, and every try uses
one `Idempotency-Key`. After a failed try it waits 10 minutes, then 20, 40 and so on up to 6 hours. An email Resend refuses for itself
(an address it does not accept) is given up at once (`failed_at`) and holds up nothing; `GET /admin/email-usage` counts these as
`failed` for 30 days. When Resend refuses the shop instead (the key, the sending domain), nothing is given up: the whole queue waits
until the settings are right, and the server log says so.

A sign-up code that has to wait lasts 2 days instead of 30 minutes (its email says so), and the website tells the new customer
their code is in line and they can shop meanwhile.

**Admin > Dashboard > Email** shows today's and this month's count against the limits, a warning from 70%, and what is waiting.

Settings: `RESEND_DAILY_LIMIT` (default 100) and `RESEND_MONTHLY_LIMIT` (default 3000); `0` means no limit (a paid plan). Staging
and production count separately: if they share one Resend account, split the limits between them, e.g. production 80 / 2,500 and
staging 20 / 500.

**Spam folders:** whether email lands in the inbox depends on the domain's SPF/DKIM records, which Resend shows under Domains. Staging uses the same domain, so it will show a spam problem before customers would.

## Emails a shopper opted in to

Cart reminders, pre-order news and new-arrivals news are the emails a shopper asks for. Each one says who sent it and why, and has a
stop link. Since December 2026 they also carry:

- **The mail app's own Unsubscribe button.** An email with a stop link is sent with `List-Unsubscribe` and
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (`unsubscribeHeaders` in `email.service.ts`). Gmail and Yahoo expect both. The
  button sends a POST to the same stop link, which `POST /reminders/stop` and `POST /follows/stop` answer with nothing to confirm.
  The link in the email itself still opens the page with its confirm button.
- **The shop's mailing address**, when `SHOP_MAILING_ADDRESS` is set. Canada's anti-spam law asks for one in every marketing email;
  unset, the footer says only "Canada". Set it in Render before sending anything to a mailing list.

Order emails (confirmation, shipped, refund, sign-in codes) have no stop link and none of this: a shopper cannot opt out of them.

## The email list ("New arrivals and sales by email")

The website's footer has a small sign-up (behind its `emailSignup` flag). It is double opt-in, as Canada's anti-spam law (CASL) expects
(`src/modules/mailing-list/`, table `mailing_list`):

- **Asking to join** (`POST /mailing-list`: email, optional first name, where the form was shown, the version of the words it showed)
  makes a `pending` row and sends one email, "Confirm your Spin Hobby email sign-up". Nobody is on the list until they use its link.
  An address that isn't one is refused with the code `EMAIL_INVALID`, which the form shows at its email box.
  The answer is the same whatever the address's state, so the form never tells a stranger who is on the list; an address already on
  the list gets no email. Limits: 5 asks per 10 minutes per sender, at most 3 confirmation emails a day per address and
  `MAILING_LIST_DAILY_CONFIRMS` (default 30) a day in all, so a bot cannot use up Resend's daily limit; the form's hidden `website`
  field, filled in only by bots, sends nothing. Past any of these the answer is still the same. The confirmation email is sent as
  news (it waits behind sign-in codes and order emails near the limit) and carries nothing typed into the form but the address.
- **The words of consent** come from the server (`GET /mailing-list`, `consent.ts`), so the website shows exactly what is stored. Each
  row keeps when (`requested_at`, `confirmed_at`), where (`source`: `footer` for the shop pages' footer, `content-page` for the plain pages' footer, ...) and the exact words with their version
  (`consent_text`, `consent_version`: the version changes by itself whenever the words do, including when `SHOP_MAILING_ADDRESS` is set).
- **The confirmation link** opens the website's `/email/confirm` page, whose button confirms. It works once, for 3 days; asking again
  sends a fresh link and the older one stops working. Only a SHA-256 of the link's secret is stored. Confirming sends one short
  "You're on the Spin Hobby list" email.
- **Every email to the list** (the confirmation included) ends with `listFooter`: why they get it, an Unsubscribe link and the
  sender line (name, mailing address or "Canada", site), and is sent with the one-click `List-Unsubscribe` headers. The link
  (`/mailing-list/stop`) opened in a browser shows a small page on the API that asks first (like the other stop links, so it works
  even when the website is down or its sign-up is off); a POST to it (the mail app's own button) unsubscribes at once. Unsubscribing
  also adds the address to `marketing_stops` (no win-back email). Joining again later starts a new `pending` and needs the new link.
- **On the list** means one thing everywhere (`ON_THE_LIST` in `mailing-list.service.ts`): `confirmed`, and no stop link that
  writes to `marketing_stops` (the list's own, cart reminder, review request, win-back) used since the confirmation. That table keeps
  when an address last said stop, so a yes confirmed from the inbox after that counts, and a stop in the same instant wins. Send news, the
  owner's counts and the CSV all use it. Someone who is `confirmed` but stopped since counts as unsubscribed, and can join again.
- **The owner** sees the counts (confirmed, waiting, unsubscribed, by where they signed up) and downloads a CSV of the people on the
  list in Admin > Dashboard (`GET /admin/mailing-list`, `GET /admin/mailing-list/export`, owner only). Each CSV row has its own
  unsubscribe link, to put in any email sent to them by another tool.
- **The server switch:** `EMAIL_SIGNUP=on|off`. On by default locally and on staging, **off on the live site** until it is set to
  `on`; off, asking to join is refused (503) and the website hides the form, while confirming, unsubscribing and the owner's view keep
  working. Set `SHOP_MAILING_ADDRESS` before switching it on.

## Send news (the owner's emails to the list)

Admin > Send news (`src/modules/broadcasts/`, tables `broadcasts` and `broadcast_recipients`) sends an email the owner writes to the
confirmed email list. **It is off unless `EMAIL_BROADCASTS=on` and `SHOP_MAILING_ADDRESS` is set**, on every server; the start-up log
says which. Off, drafts and previews still work and every send is refused with the reason.

1. **Write**: a subject, plain text (a blank line starts a paragraph; HTML is escaped) and up to 12 products. Only what can be bought
   (in stock or open for pre-order) is shown, at the price of the moment, so an item that sells is left out of the emails still to go.
2. **Preview** (`GET /admin/broadcasts/:id/preview`): the whole email as it goes out, `listFooter` included.
3. **Test**: the same email to the signed-in owner, with `[Test]` in the subject. Its unsubscribe link belongs to nobody. The list
   cannot get a version that was not tested: any change asks for a new test.
4. **Send**: the owner confirms the number of people, and the request carries it. If the list has changed since, it is refused with the
   new number.

Who gets it: everyone on the list as described above, the same people as in the CSV, taken at step 4 and checked again just before
each email. Someone who pressed a stop link after confirming gets none, and the screen says how many there are; if they join and
confirm again later, they get news again.

How it goes out: a round every minute, at most 50 emails, half a second apart (Resend takes only a few a second from the whole
account). They stop at 60% of the daily and monthly limits (`BROADCAST_SHARE`). Other news goes on to 80%, so however long a broadcast
takes, each day keeps some room for restock alerts, new arrivals and reminders; order emails and sign-in codes keep the rest. More of
them than that room holds in one day wait for the next, and the confirmation screen says so. The people left wait in
`broadcast_recipients`, not in `email_queue`, whose emails go out later without the checks above. On the free plan (100 a day) a list
of 300 takes about five days: a longer list needs a paid plan and higher `RESEND_DAILY_LIMIT` and `RESEND_MONTHLY_LIMIT`.

- **Never twice.** One row per person and broadcast, claimed before its email is sent. An email the mail provider refused, or did not
  answer about, is recorded as `failed` and not tried again; one a server was sending when it stopped is recorded the same way ten
  minutes later. Three failures in a row stop the broadcast, so an outage does not use up the list.
- **Stop** keeps back everyone still waiting; sending it again asks for the remaining number and carries on with them.
- **The record**: `GET /admin/broadcasts/:id/recipients.csv` lists each address with `sent` and when, `skipped` or `failed` and why.
  A broadcast that has started cannot be edited or deleted.
- The one-click `POST /mailing-list/stop` allows 120 a minute per sender (Gmail and Yahoo post them from a few servers), above the 50
  a minute that go out.

To try it on your computer: `EMAIL_BROADCASTS=on SHOP_MAILING_ADDRESS="1 Example St, Calgary" npm run dev:local`, with Mailpit running.

## The weekly pre-order digest

Someone who follows "every new pre-order" gets one email a week with what was announced since their last one
(`FollowService.digestDue`). It is news, so it stops at 80% of Resend's limit. It never queues: at the limit, or when Resend answers
"wait" (429) or is down (a 5xx twice in a row), the round stops and everyone left is picked up in a later round, longest waiting
first, at most 50 a round. The week is taken before sending and given back after such an answer; after a single 5xx the round goes on
with the next follower, and whoever met a 5xx comes after the others in the next round. When Resend refuses the email or gives no answer,
a warning is logged and that digest is not tried again.

## New arrivals of a series, maker or character

A shopper can follow a series, a maker or a character from a product's page for products newly listed and in stock
(`arrival-follow.service.ts`, run by the reminders scheduler every 15 minutes; tables `arrival_followers`, `arrival_follows` and
`arrivals_seen`). They get one email listing everything that arrived since they last heard, up to 24 products and then "And N more".

- **It is off unless `FOLLOW_ARRIVALS=on` and `SHOP_MAILING_ADDRESS` is set.** Off, `GET /arrival-follows` says so (the website then
  offers only pre-order news), following is refused and nothing is sent; the stop links keep working. The server's start-up log says
  whether it is on, and why not.
- **Pre-order follows are separate** (`follows`). Those shoppers agreed to pre-order news only, so nobody is moved over, and following
  for new arrivals does not bring pre-order news. Someone who asked for both can get one of each on the same day.
- **A name matches a product's own series, maker or character**, whatever the upper and lower case. A series spelled two ways in the
  catalog ("Re:Zero" and "Re: Zero") counts as two.
- `GET /arrival-follows` also lists the `kinds` this server takes, so the website never offers one it would refuse.
- At most one email a day per address (24 hours from the last one), however many series, makers and characters it follows. The day is
  taken before sending, so a crash or two servers during a deploy never send two.
- The very first round records what the shop already has and announces nothing. (Switched off and on again later, it does send what was
  listed in the meantime, up to 14 days back.) After that first round a product is news once: the first time it can be
  bought (in stock, priced, with a photo, not hidden), if it was listed in the last 14 days. So neither a restock
  of an old listing nor a pre-order from months ago that has now arrived is sent. A product hidden or sold before the email goes is
  left out.
- An item the shopper also pressed "Notify me" on is left out when a restock email has told them about it, or will by itself because the
  item is in stock (see "Back in stock"), so they get one email about it.
- It never queues (`queue: false`): near Resend's limit for news, or when Resend answers "wait" (429), the round stops and the products
  keep waiting. If sending fails outright, a warning is logged and that email is not tried again.
- Each email has a link to stop each follow, and one that stops them all, which is also what the mail app's own Unsubscribe button uses.
  Using any other marketing stop link (cart reminder, review request, win-back, the email list) stops these too, because
  `marketing_stops` keeps when an address last said stop; following again after that is a new yes.

## Back in stock

Pressing "Notify me" on a sold-out item asks for one email, "<item> is back at Spin Hobby". Staff can always send it from the product's
admin page, which emails everyone waiting for that product.

With `RESTOCK_EMAILS=on` it also goes out by itself (`restock-news.service.ts`, run by the reminders scheduler every 15 minutes).
**It is off unless that is set.** The server's start-up log says whether it is on, and why not.

- Only when the item can be bought: on the shop, with a price and a photo, a counted unit in stock that no open checkout holds. Never
  for a hidden, closed, sold-out or pre-order product.
- At most one round of emails per product an hour, counting a staff press, and at most 20 emails tried a round in all, longest waiting first.
  The hour is read from the alerts' own `notified_at`, so it survives a restart; an alert that is asked for again loses that time.
- An address the mail provider refuses keeps waiting too, but is tried after everyone else from then on, so it does not take the
  others' places in a round. The server remembers this until it restarts.
- It never queues: at 80% of Resend's limit, or when Resend answers "wait" (429), the round stops and the alerts keep waiting.
  A staff press still queues, as before.
- Each alert is marked before its email is sent, so two servers, or a round and a staff press, never send it twice. If the email does not
  go, the mark is taken off and a later round tries again; Resend is given the same `Idempotency-Key` then, so an email whose answer
  was lost is not sent again within a day. If the server stops between the mark and the email, that shopper is not emailed
  unless they ask again.
- A stop link used after asking wins: that alert is not sent by itself. Asking again after the stop is a new request.
- While it is on, "Notify me" is refused for an item that is in stock. Otherwise the email would follow within minutes, and anyone could
  have the shop write to someone else's address.
- **Switching it on writes to people already waiting** whose item is in stock now, if they asked in the last 180 days. Older alerts are
  left for staff to send. Look at the waiting alerts in Admin > Products first.

## Cart reminders

A box at checkout, never ticked for the shopper, asks for one email about a cart left unpaid for 3 hours (`cart-reminder.service.ts`, run
by the reminders scheduler every 15 minutes; tables `cart_reminders` and `cart_reminder_links`).

- At most one reminder a week to an address, however often its cart is saved again, and at most 30 from the whole shop in any 24 hours.
  Carts past that wait for a later round, or are forgotten 7 days after they were last saved.
- Never after the same email has paid for an order, and never to an address that said stop. A guest who ticks the box again after a
  stop gets no reminder; signed in with that address confirmed, ticking it is a new yes.
- The stop link works for 90 days after the reminder, although the cart is deleted 7 days after it was last saved: `cart_reminder_links`
  keeps the address and the link's token that long, never the cart. A link we do not know says so instead of "Done".
- It never queues (`queue: false`): near Resend's limit for news, or when Resend answers "wait" (429), the round stops and the cart is
  checked again (paid, stopped, sold) before a later round sends it. If sending fails outright, it is not tried again.

## Asking for a review

Ten days after an order ships (`REVIEW_REQUEST_DAYS`; `0` turns it off), its shopper gets one email, "How is your Spin Hobby
order?": the items with a link to each one's reviews, the order number (a guest needs it for the review form) and a stop link
(`review-request.service.ts`, run by the reminders scheduler every 15 minutes).

- **It is off until `SHOP_MAILING_ADDRESS` is set.** The shopper did not ask for this email, so the law wants the shop's mailing
  address on it. The server's start-up log says whether requests are on, and why not.
- Never twice for an order (`orders.review_request_at`), never for an item that order already reviewed, never to an address that
  said stop, and never for an order that shipped more than 45 days ago (so turning it on does not write to last year's customers).
- At most 20 a round. It never queues (`queue: false`): near Resend's limit for news, or when Resend answers "wait" (429), the round
  stops, and the order is checked again before a later round asks. If sending fails outright, it is not tried again.
- Its stop link (`/reviews/stop`) stops these and cart reminders for that address. Emails about an order still come.

There is no "delivered" email: the shop does not hear from the carrier when a parcel arrives, so this email is also the one that
asks whether it did.

## New since your last order (win-back)

A shopper whose last order was 90 days ago (`WIN_BACK_DAYS`, never under 30) gets one email, "New at Spin Hobby since your last
order": up to four things that came in after that order and are in stock now, series they bought from first, then the newest, and a
link to New arrivals (`win-back.service.ts`, run by the reminders scheduler every 15 minutes). No discount, no points, no money off.

- **It is off unless `WIN_BACK=on` and `SHOP_MAILING_ADDRESS` is set.** It is a marketing email the shopper did not ask for. The
  server's start-up log says whether it is on, and why not.
- Only to someone who bought within the last two years (Canada's anti-spam law calls that an existing business relationship; a
  refunded order does not count as a purchase, though it does count as their last order).
- At most once a year, never while an order is open (checking out, paid, a reserved pre-order, or packed: `fulfilled`), never to an
  address that said stop, and not at all when nothing new is in stock (sold-out, hidden, retired, pre-order and unpriced products are
  never shown).
- A signed-in customer's addresses count as one person: an open or recent order, a win-back email, or a stop under any address of the
  same account counts for all of them.
- A stop is for good. Every stop link (cart reminder `/reminders/stop`, review request `/reviews/stop`, win-back `/win-back/stop`)
  writes the address and the time to `marketing_stops`, which nothing clears. Ticking the cart-reminder box later, signed in to the
  address's own confirmed account, clears `email_opt_outs` (cart reminders and review requests come again: a new yes to those) but
  never brings this email back. Ticked by a guest, the box does not undo a stop. The
  migration copies everyone in `email_opt_outs` into `marketing_stops`. That copy cannot reach anyone who said stop and then ticked the cart box before this
  shipped: the cart box already took them out of `email_opt_outs`, so their stop is not carried over. The win-back stop link
  also stops review requests and cart reminders. Emails about an order
  still come.
- At most 20 a round. It never queues (`deliver(..., { queue: false })`): when Resend's limit for news is near, or Resend answers
  "wait" (429), the email is not sent, its record is removed and the round stops; that shopper is picked up again in a later round. A
  queued email would go out later without these checks, after the shopper may have stopped or ordered, showing things that have sold.
  Turning it on writes, 20 a round, to everyone whose last order was between 90 days and two years ago, as far as the daily limit
  allows.
- Each email is recorded before it is sent, under one lock key for the whole feature with a re-check, so a crash, a slow round or two
  servers during a deploy never send twice. If sending then fails outright (the provider refuses it, or an error), the record stays
  and a warning is logged: that shopper misses this email for a year rather than being retried every 15 minutes.

Known gaps, by choice for now:

- `fulfilled` counts as open. Nothing sets it on its own; an order marked fulfilled and never marked shipped keeps that shopper from
  ever getting this email. Mark such orders shipped.
- "Came in since their last order" is the date the product was listed. A pre-order listed before their order that arrived in stock
  after it is never shown to them.
