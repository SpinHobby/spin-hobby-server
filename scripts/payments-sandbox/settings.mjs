// What `npm run payments:sandbox` may run with: the sandbox keys, read from .env.sandbox (or the shell), and every reason to refuse.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { standInUrl } from './provider-guard.mjs';

/** A reason not to start at all (exit code 2). */
export class Refusal extends Error {}

const SQUARE_KEYS = ['SQUARE_ACCESS_TOKEN', 'SQUARE_APPLICATION_ID', 'SQUARE_LOCATION_ID'];
const PAYPAL_KEYS = ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET'];
/** The only names looked at; anything else in the file or the shell is ignored. */
const READ = [
  ...SQUARE_KEYS,
  ...PAYPAL_KEYS,
  'SQUARE_ENVIRONMENT',
  'SQUARE_ENV',
  'SQUARE_API_VERSION',
  'PAYPAL_ENV',
  'DATABASE_URL',
  'DEV_DATABASE_URL',
  'NODE_ENV',
  'APP_ENV',
  'RENDER',
];

export const USAGE = `npm run payments:sandbox [-- options]

  --skip-paypal            leave out every PayPal case
  --paypal-wait <minutes>  how long to wait for you to approve the PayPal payment (default 10, at most 25)
  --refund-wait <seconds>  how long to follow a refund the provider has not finished (default 120)
  --env-file <file>        where the sandbox keys are (default .env.sandbox; it must be ignored by git)
  --out <folder>           where the report is saved (default payments-sandbox-reports)
  --skip-build             use the API as it was last built
  --help

docs/PAYMENTS-SANDBOX.md explains the keys and the report.`;

const number = (name, value, min, max) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max)
    throw new Refusal(`--${name} must be a number from ${min} to ${max}.`);
  return n;
};

export function readOptions(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        'skip-paypal': { type: 'boolean', default: false },
        'paypal-wait': { type: 'string', default: '10' },
        'refund-wait': { type: 'string', default: '120' },
        'env-file': { type: 'string', default: '.env.sandbox' },
        out: { type: 'string', default: 'payments-sandbox-reports' },
        'skip-build': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    throw new Refusal(`${error.message}\n\n${USAGE}`);
  }
  return {
    skipPayPal: values['skip-paypal'],
    // an unpaid checkout holds its item for 30 minutes, so the wait ends well before that
    paypalWaitMs: number('paypal-wait', values['paypal-wait'], 0, 25) * 60_000,
    refundWaitMs: number('refund-wait', values['refund-wait'], 0, 1800) * 1000,
    envFile: values['env-file'],
    out: values.out,
    skipBuild: values['skip-build'],
    help: values.help,
  };
}

/** Refuses a key file that git would pick up (one outside any repository is fine). */
function mustBeIgnored(file) {
  try {
    execFileSync('git', ['check-ignore', '-q', file], { cwd: dirname(file), stdio: 'ignore' });
  } catch (error) {
    if (error.status === 1)
      throw new Refusal(
        `${file} is not ignored by git, so its keys could be committed by mistake. Use .env.sandbox.`,
      );
  }
}

function readFile(root, envFile, named) {
  const file = resolve(root, envFile);
  if (!existsSync(file)) {
    if (named) throw new Refusal(`${file} does not exist.`);
    return {};
  }
  mustBeIgnored(file);
  return parseEnv(readFileSync(file, 'utf8'));
}

function refuseProduction(get) {
  const square = get('SQUARE_ENV') || get('SQUARE_ENVIRONMENT');
  if (square !== 'sandbox' || (get('SQUARE_ENVIRONMENT') || 'sandbox') !== 'sandbox')
    throw new Refusal(
      'SQUARE_ENVIRONMENT must be "sandbox". This check never runs against the real Square.',
    );
  if (get('PAYPAL_ENV') !== 'sandbox')
    throw new Refusal(
      'PAYPAL_ENV must be "sandbox". This check never runs against the real PayPal.',
    );
  if (get('NODE_ENV') === 'production' || get('APP_ENV') || get('RENDER'))
    throw new Refusal(
      'These are the settings of a deployed shop (NODE_ENV=production, APP_ENV or RENDER is set). Run this on your own computer.',
    );
  const appId = get('SQUARE_APPLICATION_ID');
  if (appId && !appId.startsWith('sandbox-'))
    throw new Refusal(
      'SQUARE_APPLICATION_ID is not a sandbox one (those start with "sandbox-"). Copy the three Square values from the Sandbox side of the Square developer page.',
    );
}

/** The run always makes its own database; an address of another one in its settings means they are the wrong settings. */
function refuseOtherDatabase(get) {
  for (const name of ['DATABASE_URL', 'DEV_DATABASE_URL']) {
    const value = get(name);
    if (!value) continue;
    let host = '';
    try {
      host = new URL(value).hostname;
    } catch {
      /* not an address: refused below */
    }
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host))
      throw new Refusal(
        `${name} points at a database that is not on this computer. This check only uses a throwaway database it makes itself: take ${name} out and run it again.`,
      );
  }
}

/** Reads and checks everything; throws a Refusal. `shell` is process.env. */
export function readSettings(root, options, shell) {
  const file = readFile(root, options.envFile, options.envFile !== '.env.sandbox');
  const found = Object.fromEntries(
    READ.map((name) => [name, (shell[name] || file[name] || '').trim()]),
  );
  const get = (name) => found[name];
  refuseProduction(get);
  refuseOtherDatabase(get);
  let standIn;
  try {
    standIn = standInUrl(shell.PAYMENTS_SANDBOX_STAND_IN);
  } catch (error) {
    throw new Refusal(error.message);
  }
  const missing = (names) => names.filter((name) => !get(name));
  const noSquare = missing(SQUARE_KEYS);
  const noPayPal = missing(PAYPAL_KEYS);
  if (noSquare.length && (noPayPal.length || options.skipPayPal))
    throw new Refusal(
      `No sandbox keys to run with. Missing: ${[...noSquare, ...(options.skipPayPal ? [] : noPayPal)].join(', ')}. Put them in .env.sandbox (docs/PAYMENTS-SANDBOX.md).`,
    );
  const pick = (names) => Object.fromEntries(names.map((name) => [name, get(name)]));
  return {
    standIn,
    /** Why a provider's cases are left out, or null when they run. */
    leftOut: {
      Square: noSquare.length ? `no keys (${noSquare.join(', ')})` : null,
      PayPal: options.skipPayPal
        ? 'left out with --skip-paypal'
        : noPayPal.length
          ? `no keys (${noPayPal.join(', ')})`
          : null,
    },
    keys: {
      ...(noSquare.length ? {} : pick(SQUARE_KEYS)),
      ...(noPayPal.length || options.skipPayPal ? {} : pick(PAYPAL_KEYS)),
    },
    squareApiVersion: get('SQUARE_API_VERSION'),
  };
}

/** Takes every key (and anything that looks like an email or a bearer token) out of a text before it is printed or saved. */
export const scrubber = (keys) => {
  const secrets = Object.values(keys)
    .filter((value) => value.length > 3)
    .sort((a, b) => b.length - a.length);
  return (value) =>
    secrets
      .reduce((out, secret) => out.replaceAll(secret, '(key)'), String(value))
      .replace(/Bearer\s+\S+/gi, 'Bearer (key)')
      .replace(/[^\s"'<>(),:]+@[^\s"'<>(),:]+/g, '(email)');
};
