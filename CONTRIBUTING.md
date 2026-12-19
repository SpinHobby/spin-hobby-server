# Contributing

How we work on this repo. It's short on purpose.

## The flow

```
your branch ──► pull request into `staging` ──► test on the staging site ──► merge `staging` into `production`
```

- **`production` is the live site**: real customers and real money. Only the owner merges into it, and **a push to it
  goes live within a couple of minutes** (see [Releasing](#releasing-to-the-live-site-owner-only)).
- **`staging`** deploys automatically to the staging site (fake payments, sample data), so merged work can be tried there.
- Anything you push to a branch is visible to the team.

### Step by step

1. **Start from the latest `staging`:**
   ```sh
   git checkout staging && git pull
   git checkout -b your-name/short-description     # e.g. aki/order-counts-endpoint
   ```
2. **Make a small change.** One pull request should do one thing. Small changes get reviewed fast.
3. **Check it** (see below) and try it in `npm run dev:local`.
4. **Commit** with a message that says what the change does (see below).
5. **Push your branch and open a pull request into `staging`:**
   ```sh
   git push -u origin your-name/short-description
   ```
   GitHub then shows a **Compare & pull request** button. Check the base is **`staging`** (it is by default), and fill in
   the template: what changed, how you checked it, and the checklist.
6. **Ask for a review.** Reply to every comment and push fixes to the same branch: the pull request updates itself.
7. **The owner merges it** into `staging`. Don't merge your own pull request, even though GitHub shows you the button.
8. After it's merged, open the staging site and check your change works there, then delete your branch (GitHub offers a
   button on the pull request).
9. The owner releases `staging` to the live site when it looks good.

If `staging` moved on while you worked and GitHub reports conflicts:

```sh
git fetch origin
git merge origin/staging     # fix the conflicts, commit
git push                     # the pull request updates
```

## Branches: what you may and may not do

You can push to this repo, so these rules are what keep everyone's work safe:

- **Do** work on your own branch (`your-name/...`), push it as often as you like, and open pull requests into `staging`.
- **Never** push, merge or open a pull request into **`production`**.
- **Never** push directly to **`staging`**: changes reach it only through a reviewed pull request.
- **Never** force-push (`git push --force`) to `staging`, `production` or anyone else's branch. It deletes other
  people's work. On your own branch it is fine.
- **Never** delete a branch that isn't yours.
- Made a mistake on one of these? Say so straight away. It is easy to put right when we know quickly.

## Before you push

Run this. Your pull request must pass the same checks in CI (GitHub runs them automatically):

```sh
npm run format
npm run typecheck && npm run lint && npm run format:check && npm test && npm run test:e2e
```

Run `npm run format` twice if it changed files the first time. If a check fails, fix it
before asking for review. Don't skip or disable checks.

### The pre-commit check

`npm install` also switches on a small check that runs every time you `git commit`. It lints and format-checks
just the files you are committing, and stops the commit with a message if something is off. Fix it with
`npm run lint:fix && npm run format`, `git add` the files, and commit again. (CI still runs the full set.)

If you use VS Code, open the folder and accept the suggested extensions (ESLint, Prettier). Files then format
and fix themselves when you save, using the settings in `.vscode/`.

## Commit messages

Write one short line in the present tense that says what the commit does, starting with a capital:

```
Add order counts to the ops page
Fix refund total when an order has a shipping charge
Split the checkout tests into smaller files
```

If the reason isn't obvious, add a blank line and a few sentences explaining *why*. Don't put
secrets, passwords or API keys in a commit or a message.

## Pull request checklist

The template asks for these. In short:

- [ ] Typecheck, lint, format check, unit and e2e tests pass.
- [ ] A new or changed endpoint has a **DTO**, a **test**, and an **`@Access(...)`** level.
- [ ] No SQL or business rules in a controller.
- [ ] SQL is in the service file (a query used twice is a named constant at the top of it), never in a separate file.
- [ ] No `process.env` reads outside `src/config`.
- [ ] Database changes are a **new migration file**, never an edit to an old one.
- [ ] If you changed a route on purpose, you updated `test/e2e/routes.e2e-spec.ts`.
- [ ] Docs are updated if behaviour or setup changed (README, `docs/`, `.env.example`).

## Things that need extra care

Ask for a second pair of eyes before changing any of these. They involve money or can't be undone:

- **Payments and refunds** (`modules/payments`, `modules/checkout`, `integrations/paypal`, `integrations/square`)
- **Prices, tax and shipping** (`modules/orders/quote.service.ts`, `quote-math.ts`)
- **Stock and holds** (`modules/orders`, `modules/square-sync`)
- **Database migrations** (`supabase/migrations`): they run on real data when the server starts
- **Who may do what** (`@Access(...)` levels, `modules/auth`)

## Rules that never bend

- **Never edit an existing migration.** Add a new one.
- **Never commit real secrets.** Keys go in `.env` (git ignores it) and in Render's environment page.
  Use obviously fake values in tests.
- **Don't change a response's shape casually.** The website reads it. Add fields rather than
  renaming or removing them, and mention it in the pull request.
- **Keep production safe.** Never point `DATABASE_URL` in your `.env` at the production database.
  `npm run dev:local` needs no database settings at all.

## Style (the tools do it for you)

- Formatting is automatic: `npm run format`. Don't argue about it in reviews.
- Lint rules catch real bugs (a missing `await`, an `any`, a stray `console.log`).
- Names: files are `kebab-case` with a role suffix (`ops.service.ts`, `order-counts.query.ts`),
  classes are `PascalCase`, functions and variables are `camelCase`.
- Comments explain **why**, not what. A `/** comment */` above a class, method or DTO field is
  welcome: DTO comments become the descriptions on the `/docs` page.

## Releasing to the live site (owner only)

**A push to `production` is a release.** Render (the live API) and Netlify (the website) both deploy `production` as soon
as it changes: the API is live in about 90 seconds, the website in under a minute. There is no button to press and no
waiting room, so do the checks *before* pushing.

**Before each release:**

1. Check the change on the staging site, and that staging's `/health` says `ok`
   (`https://spin-hobby-server-staging.onrender.com/health`).
2. See which database migrations the release brings, and read each one for anything that drops, deletes or rewrites data:
   ```sh
   git fetch && git diff --name-status origin/production origin/staging -- supabase/migrations
   ```
   Only added files (`A`) should be listed: never edit or delete a migration that has already run.
3. Back up the live database (Supabase dashboard → the production project → **Database → Backups**, or with `pg_dump` and
   the project's session-pooler address). Keep the file outside the repos: it holds customers' details.

**Each release** (the server first when it changed, because the website depends on it):

1. Move `staging` onto `production`. `staging` should already contain everything on `production`, so this is a fast-forward;
   if git says it can't fast-forward, stop and find out what is on `production` that `staging` doesn't have.
   ```sh
   git fetch
   git merge-base --is-ancestor origin/production origin/staging && git push origin origin/staging:production
   git fetch && git log origin/production -1      # the commit you meant to release
   ```
2. Server: wait until `https://spin-hobby-server.onrender.com/health` shows the new `version` (the commit), with
   `migrations` `ok` and nothing `pending`. The API applies new migrations itself as it starts. If `checks.migrations`
   shows `"state": "gaps"` or `"state": "failed"`, see [Releasing branches with migrations](#releasing-branches-with-migrations).
3. Website: the same push in `spin-hobby`; the live site has the new build when its page loads a new `assets/index-….js`.
4. Open the live site and try what changed (and a page or two that didn't).

**If something is wrong:**

- *A release broke the live site:* Netlify → **Deploys** → the previous deploy → **Publish deploy**; Render → **Events** →
  the previous deploy → **Rollback**. Then fix it on `staging` as usual and release again. Rolling back the code doesn't
  undo a migration; migrations only add, so the older code keeps working with the newer database.
- *Someone pushed to `production` by mistake:* it is already live. Push the last good commit back
  (`git push --force origin <good-commit>:production`, which deploys it), check the live site, then tell them.

To make the release a deliberate step again, turn automatic deploys off: Render → the live API → **Settings →
Auto-Deploy → Off** (and `autoDeploy: false` in `render.yaml`), and Netlify → **Deploys → Stop auto publishing**. Then
each release ends with Render's **Manual Deploy** and Netlify's **Publish deploy**. A GitHub rule that only the owner may
push to `production` (Settings → Rules, where the plan allows it) stops a mistaken push before it happens.

## Releasing branches with migrations

**The rule.** When the API starts, it runs only the migration files *newer* than the newest version the database has
recorded (`supabase_migrations.schema_migrations`). An older file that was never recorded is a *gap*: it is skipped, on
every start, and never runs by itself. That is deliberate (the server never guesses about a file that arrives out of
order); your job is to make sure it doesn't happen, and to apply it by hand when it does.

**What an out-of-order release looks like.** Branch A adds `20261216120000_a.sql`, branch B adds
`20261217160600_b.sql`. B is merged and pushed first, so the database records `20261217160600`. Then A is pushed:
`20261216120000` is older than what is recorded, so A's table is never created, while A's code expects it. CI's order
check only compares each pull request with the `staging` of its day, so two branches can each pass it and still land
like this. Staging and production deploy on every push, so a push in between is enough.

**So: merge every branch that carries a migration together, then let `staging` change once.** Merging their pull
requests one by one on GitHub is one deploy per merge. Instead, collect them on one branch and merge that:

```sh
git checkout staging && git pull
git checkout -b release/<name>
git merge --no-ff origin/<branch-1>     # every branch with a migration, in any order
git merge --no-ff origin/<branch-2>
npm run typecheck && npm test && npm run test:e2e
git push -u origin release/<name>       # then one pull request into staging, merged once: one deploy
```

The same holds for the release: move `staging` onto `production` in one push (see above). Before that, list the files
`staging` would bring that are older than the newest one on `production`, which would be skipped there:

```sh
git checkout staging && git pull && node scripts/check-migration-order.mjs origin/production
```

If it lists a file that has not run on any database yet, rename it with the current time (`YYYYMMDDHHMMSS_name.sql`) on
its branch before releasing. Never rename a file that has already run somewhere (on staging, say): release it and apply
it by hand on production instead (below).

**What to read in `/health` after each release** (`https://spin-hobby-server-staging.onrender.com/health`, then
`https://spin-hobby-server.onrender.com/health`), in `checks.migrations`:

| You see | It means |
| --- | --- |
| `"ok": true`, `"state": "ok"`, `"pending": []` | Every file ran. `applied` lists the ones this start ran. |
| `"ok": false`, `"state": "gaps"`, `"skipped": [...]` and a `warning` | Those files were skipped and never ran. Apply them by hand (below). |
| `"ok": false`, `"state": "failed"`, `"failed"`, `"notRun"` and a `warning` | `failed` broke and was rolled back; the files in `applied` ran and stay; `notRun` were not tried. |
| `"state": "skipped"` | The server did not run migrations at all on this start (read `message`: migrations switched off, no database, or no history). On production this is never right. |

The Render log says the same at error level (search the log for `SKIPPED` or `FAILED`). In both cases the API keeps
serving the shop on the database it has, and the overall `status` stays `ok` (the host only checks `/health/live`, so a
migration problem never takes the shop offline by itself). Features that need the missing tables fail until you fix it.
A failed file is not recorded, so a fixed version of it runs on the next deploy: fix it on a branch and release again
(if it already ran on staging, add a new file with the fix instead of editing it).

**Applying a skipped file by hand.** Back up the database first (above). You need the database's *Session pooler* URI
(Supabase → the project → **Connect → Session pooler**; it is also `DATABASE_URL` on Render). It holds the password: never
paste it into a chat or a file in git, and percent-encode special characters in the password (RFC 3986). With the
Supabase CLI (`supabase --version`; to install it see
https://supabase.com/docs/guides/local-development/cli/getting-started), from a checkout of the branch that is deployed on
that database, so that it holds no newer, unreleased files (`--include-all` applies *every* local file the database has
not recorded, not only the gap, and records it, so the server would never run it later):

```sh
git checkout production && git pull     # for the staging database: git checkout staging && git pull
supabase migration list --remote="<session pooler URI>"                     # a file with a blank Remote column was skipped
supabase db push --include-all --dry-run --remote="<session pooler URI>"    # prints what would run; nothing changes
supabase db push --include-all --remote="<session pooler URI>"              # runs each skipped file and records it
supabase migration list --remote="<session pooler URI>"                     # every file now has a Remote version
```

The dry run must list only the files shown as `skipped` on `/health`. If it lists anything else, stop: the checkout is
ahead of the database (wrong branch, or a commit pushed since its last deploy), and the real push would apply those too.

`--include-all` is what makes `db push` take files older than the newest recorded one. On a CLI older than v3, which has
no `--remote`, use `--db-url "<session pooler URI>"` in its place (v3 still accepts it, but marks it deprecated). Then
restart or redeploy the service on Render, so it reads the history again, and check that `/health` shows `"state": "ok"`.

Without the CLI: open the file, paste it into the Supabase dashboard's **SQL Editor** for that project and run it. Only if
it ran without an error, record it so that neither the CLI nor the server treats it as missing (use the file's own
14-digit version and name):

```sql
insert into supabase_migrations.schema_migrations (version, name) values ('20261216120000', 'a');
```

or, with the CLI, `supabase migration repair 20261216120000 --status applied --remote="<session pooler URI>"`, which
records it without running anything.

Commands checked against the Supabase CLI reference, https://supabase.com/docs/reference/cli/supabase-db-push (sections
`db push`, `migration list` and `migration repair`), on 2026-12-19.

## Where to read more

- How the code is organised: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- Build an endpoint step by step: [`docs/ADD-AN-ENDPOINT.md`](docs/ADD-AN-ENDPOINT.md)
- The staging site: [`STAGING.md`](STAGING.md)
