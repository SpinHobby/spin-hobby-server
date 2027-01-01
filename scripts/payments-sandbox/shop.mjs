// The throwaway shop a sandbox check runs against: an in-memory Postgres with the real migrations and a few products of its own, and the
// built API in front of it (with provider-guard.mjs loaded first). Nothing of it is left once the run ends.
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const OWNER = 'owner@spinhobby.test';
/** Long on purpose: a busy computer can take minutes to load the API. */
const START_TIMEOUT_MS = 400_000;

/** Hand-entered products, so that the shop's own stock count is the one that moves and nothing is looked up in Square's catalog. */
export const PRODUCTS = {
  figure: { name: 'Sandbox Figure', priceCents: 3900, stock: 20 },
  oneOff: { name: 'Sandbox One-off', priceCents: 2500, stock: 1 },
  onSale: { name: 'Sandbox Sale Figure', priceCents: 5000, stock: 5 },
  cent: { name: 'Sandbox One Cent', priceCents: 1, stock: 5 },
  // 95 cents and Alberta's 5% tax make a total of exactly $1.00 when it is picked up
  dollar: { name: 'Sandbox One Dollar', priceCents: 95, stock: 5 },
};
export const itemId = (product) => `manual-sandbox-${product}`;
export const variationId = (product) => `${itemId(product)}-v`;

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

async function createDatabase(root, firstOrderId) {
  const db = await PGlite.create({ extensions: { pgcrypto } });
  // stand-ins for the parts Supabase provides, as in dev-local.mjs
  await db.exec(`
    create schema auth;
    create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
    create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
    create schema storage;
    create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid);
    do $$ begin create role anon; create role authenticated; create role service_role; exception when others then null; end $$;
  `);
  const migrations = join(root, 'supabase', 'migrations');
  for (const file of readdirSync(migrations)
    .filter((f) => f.endsWith('.sql'))
    .sort())
    await db.exec(readFileSync(join(migrations, file), 'utf8'));

  const owner = randomUUID();
  await db.query('insert into auth.users (id, email) values ($1, $2)', [owner, OWNER]);
  await db.query(
    "update public.profiles set role = 'owner', email_verified_at = now(), welcomed_at = now() where id = $1",
    [owner],
  );
  for (const [key, product] of Object.entries(PRODUCTS)) {
    const [item, variation] = [itemId(key), variationId(key)];
    await db.query(
      "insert into public.catalog_products (square_item_id, name, category, source) values ($1, $2, 'Other', 'manual')",
      [item, product.name],
    );
    await db.query(
      "insert into public.catalog_variations (square_variation_id, square_item_id, name, price_cents) values ($1, $2, 'Regular', $3)",
      [variation, item, product.priceCents],
    );
    await db.query(
      'update public.catalog_products set default_variation_id = $2 where square_item_id = $1',
      [item, variation],
    );
    await db.query(
      'insert into public.inventory_snapshots (square_variation_id, quantity) values ($1, $2)',
      [variation, product.stock],
    );
  }
  // Order numbers name the charge at the provider (spin-hobby-payment-{order}), and this database is new every time. Starting at the
  // clock keeps a second run on the same sandbox account from being answered with the first run's payments.
  await db.query(
    `alter table public.orders alter column id restart with ${Number.parseInt(firstOrderId, 10)}`,
  );
  return db;
}

/** What the API process gets from this computer: what Node needs to run, never the rest of the shell. */
const systemEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|home|userprofile|lang|tz)$/i.test(
        name,
      ),
    ),
  );

export class SandboxShop {
  calls = [];
  log = [];
  api = null;
  pings = new Map();

  static async create(root, settings) {
    const shop = new SandboxShop();
    shop.root = root;
    shop.settings = settings;
    shop.password = randomBytes(18).toString('base64url');
    shop.firstOrderId = Math.floor(Date.now() / 1000);
    shop.db = await createDatabase(root, shop.firstOrderId);
    shop.dbPort = await freePort();
    shop.socket = new PGLiteSocketServer({ db: shop.db, port: shop.dbPort, host: '127.0.0.1' });
    await shop.socket.start();
    // the API runs from an empty folder, so it never finds (and reads) the .env of this one
    shop.folder = mkdtempSync(join(tmpdir(), 'payments-sandbox-'));
    return shop;
  }

  apiEnv(cancelDeclined) {
    const { keys, standIn, squareApiVersion } = this.settings;
    return {
      ...systemEnv(),
      ...keys,
      NODE_ENV: 'development',
      PORT: String(this.port),
      DATABASE_URL: `postgres://postgres@127.0.0.1:${this.dbPort}/postgres`,
      DATABASE_SSL: 'false',
      DATABASE_POOL_SIZE: '1',
      // one connection for everything, so a request may wait its turn on a busy computer
      DATABASE_CONNECT_TIMEOUT_MS: '120000',
      MIGRATE_ON_START: 'false',
      MIGRATIONS_DIR: join(this.root, 'supabase', 'migrations'),
      SUPABASE_JWT_SECRET: randomBytes(32).toString('hex'),
      AUTH_DEV_LOGIN: 'true',
      AUTH_DEV_USERS: OWNER,
      AUTH_DEV_PASSWORD: this.password,
      SQUARE_ENVIRONMENT: 'sandbox',
      PAYPAL_ENV: 'sandbox',
      ...(squareApiVersion ? { SQUARE_API_VERSION: squareApiVersion } : {}),
      SQUARE_CANCEL_DECLINED: cancelDeclined ? 'true' : '',
      MAIL_TRANSPORT: 'off',
      SALE_EVENTS: 'on',
      LOCAL_PICKUP: 'on',
      LOCAL_PICKUP_INSTRUCTIONS: 'Sandbox check: nothing to collect.',
      THROTTLE_DISABLED: 'true',
      LOG_REQUESTS: 'false',
      // nothing runs by itself: the script asks for each step
      ORDER_EXPIRY_INTERVAL_MINUTES: '0',
      PAYMENT_ALERT_INTERVAL_MINUTES: '0',
      PAYMENT_RECOVERY_INTERVAL_MINUTES: '0',
      REFUND_CHECK_INTERVAL_MINUTES: '0',
      EMAIL_QUEUE_INTERVAL_MINUTES: '0',
      EBAY_SYNC_INTERVAL_MINUTES: '0',
      EBAY_RECONCILE_INTERVAL_MINUTES: '0',
      PAYMENTS_SANDBOX_GUARD: 'on',
      ...(standIn ? { PAYMENTS_SANDBOX_STAND_IN: standIn } : {}),
    };
  }

  /** Starts the API (again), with SQUARE_CANCEL_DECLINED on or off, and signs the owner in. */
  async start({ cancelDeclined = false } = {}) {
    await this.stopApi();
    this.port = await freePort();
    this.base = `http://127.0.0.1:${this.port}`;
    const guard = pathToFileURL(
      join(this.root, 'scripts', 'payments-sandbox', 'provider-guard.mjs'),
    );
    const api = spawn(
      process.execPath,
      ['--import', guard.href, join(this.root, 'dist', 'main.js')],
      {
        cwd: this.folder,
        env: this.apiEnv(cancelDeclined),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    );
    this.api = api;
    const keep = (chunk) => {
      this.log.push(...String(chunk).split('\n').filter(Boolean));
      if (this.log.length > 400) this.log.splice(0, this.log.length - 400);
    };
    api.stdout.on('data', keep);
    api.stderr.on('data', keep);
    api.on('message', (message) => {
      if (message?.call) this.calls.push(message.call);
      if (message?.pong) this.pings.get(message.pong)?.();
    });
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (!(await this.answers())) {
      if (api.exitCode !== null || Date.now() > deadline)
        throw new Error(`The shop's API did not start.\n${this.log.slice(-25).join('\n')}`);
      await new Promise((r) => setTimeout(r, 250));
    }
    const login = await this.http('POST', '/auth/login', {
      email: OWNER,
      password: this.password,
    });
    if (!login.body.accessToken)
      throw new Error(`The owner could not sign in to the throwaway shop (${login.status}).`);
    this.owner = login.body.accessToken;
  }

  answers() {
    return fetch(`${this.base}/health/live`, { signal: AbortSignal.timeout(5000) })
      .then((r) => r.ok)
      .catch(() => false);
  }

  /** A call to the shop's own API, as the website (or, with `admin`, the admin) makes it. */
  async http(method, path, body, { admin = false } = {}) {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(admin ? { authorization: `Bearer ${this.owner}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }

  admin(method, path, body) {
    return this.http(method, path, body, { admin: true });
  }

  /** The provider calls the API has made since the last time this was asked. */
  async takeCalls() {
    const id = randomUUID();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5000);
      this.pings.set(id, () => {
        clearTimeout(timer);
        resolve();
      });
      if (this.api?.connected) this.api.send({ ping: id });
      else resolve();
    });
    this.pings.delete(id);
    return this.calls.splice(0);
  }

  /** The next capture at PayPal is asked to be refused with this issue (sandbox only, PayPal's own negative testing). */
  mockNextPayPalCapture(issue) {
    this.api.send({ mockPayPal: issue });
  }

  async order(id) {
    const { rows } = await this.db.query(
      `select status, total_cents, provider_payment_id, square_order_id, paid_at is not null as paid,
              restocked_at is not null as restocked
         from public.orders where id = $1`,
      [id],
    );
    return rows[0];
  }

  async events(id) {
    const { rows } = await this.db.query(
      'select event_type, data from public.order_events where order_id = $1 order by id',
      [id],
    );
    return rows;
  }

  async stock(product) {
    const { rows } = await this.db.query(
      'select quantity from public.inventory_snapshots where square_variation_id = $1',
      [variationId(product)],
    );
    return Number(rows[0].quantity);
  }

  async stopApi() {
    const { api } = this;
    this.api = null;
    if (!api || api.exitCode !== null || api.signalCode !== null) return;
    const gone = new Promise((resolve) => api.once('exit', resolve));
    api.kill('SIGTERM');
    const hard = setTimeout(() => api.kill('SIGKILL'), 12_000);
    await gone;
    clearTimeout(hard);
  }

  async close() {
    await this.stopApi();
    await this.socket?.stop().catch(() => undefined);
    await this.db?.close().catch(() => undefined);
    if (this.folder) rmSync(this.folder, { recursive: true, force: true, maxRetries: 5 });
  }
}
