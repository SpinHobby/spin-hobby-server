// Tries the shop's payment code against the Square and PayPal SANDBOXES and writes down what differs from what the code expects:
//   npm run payments:sandbox
//
// It starts the API on a throwaway database on this computer, with a few products of its own, and buys, declines, refunds and cancels
// through the same HTTP routes the website and the admin use. After each case it compares the order, its history, the stock and what the
// provider holds. The sandbox keys come from .env.sandbox (never committed) or the shell. It refuses to start with anything that is not a
// sandbox setting. docs/PAYMENTS-SANDBOX.md has the keys, the cases and how to read the report.
//
// Exit code: 0 nothing differs, 1 something differs or a provider could not be reached, 2 refused to start.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  BY_HAND,
  NotRun,
  PAYPAL_CASES,
  SQUARE_CASES,
  Stop,
  Trial,
} from './payments-sandbox/cases.mjs';
import { NotHeld, ProviderReader, Unreachable } from './payments-sandbox/providers.mjs';
import { callLine, countResults, RESULTS, saveReport } from './payments-sandbox/report.mjs';
import {
  readOptions,
  readSettings,
  Refusal,
  scrubber,
  USAGE,
} from './payments-sandbox/settings.mjs';
import { SandboxShop } from './payments-sandbox/shop.mjs';

const root = join(import.meta.dirname, '..');
let scrub = String;
const say = (text) => console.log(scrub(text));

function commit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'unknown';
  }
}

function build(skip) {
  if (skip && existsSync(join(root, 'dist', 'main.js'))) return;
  say('Building the API...');
  execFileSync(
    process.execPath,
    [join(root, 'node_modules', '@nestjs', 'cli', 'bin', 'nest.js'), 'build'],
    {
      cwd: root,
      stdio: ['ignore', 'inherit', 'inherit'],
    },
  );
}

/**
 * Runs one case and says how it went. When one of the shop's own calls was lost, what differs may only follow from that, so the case is
 * "not run". When only this script's look at the provider failed, the differences found before it still count.
 */
async function runCase(c, provider, env) {
  await env.shop.takeCalls(); // what an earlier case left behind is not this one's
  const trial = new Trial(env);
  let reason = null;
  let unreachable = false;
  try {
    await c.run(trial);
  } catch (error) {
    if (error instanceof Unreachable) {
      unreachable = true;
      reason = error.message;
    } else if (error instanceof NotHeld) {
      trial.expect('the provider holds what the shop recorded', 'yes', error.message);
    } else if (error instanceof NotRun) reason = error.message;
    else if (!(error instanceof Stop)) {
      // the shop itself did not answer, or this script is wrong: shown, and counted as a difference
      trial.expect('the case runs to its end', 'yes', error.message);
    }
  }
  const calls = await env.shop.takeCalls();
  const lost = calls.find((call) => call.lost);
  const differs = trial.checks.some((check) => !check.ok);
  const unknown = lost && differs;
  if (unknown) {
    unreachable = true;
    reason = `${lost.provider}: ${lost.lost}, so the outcome is not known`;
  }
  const result = differs && !unknown ? 'differs' : reason ? 'not run' : 'pass';
  return {
    id: c.id,
    title: c.title,
    provider,
    result,
    ...(reason ? { reason } : {}),
    ...(unreachable ? { unreachable } : {}),
    orders: trial.orders,
    notes: trial.notes,
    checks: trial.checks,
    calls,
  };
}

function print(c) {
  say(
    `  ${RESULTS[c.result].padEnd(8)}${c.provider}: ${c.title}${c.reason ? ` (${c.reason})` : ''}`,
  );
  const failed = (c.checks ?? []).filter((check) => !check.ok);
  if (!failed.length) return;
  for (const k of failed)
    say(
      `            ${k.what}: expected ${JSON.stringify(k.expected)}, found ${JSON.stringify(k.found)}`,
    );
  for (const call of c.calls) say(`            ${callLine(call)}`);
}

async function main() {
  const options = readOptions(process.argv.slice(2));
  if (options.help) return console.log(USAGE);
  const settings = readSettings(root, options, process.env);
  scrub = scrubber(settings.keys);

  const standIn = !!settings.standIn;
  say(
    standIn
      ? '\nPayment check against a local stand-in (no sandbox is contacted).\n'
      : '\nPayment check against the Square and PayPal sandboxes. No real money moves.\n',
  );
  build(options.skipBuild);

  const report = {
    startedAt: new Date().toISOString(),
    finished: false,
    standIn,
    commit: commit(),
    squareApiVersion: settings.squareApiVersion || "the account's default",
    firstOrderId: 0,
    cases: [],
  };
  const folder = resolve(root, options.out);
  let files = null;
  const add = (c) => {
    report.cases.push(c);
    print(c);
    files = saveReport(folder, report, scrub); // after every case, so a run that is stopped leaves what it found
  };

  say('Starting a throwaway shop on this computer...');
  const shop = await SandboxShop.create(root, settings);
  const stop = async () => {
    await shop.close();
    if (files) say(`\nStopped. What was found so far: ${files.markdown}`);
    process.exit(130);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    report.firstOrderId = shop.firstOrderId;
    const provider = new ProviderReader(settings);
    const env = {
      shop,
      provider,
      memo: {},
      say,
      options: {
        ...options,
        pollMs: standIn ? 100 : 3000,
        closeWaitMs: standIn ? 10_000 : 45_000,
      },
    };
    await shop.start();
    say('');
    await runProvider('Square', SQUARE_CASES, {
      leftOut: settings.leftOut.Square,
      problem: () => provider.squareProblem(),
    });
    await runProvider('PayPal', PAYPAL_CASES, {
      leftOut: settings.leftOut.PayPal,
      problem: () => provider.paypalProblem(),
    });
    for (const c of BY_HAND) add({ ...c, provider: 'Square', result: 'by hand' });

    async function runProvider(name, cases, { leftOut, problem }) {
      const found = leftOut ? null : await problem();
      if (leftOut || found) {
        for (const c of cases)
          add({
            id: c.id,
            title: c.title,
            provider: name,
            result: 'not run',
            reason: leftOut ?? found,
            ...(found ? { unreachable: true } : {}),
          });
        return;
      }
      const active = await shop.admin('PUT', '/admin/settings', {
        payment_provider: name.toLowerCase(),
      });
      if (active.status !== 200)
        throw new Error(`The throwaway shop could not switch to ${name} (${active.status}).`);
      let cancelDeclined = false;
      for (const c of cases) {
        if (!!c.cancelDeclined !== cancelDeclined) {
          // (it only ever concerns Square, so the PayPal cases after it run on the same API)
          cancelDeclined = !cancelDeclined;
          await shop.start({ cancelDeclined });
        }
        add(await runCase(c, name, env));
      }
    }
  } finally {
    await shop.close();
  }

  report.finished = true;
  files = saveReport(folder, report, scrub);
  const counts = countResults(report.cases);
  say(
    `\n${counts.pass} passed, ${counts.differs} differ, ${counts['not run']} not run, ${counts['by hand']} by hand (the steps are in the report).`,
  );
  say(`Report: ${files.markdown}\n        ${files.json}\n`);
  if (counts.differs || report.cases.some((c) => c.unreachable)) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  if (error instanceof Refusal) {
    console.error(`\nNot started: ${scrub(error.message)}\n`);
    process.exitCode = 2;
  } else {
    console.error(`\nThe check stopped: ${scrub(error.stack ?? error.message)}\n`);
    process.exitCode = 1;
  }
}
