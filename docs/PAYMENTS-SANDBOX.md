# The payment sandbox check

`npm run payments:sandbox` tries the shop's payment code against the **Square and PayPal sandboxes**: test copies of both services where no
real money moves. It buys, declines, refunds and cancels through the same routes the website and the admin use, compares what the shop
recorded with what the provider holds, and writes down what differs. It takes a few minutes.

The automatic tests only ever use stand-ins for Square and PayPal. This is the one check that talks to their sandboxes, and only when a
person runs it with sandbox keys.

## 1. Get the keys (once)

**Square** (<https://developer.squareup.com/apps>, signed in with the shop's Square account)

1. The account behind the keys must be Canadian, because the shop charges CAD. In **Sandbox test accounts**, use one whose country is
   Canada, or make one.
2. Open your application and switch the page to **Sandbox**.
3. Copy the **Sandbox application ID** (it starts with `sandbox-`) and the **Sandbox access token**. For a test account other than the
   default one, take that account's own token.
4. Under **Locations**, copy the location ID.

**PayPal** (<https://developer.paypal.com/dashboard/applications/sandbox>)

1. Switch the page to **Sandbox** and open an app (or make one). Copy the **Client ID** and the **Secret**.
2. Under **Testing tools > Sandbox accounts** there is a **personal** account: that is the pretend buyer. Keep its email and password at
   hand; you sign in with it during the check.
3. On the **business** account there, switch on **Negative Testing** if the page offers it. One case needs it.

Make a file named `.env.sandbox` in this folder. Git ignores it, so it is never committed.

```text
SQUARE_ENVIRONMENT=sandbox
SQUARE_ACCESS_TOKEN=
SQUARE_APPLICATION_ID=
SQUARE_LOCATION_ID=
PAYPAL_ENV=sandbox
PAYPAL_CLIENT_ID=
PAYPAL_CLIENT_SECRET=
```

Add `SQUARE_API_VERSION=` with the live site's value if the live site sets one. Keys in the shell work too and win over the file. The
normal `.env` is never read. With keys for only one of the two, the other one's cases are left out.

## 2. Run it

```bash
npm ci
npm run payments:sandbox
```

Part-way it prints a PayPal address. Open it, sign in as the sandbox **buyer** and approve the payment. If PayPal then shows an error or an
empty page, that is fine: the approval counts, and the check goes on by itself. It waits 10 minutes.

| Option (after `--`)       | What it does                                                         |
| ------------------------- | -------------------------------------------------------------------- |
| `--skip-paypal`           | Leaves out every PayPal case                                         |
| `--paypal-wait <minutes>` | How long to wait for your approval (default 10, at most 25)          |
| `--refund-wait <seconds>` | How long to follow a refund that is not finished yet (default 120)   |
| `--out <folder>`          | Where the report goes (default `payments-sandbox-reports`, ignored by git) |

For example `npm run payments:sandbox -- --skip-paypal`. You can run it as often as you like: order numbers start at the clock, so a new run
never meets the payments of an earlier one. Do not run two checks at the same time on one account: they could get the same order numbers.

## 3. Read the report

The report is saved as Markdown (to read) and JSON, after every case. It holds order numbers, amounts, statuses and error codes; no keys and
no buyer details.

| Result      | Meaning                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| **pass**    | The shop and the provider both hold what the code expects                                              |
| **DIFFERS** | Something is not as expected. The table under the case shows what, and the provider's codes follow it   |
| **not run** | It could not be tried: no keys, no approval, or the connection was lost. The reason is next to it      |
| **by hand** | Needs a person and a browser. The steps are in the report                                              |

The command ends with exit code 0 when nothing differs, 1 when something differs or a provider could not be reached, and 2 when it refused to
start. A case that differs can also have a reason next to it: the provider stopped answering after the difference was found. Cases that were
"not run" for lack of keys or approval do not change the code, so look at the count too.

A case that differs is not always a fault in the shop: a provider may use another code than its documentation says. Keep the report and have
it looked at before changing anything.

Answers to look for:

- **An order of 1 cent, and of 1 dollar.** Whether Square takes a very small charge (for free-shipping test orders). Square's documentation
  says $0.01 is the smallest card payment in Canada.
- **A declined card with SQUARE_CANCEL_DECLINED=true.** Whether Square closes the order behind a declined card. This decides whether the
  setting can be switched on for the live site. It is on for this one case only.
- **Refunds.** Whether the provider finishes one at once or a little later, and after how long.

## 4. What is still by hand

- **3-D Secure**: it needs the card form in a browser. The report has the steps and the test card numbers.
- **The emails** buyers and staff get: email is off during the check.
- **Square's catalog and stock**: the check sells products typed in by hand, so Square's own stock count is not part of it.
- **Webhooks**: Square and PayPal cannot reach a computer at home.

## What it can and cannot touch

- It refuses to start unless `SQUARE_ENVIRONMENT=sandbox` and `PAYPAL_ENV=sandbox`, with a Square application ID that is not a sandbox one,
  with the settings of a deployed shop, or with a `DATABASE_URL` that is not on this computer.
- The shop it starts has its own database in memory, gone when the command ends. Your own database is never opened.
- That shop can call nothing but the two sandbox addresses: every other call is refused before it leaves the computer.

The code is in `scripts/payments-sandbox.mjs` and `scripts/payments-sandbox/`. `test/e2e/payments-sandbox.e2e-spec.ts` runs it against a local
stand-in; its report then says so at the top.
