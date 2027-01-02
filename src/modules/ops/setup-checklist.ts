import {
  apiDocsEnabled,
  isEnvSet,
  isProduction,
  isStaging,
  sentryDsn,
} from '../../config/app.config.js';
import { ownerEmails, staffEmails } from '../../config/auth.config.js';
import {
  ebayClientId,
  ebayClientSecret,
  ebayDeletionEndpoint,
  ebayIsProduction,
  ebayReconcileIntervalMinutes,
  ebayRuName,
  ebaySyncIntervalMinutes,
  ebayTokenKey,
  ebayVerificationToken,
} from '../../config/ebay.config.js';
import {
  broadcastsOn,
  emailAllowlistOn,
  emailSignupEnabled,
  followArrivalsOn,
  fromEmail,
  mailTransport,
  orderAlertEmails,
  orderAlertsOff,
  paymentAlertEmails,
  resendApiKey,
  resendDailyLimit,
  resendMonthlyLimit,
  restockEmailsOn,
  shopMailingAddress,
  winBackOn,
} from '../../config/email.config.js';
import { wishlistNotesEnabled } from '../../config/notes.config.js';
import { holdPaypalUnits, paymentAlertIntervalMinutes } from '../../config/orders.config.js';
import {
  paymentProviderTimeoutMs,
  paymentRecoveryIntervalMinutes,
  refundCheckIntervalMinutes,
} from '../../config/payments.config.js';
import {
  paypalClientId,
  paypalClientSecret,
  paypalIsLive,
  paypalWebhookId,
} from '../../config/paypal.config.js';
import { facePointsEnabled } from '../../config/photos.config.js';
import { localPickupInstructions, localPickupSwitchOn } from '../../config/pickup.config.js';
import { saleEventsEnabled } from '../../config/sales.config.js';
import { easypostApiKey, shipFrom, shippingLabelsEnabled } from '../../config/shipping.config.js';
import {
  squareAccessToken,
  squareApplicationId,
  squareIsProduction,
  squareLocationId,
  squareSyncIntervalMinutes,
  squareWebhookSignatureKey,
  squareWebhookUrl,
} from '../../config/square.config.js';
import { mayEmail } from '../../integrations/email/email.service.js';

/*
 * The owner's checklist of server settings (GET /admin/ops/setup, Admin > Settings): what is set, what each missing one costs and
 * where to set it. An answer only ever says set or not set, a count, a number of minutes or emails, or on/off: never a value, a part of
 * one, or an email address (test/e2e/setup-checklist.e2e-spec.ts checks it).
 */

/** `missing`: needs fixing. `check`: only a person can look (often a dashboard we cannot see). `off`: not used here, never a fault. */
export type SetupState = 'ok' | 'missing' | 'off' | 'check';
export type SetupEnvironment = 'live' | 'staging' | 'local';

export interface SetupItem {
  key: string;
  group: string;
  title: string;
  state: SetupState;
  /** How it stands, and what it costs when it is not set. */
  says: string;
  /** The next step; empty when there is nothing to do. */
  fix: string;
  /** Where the step is done. */
  where: string;
}
export interface SetupGroup {
  key: string;
  title: string;
  items: SetupItem[];
}

/** What the checklist needs from the database. Each part is null when the database could not be asked. */
export interface SetupFacts {
  settings: {
    payment_provider: string;
    ship_from_postal: string | null;
    ship_from_city: string | null;
    ship_from_province: string | null;
  } | null;
  /** Minutes since Square's last webhook; `ageMinutes` is null when none has ever arrived. */
  squareWebhook: { ageMinutes: number | null } | null;
}

export const setupEnvironment = (): SetupEnvironment =>
  isStaging() ? 'staging' : isProduction() ? 'live' : 'local';

/** One sentence above the list: which copy of the shop these settings belong to. */
export const ENVIRONMENT_SAYS: Record<SetupEnvironment, string> = {
  live: 'These are the settings of the live shop.',
  staging:
    'These are the settings of the staging copy, not of the live shop. What staging can do without is listed as off.',
  local:
    'This is a copy on a computer, not the live shop. Nothing has to be set here, so a missing setting is listed as off.',
};

/** Above this a charge is waited for so long that the payment check has to wait more than its usual minute as well. */
const MAX_PROVIDER_TIMEOUT_SECONDS = 45;
/** Square sends a webhook for every sale and stock change, so this long without one is worth a look. */
const QUIET_WEBHOOK_DAYS = 3;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const addresses = (n: number) => plural(n, 'address', 'addresses');
const minutes = (n: number) => `every ${n === 1 ? 'minute' : `${n} minutes`}`;
const age = (m: number) =>
  m < 60
    ? plural(m, 'minute')
    : m < 48 * 60
      ? plural(Math.floor(m / 60), 'hour')
      : plural(Math.floor(m / 1440), 'day');
const emailCount = (list: string[]) =>
  new Set(list.map((e) => e.toLowerCase()).filter((e) => e.includes('@'))).size;

type Draft = Omit<SetupItem, 'group' | 'fix'> & {
  fix?: string;
  /** Staging does well without it, so it is not a fault there. */
  liveOnly?: boolean;
  /** Wrong in every environment, a computer included. */
  everywhere?: boolean;
};

/** Every group of the checklist, worked out from the settings as they are now. */
export function setupChecklist(facts: SetupFacts): SetupGroup[] {
  const here = setupEnvironment();
  const onServer = (...names: string[]) =>
    here === 'local'
      ? `The server's .env file: ${names.join(', ')}`
      : `Render, the API service, Environment: ${names.join(', ')}`;

  /** A setting that is either there or not. */
  const needed = (
    key: string,
    name: string,
    title: string,
    set: unknown,
    costs: string,
    fix: string,
    more: Partial<Draft> = {},
  ): Draft => ({
    key,
    title,
    state: set ? 'ok' : 'missing',
    says: set ? 'Set.' : `Not set. ${costs}`,
    fix,
    where: onServer(name),
    ...more,
  });
  /** Something only a person can look at, on a dashboard this server cannot see. */
  const byHand = (key: string, title: string, says: string, fix: string, where: string): Draft => ({
    key,
    title,
    state: 'check',
    says,
    fix,
    where,
    liveOnly: true,
  });
  /** A feature that is off until the owner wants it. `lacks`: what an "on" switch still needs to do anything. */
  const feature = (
    key: string,
    name: string,
    title: string,
    on: boolean,
    does: string,
    website: string,
    lacks?: { says: string; fix: string; where: string } | false,
  ): Draft => {
    if (on && lacks) return { key, title, state: 'missing', ...lacks };
    return {
      key,
      title,
      state: on ? 'ok' : 'off',
      says: `${on ? 'On' : 'Off'}. ${does}`,
      fix: `${on ? '' : `Set ${name}=on when you want it. `}${website}`,
      where: onServer(name),
    };
  };
  const flag = (name: string) =>
    `The website's own flag "${name}" also has to be on (src/features.ts).`;

  const group = (key: string, title: string, drafts: (Draft | false)[]): SetupGroup => ({
    key,
    title,
    items: drafts
      .filter((d): d is Draft => !!d)
      .map(({ liveOnly, everywhere, ...d }) => {
        const normalHere = here === 'local' ? !everywhere : here === 'staging' && !!liveOnly;
        const state =
          normalHere && (d.state === 'missing' || d.state === 'check') ? 'off' : d.state;
        return { ...d, group: key, state, fix: d.fix ?? '' };
      })
      // a setting that is fine has no next step; a feature that is on may still name its website flag
      .map((i) => (i.state === 'ok' && key !== 'optional' ? { ...i, fix: '' } : i)),
  });

  const address = shopMailingAddress();
  const needsAddress = (says: string) =>
    !address && {
      says,
      fix: "Set the shop's public mailing address, or turn this off.",
      where: onServer('SHOP_MAILING_ADDRESS'),
    };

  // ---- Alerts ---------------------------------------------------------------------------------------
  const owners = emailCount(ownerEmails());
  const staff = emailCount(staffEmails());
  const newOrder = orderAlertEmails();
  const money = paymentAlertEmails();
  const everyAlert = [...new Set([...newOrder, ...money])];
  // the pretend inbox on a computer takes every address
  const held = mailTransport() === 'mailpit' ? 0 : everyAlert.filter((to) => !mayEmail(to)).length;
  const timeoutSeconds = paymentProviderTimeoutMs() / 1000;
  const chosenList = isEnvSet('ORDER_ALERT_EMAILS') && !orderAlertsOff();
  const moneyTo = money.length
    ? `The emails about payment problems go to ${addresses(money.length)}.`
    : 'The emails about payment problems reach nobody either.';

  const orderAlerts = (): Draft => {
    const base = {
      key: 'alerts.newOrder',
      title: 'New order emails',
      where: onServer('ORDER_ALERT_EMAILS'),
    };
    if (orderAlertsOff())
      return {
        ...base,
        state: money.length ? 'off' : 'missing',
        says: `Switched off: nobody is emailed about a new order. ${moneyTo}`,
        fix: money.length
          ? 'To get them, list the addresses, or leave the setting empty for every owner and staff address.'
          : 'Set OWNER_EMAILS, so somebody hears of a payment problem.',
      };
    if (!newOrder.length)
      return {
        ...base,
        state: 'missing',
        says: `${chosenList ? 'The list holds no email address' : 'Nobody is named'}, so nobody hears of a new order. ${moneyTo}`,
        fix: 'List one or more addresses, separated by commas.',
      };
    return {
      ...base,
      state: 'ok',
      says: chosenList
        ? `Sent to the ${addresses(newOrder.length)} on its list.`
        : `No list of its own, so they go to every owner and staff address (${newOrder.length}).`,
    };
  };

  const allowlist = (): Draft => {
    const base = {
      key: 'alerts.allowlist',
      title: 'Limit on who gets email',
      where: onServer('EMAIL_ALLOWLIST'),
    };
    const heldSays = `${addresses(held)} of the ${everyAlert.length} that should get alerts would be held back.`;
    if (!emailAllowlistOn())
      return held
        ? {
            ...base,
            state: 'missing',
            says: `No limit is set, but ${addresses(held)} of the ${everyAlert.length} that should get alerts can never receive email.`,
            fix: 'Use real addresses.',
            where: onServer('ORDER_ALERT_EMAILS', 'OWNER_EMAILS', 'STAFF_EMAILS'),
          }
        : { ...base, state: 'ok', says: 'No limit: everyone can get email.' };
    if (here === 'live')
      return {
        ...base,
        state: 'missing',
        says: `On: only the addresses it names, and the owner and staff addresses, get email, so other shoppers get no receipts or sign-in codes. ${held ? heldSays : 'No alert is held back.'}`,
        fix: 'Empty it on the live shop.',
      };
    return {
      ...base,
      state: held ? 'missing' : 'check',
      says: `On: only the addresses it names, and the owner and staff addresses, get email. ${held ? heldSays : 'No alert is held back.'}`,
      fix: held
        ? 'Add every alert address to it, or empty it.'
        : 'Empty it if other testers should get email too.',
    };
  };

  const alerts = group('alerts', 'Alerts', [
    {
      ...needed(
        'alerts.owners',
        'OWNER_EMAILS',
        'Owner addresses',
        owners,
        'Alerts have no owner to go to, and no account becomes an owner by itself.',
        "List the owners' real addresses, separated by commas.",
      ),
      ...(owners && { says: `${addresses(owners)} set.` }),
    },
    {
      key: 'alerts.staff',
      title: 'Staff addresses',
      state: staff ? 'ok' : 'off',
      says: staff
        ? `${addresses(staff)} set.`
        : 'None set, so alerts without a list of their own go to the owners only.',
      fix: "List staff members' addresses if they should get alerts too.",
      where: onServer('STAFF_EMAILS'),
    },
    orderAlerts(),
    allowlist(),
    {
      key: 'alerts.payments',
      title: 'Payment problem emails',
      state: paymentAlertIntervalMinutes() > 0 ? 'ok' : 'missing',
      says:
        paymentAlertIntervalMinutes() > 0
          ? `Looked for ${minutes(paymentAlertIntervalMinutes())}.`
          : 'Switched off: nobody is told when a charge gets no answer.',
      fix: 'Remove the setting (it is then every 2 minutes).',
      where: onServer('PAYMENT_ALERT_INTERVAL_MINUTES'),
    },
    {
      key: 'alerts.recovery',
      title: 'Payment check',
      state: paymentRecoveryIntervalMinutes() > 0 ? 'ok' : 'missing',
      says:
        paymentRecoveryIntervalMinutes() > 0
          ? `Square or PayPal is asked about unanswered charges ${minutes(paymentRecoveryIntervalMinutes())}.`
          : 'Switched off: a charge with no answer is never looked up, so a paid order can stay unpaid here.',
      fix: 'Remove the setting (it is then every 2 minutes).',
      where: onServer('PAYMENT_RECOVERY_INTERVAL_MINUTES'),
    },
    {
      key: 'alerts.refunds',
      title: 'Refund check',
      state: refundCheckIntervalMinutes() > 0 ? 'ok' : 'missing',
      says:
        refundCheckIntervalMinutes() > 0
          ? `Unfinished refunds are looked up ${minutes(refundCheckIntervalMinutes())}.`
          : 'Switched off: a refund that is still pending stays so until someone repeats it.',
      fix: 'Remove the setting (it is then every 5 minutes).',
      where: onServer('REFUND_CHECK_INTERVAL_MINUTES'),
    },
    {
      key: 'alerts.timeout',
      title: 'Time limit for a payment',
      state: timeoutSeconds <= MAX_PROVIDER_TIMEOUT_SECONDS ? 'ok' : 'missing',
      says:
        timeoutSeconds <= MAX_PROVIDER_TIMEOUT_SECONDS
          ? `${plural(timeoutSeconds, 'second')}.`
          : `${timeoutSeconds} seconds: buyers wait that long at checkout, and the payment check has to wait longer too.`,
      fix: `Set it to ${MAX_PROVIDER_TIMEOUT_SECONDS} or less, or remove it (it is then 20).`,
      where: onServer('PAYMENT_PROVIDER_TIMEOUT_SECONDS'),
      everywhere: true,
    },
  ]);

  // ---- Email ----------------------------------------------------------------------------------------
  const limit = (key: string, name: string, title: string, value: number, per: string): Draft => {
    const base = { key, title, where: onServer(name) };
    if (!Number.isFinite(value))
      return {
        ...base,
        state: 'missing',
        says: 'Set, but it is not a number, so sending cannot be planned around it.',
        fix: 'Type the number of emails only, such as 100.',
      };
    const n = value.toLocaleString('en-CA');
    if (!isEnvSet(name))
      return {
        ...base,
        state: 'check',
        says: `Not set, so the default of ${n} emails a ${per} is used. Past it, emails wait for the next ${per}.`,
        fix: 'Look at your plan in Resend and set its limit here, even when it is the same. 0 means the plan has no limit.',
      };
    return {
      ...base,
      state: 'ok',
      says: value
        ? `${n} emails a ${per}.`
        : `No limit a ${per}. Only right when the Resend plan has none.`,
    };
  };
  const transport = mailTransport();
  const noEmail =
    transport === 'mailpit'
      ? 'Email goes to a pretend inbox only, so nobody really gets any.'
      : 'No email is sent: no receipts, sign-in codes or alerts.';
  const email = group('email', 'Email', [
    needed(
      'email.key',
      'RESEND_API_KEY',
      'Resend key',
      resendApiKey(),
      noEmail,
      'Make an API key in Resend and set it.',
    ),
    needed(
      'email.from',
      'FROM_EMAIL',
      'Sender address',
      fromEmail(),
      noEmail,
      'Set an address on the domain that is verified in Resend.',
    ),
    !!(resendApiKey() && fromEmail()) &&
      transport !== 'resend' && {
        key: 'email.transport',
        title: 'Where email goes',
        state: 'missing',
        says:
          transport === 'off'
            ? 'Email is switched off, although Resend is set up: nobody gets any.'
            : 'Email goes to a pretend inbox, although Resend is set up: nobody gets any.',
        fix: 'Remove the setting.',
        where: onServer('MAIL_TRANSPORT'),
      },
    limit('email.daily', 'RESEND_DAILY_LIMIT', 'Emails a day', resendDailyLimit(), 'day'),
    limit('email.monthly', 'RESEND_MONTHLY_LIMIT', 'Emails a month', resendMonthlyLimit(), 'month'),
    needed(
      'email.address',
      'SHOP_MAILING_ADDRESS',
      "The shop's mailing address",
      address,
      'Review requests, news and arrival emails are not sent, and the foot of other emails says only "Canada". Canada\'s anti-spam law asks for an address in marketing email.',
      'Choose the address shoppers may see, and set it.',
      { liveOnly: true },
    ),
  ]);

  // ---- Square and PayPal ----------------------------------------------------------------------------
  const provider = facts.settings?.payment_provider ?? null;
  const unread = 'The database did not answer, so this could not be read.';
  const again = 'Press "Check again" in a moment.';
  /** A provider checkout does not use, with nothing set up, is off. Not knowing which one checkout uses makes a gap a question. */
  const unusedAs =
    (used: boolean, name: string) =>
    (d: Draft): Draft => {
      if (used || d.state === 'ok' || d.everywhere) return d;
      if (!provider) return { ...d, state: 'check', says: `${d.says} ${unread}` };
      return { ...d, state: 'off', says: `${d.says} Checkout does not use ${name} now.` };
    };

  // Square also holds the stock, so with a token set its gaps matter whoever takes the payments
  const squareUsed = provider === 'square' || !!squareAccessToken();
  // and on the live shop the stock cannot be read at all without these two
  const stockNeeds = here === 'live' ? ['square.token', 'square.location'] : [];
  const interval = squareSyncIntervalMinutes();
  const syncEvery = Number.isFinite(interval) && interval > 0 ? interval : 0;
  const refused =
    'Every message from Square is refused, so an item sold at the till can stay for sale online ' +
    (syncEvery
      ? 'until the next sync.'
      : 'for a long time: the stock sync is off too, so it stays until someone runs a sync.');
  const messagesRefused = !squareWebhookSignatureKey() || !squareWebhookUrl();
  const lastWebhook = (): Draft => {
    const base = {
      key: 'square.lastWebhook',
      title: "Square's last message",
      where: 'Square Developer, your application, Webhooks: the delivery log',
      liveOnly: true,
    };
    if (!facts.squareWebhook) return { ...base, state: 'check', says: unread, fix: again };
    const m = facts.squareWebhook.ageMinutes;
    if (m === null)
      return {
        ...base,
        state: 'check',
        says: syncEvery
          ? 'None has arrived yet, so sales at the till reach the website only through the stock sync.'
          : 'None has arrived yet, and the stock sync is off too, so sales at the till reach the website only when someone runs a sync.',
        fix: 'Look at the delivery log, and check the webhook key and address above.',
      };
    return m > QUIET_WEBHOOK_DAYS * 1440
      ? {
          ...base,
          state: 'check',
          says: `The last one came ${age(m)} ago. Normal if nothing was sold or counted since.`,
          fix: 'Otherwise look at the delivery log for failed messages.',
        }
      : { ...base, state: 'ok', says: `The last one came ${age(m)} ago.` };
  };
  /** Live keys on the live shop, test keys everywhere else. */
  const mode = (
    key: string,
    name: string,
    liveWord: string,
    isLive: boolean,
    where: string,
  ): Draft => {
    const base = { key, title: 'Live or sandbox', where, everywhere: isLive };
    if (here === 'live')
      return isLive
        ? { ...base, state: 'ok', says: 'Live.' }
        : {
            ...base,
            state: 'missing',
            says: `Sandbox: the shop talks to ${name}'s test side, so no real money is taken.`,
            fix: `Set it to ${liveWord}, with the live keys.`,
          };
    return isLive
      ? {
          ...base,
          state: 'missing',
          says: `Live: a test order here would use the real ${name} account.`,
          fix: 'Set it to sandbox, with the sandbox keys.',
        }
      : { ...base, state: 'ok', says: 'Sandbox, as it should be here.' };
  };

  const square = group(
    'square',
    'Square',
    [
      needed(
        'square.token',
        'SQUARE_ACCESS_TOKEN',
        'Access token',
        squareAccessToken(),
        'The website cannot read products and stock from Square, or take cards.',
        'Copy it from Square Developer, your application, Credentials.',
      ),
      needed(
        'square.location',
        'SQUARE_LOCATION_ID',
        'Location',
        squareLocationId(),
        'The stock sync and checkout need to know which Square location is the shop.',
        'Copy it from Square Developer, your application, Locations.',
      ),
      needed(
        'square.application',
        'SQUARE_APPLICATION_ID',
        'Application id',
        squareApplicationId(),
        'The card form cannot open at checkout.',
        'Copy it from Square Developer, your application, Credentials.',
        // only the card form needs it
        provider && provider !== 'square' && !squareApplicationId() ? { state: 'off' } : {},
      ),
      mode(
        'square.mode',
        'Square',
        'production',
        squareIsProduction(),
        onServer('SQUARE_ENVIRONMENT (or the older SQUARE_ENV, which wins when both are set)'),
      ),
      needed(
        'square.webhookKey',
        'SQUARE_WEBHOOK_SIGNATURE_KEY',
        'Webhook key',
        squareWebhookSignatureKey(),
        refused,
        'Copy the signature key from Square Developer, your application, Webhooks.',
        { liveOnly: true },
      ),
      needed(
        'square.webhookUrl',
        'SQUARE_WEBHOOK_URL',
        'Webhook address',
        squareWebhookUrl(),
        refused,
        'Set exactly the notification address typed in Square Developer.',
        { liveOnly: true },
      ),
      {
        key: 'square.sync',
        title: 'Stock sync',
        state: syncEvery ? 'ok' : 'missing',
        says: syncEvery
          ? `Runs ${minutes(syncEvery)}.`
          : messagesRefused
            ? "Off, and Square's messages are refused too, so an item sold at the till stays for sale online until someone runs a sync."
            : "Off: an item sold at the till leaves the website only when Square's message arrives.",
        fix: 'Set it to 5.',
        where: onServer('SQUARE_SYNC_INTERVAL_MINUTES'),
        liveOnly: true,
      } satisfies Draft,
      lastWebhook(),
      byHand(
        'square.subscriptions',
        'What Square sends messages about',
        'This server cannot see what the webhook is subscribed to.',
        'Check that it has payment.updated, inventory.count.updated and catalog.version.updated.',
        'Square Developer, your application, Webhooks',
      ),
    ].map((d) => unusedAs(squareUsed || stockNeeds.includes(d.key), 'Square')(d)),
  );

  const paypalUsed = provider === 'paypal';
  const paypal = group(
    'paypal',
    'PayPal',
    [
      needed(
        'paypal.client',
        'PAYPAL_CLIENT_ID',
        'Client id',
        paypalClientId(),
        'Nobody can pay with PayPal.',
        'Copy it from the PayPal developer dashboard, Apps & Credentials.',
      ),
      needed(
        'paypal.secret',
        'PAYPAL_CLIENT_SECRET',
        'Client secret',
        paypalClientSecret(),
        'Nobody can pay with PayPal.',
        'Copy it from the PayPal developer dashboard, Apps & Credentials.',
      ),
      mode('paypal.mode', 'PayPal', 'live', paypalIsLive(), onServer('PAYPAL_ENV')),
      needed(
        'paypal.webhook',
        'PAYPAL_WEBHOOK_ID',
        'Webhook id',
        paypalWebhookId(),
        "PayPal's messages are refused, so a payment that got no answer at checkout is found only by the payment check.",
        'Copy the id of the webhook in the PayPal developer dashboard, your app.',
        { liveOnly: true },
      ),
      byHand(
        'paypal.subscriptions',
        'What PayPal sends messages about',
        'This server cannot see what the webhook is subscribed to.',
        'Check that it has PAYMENT.CAPTURE.COMPLETED.',
        'PayPal developer dashboard, your app, Webhooks',
      ),
    ].map(unusedAs(paypalUsed, 'PayPal')),
  );

  // ---- Couriers -------------------------------------------------------------------------------------
  const easypost = easypostApiKey();
  const labels = shippingLabelsEnabled();
  const inAdmin = 'Admin > Settings, Shipping';
  const shipFromPostal = (): Draft => {
    const base = { key: 'couriers.postal', title: 'Ship-from postal code', where: inAdmin };
    if (!facts.settings) return { ...base, state: 'check', says: unread, fix: again };
    if (facts.settings.ship_from_postal) return { ...base, state: 'ok', says: 'Set.' };
    return {
      ...base,
      state: easypost ? 'missing' : 'off',
      says: 'Not set, so checkout shows the flat shipping prices, not what the couriers charge.',
      fix: 'Type the postal code parcels are sent from.',
    };
  };
  const returnAddress = (): Draft => {
    const base = {
      key: 'couriers.returnAddress',
      title: 'Return address on labels',
      where: `${onServer('SHIP_FROM_STREET', 'SHIP_FROM_PHONE')}; the rest in ${inAdmin}`,
    };
    if (!labels)
      return {
        ...base,
        state: 'off',
        says: 'Only needed to buy labels in Admin > Orders, which is off.',
      };
    const from = shipFrom();
    const s = facts.settings;
    const lacks = [
      !from.street && 'the street',
      !from.phone && 'the phone number',
      s && !s.ship_from_city && 'the city',
      s && !s.ship_from_province && 'the province',
      s && !s.ship_from_postal && 'the postal code',
    ].filter((part): part is string => !!part);
    if (lacks.length)
      return {
        ...base,
        state: 'missing',
        says: `No label can be bought. Still missing: ${lacks.join(', ')}.`,
        fix: 'Set what is missing.',
      };
    return s
      ? { ...base, state: 'ok', says: 'Complete.' }
      : { ...base, state: 'check', says: unread, fix: again };
  };
  const couriers = group('couriers', 'Couriers', [
    needed(
      'couriers.key',
      'EASYPOST_API_KEY',
      'EasyPost key',
      easypost,
      labels
        ? 'No label can be bought, and checkout shows the flat shipping prices.'
        : 'Checkout shows the flat shipping prices, not what the couriers charge.',
      'Copy the production key from EasyPost if you want courier prices.',
      easypost || labels ? {} : { state: 'off' },
    ),
    shipFromPostal(),
    {
      key: 'couriers.labels',
      title: 'Buying labels',
      state: labels ? 'ok' : 'off',
      says: labels
        ? 'On. Each label spends money at EasyPost.'
        : 'Off. Turned on, an owner can buy a label in Admin > Orders. Each label spends money at EasyPost.',
      fix: `Set SHIPPING_LABELS=on when you want it. ${flag('shippingLabels')}`,
      where: onServer('SHIPPING_LABELS'),
    },
    returnAddress(),
  ]);

  // ---- eBay -----------------------------------------------------------------------------------------
  const ebayStarted = !!(ebayClientId() || ebayClientSecret() || ebayRuName() || ebayTokenKey());
  const ebayItem = (
    key: string,
    name: string,
    title: string,
    set: unknown,
    costs: string,
    fix: string,
  ) => needed(key, name, title, set, costs, fix, ebayStarted || set ? {} : { state: 'off' });
  const cannotConnect = 'eBay cannot be connected without it.';
  const noticesCost = 'eBay does not let live keys work until its account deletion notices do.';
  const ebayToken = ebayVerificationToken();
  const everyMinutes = (
    key: string,
    name: string,
    title: string,
    value: number,
    costs: string,
    normal: number,
  ): Draft => ({
    key,
    title,
    state: !ebayStarted ? 'off' : value > 0 ? 'ok' : 'missing',
    says: !ebayStarted
      ? 'Starts by itself once eBay is set up.'
      : value > 0
        ? `Runs ${minutes(value)}.`
        : `Off. ${costs}`,
    fix: value > 0 ? '' : `Remove the setting (it is then every ${normal} minutes).`,
    where: onServer(name),
  });
  const ebay = group('ebay', 'eBay', [
    ebayItem(
      'ebay.client',
      'EBAY_CLIENT_ID',
      'App id',
      ebayClientId(),
      cannotConnect,
      'Copy the App ID from developer.ebay.com, Application Keys.',
    ),
    ebayItem(
      'ebay.secret',
      'EBAY_CLIENT_SECRET',
      'Cert id',
      ebayClientSecret(),
      cannotConnect,
      'Copy the Cert ID from developer.ebay.com, Application Keys.',
    ),
    ebayItem(
      'ebay.ruName',
      'EBAY_RU_NAME',
      'Sign-in return name (RuName)',
      ebayRuName(),
      cannotConnect,
      'Add a redirect address at developer.ebay.com, User Tokens, and copy its RuName.',
    ),
    ebayItem(
      'ebay.tokenKey',
      'EBAY_TOKEN_KEY',
      'Token key',
      ebayTokenKey(),
      cannotConnect,
      'Set a long random text. Changing it later means connecting eBay again.',
    ),
    ebayStarted && {
      ...mode('ebay.mode', 'eBay', 'production', ebayIsProduction(), onServer('EBAY_ENVIRONMENT')),
      ...(here === 'live' &&
        !ebayIsProduction() && {
          says: "Sandbox: the shop talks to eBay's test side, so nothing is listed for real buyers.",
        }),
    },
    {
      ...ebayItem(
        'ebay.verification',
        'EBAY_VERIFICATION_TOKEN',
        'Account deletion token',
        ebayToken,
        noticesCost,
        'Make up 32 to 80 letters, digits, _ or -, and type the same text in the eBay developer portal.',
      ),
      // eBay's sandbox asks for no notices
      ...(!ebayToken && !ebayIsProduction() && { state: 'off' }),
      ...(ebayToken &&
        !/^[A-Za-z0-9_-]{32,80}$/.test(ebayToken) && {
          state: 'missing',
          says: 'Set, but eBay will not take it: it has to be 32 to 80 letters, digits, _ or -.',
        }),
    },
    {
      ...ebayItem(
        'ebay.deletion',
        'EBAY_DELETION_ENDPOINT',
        'Account deletion address',
        ebayDeletionEndpoint(),
        noticesCost,
        "Set this server's address ending in /ebay/account-deletion, the same as in the eBay developer portal.",
      ),
      ...(!ebayDeletionEndpoint() && !ebayIsProduction() && { state: 'off' }),
    },
    everyMinutes(
      'ebay.sync',
      'EBAY_SYNC_INTERVAL_MINUTES',
      'Reading eBay orders',
      ebaySyncIntervalMinutes(),
      'An item sold on eBay stays for sale on the website and at the till.',
      2,
    ),
    everyMinutes(
      'ebay.reconcile',
      'EBAY_RECONCILE_INTERVAL_MINUTES',
      'Correcting eBay quantities',
      ebayReconcileIntervalMinutes(),
      'A wrong quantity on eBay is not put right by itself.',
      30,
    ),
  ]);

  // ---- Errors and security --------------------------------------------------------------------------
  const safety = group('safety', 'Errors and security', [
    needed(
      'safety.sentry',
      'SENTRY_DSN',
      'Error reports (Sentry)',
      sentryDsn(),
      'When something breaks on the server, only its log knows.',
      'Make a project in Sentry, set its DSN, and turn on its email alerts.',
      { liveOnly: true },
    ),
    {
      key: 'safety.docs',
      title: "The API's own manual",
      state: here === 'staging' && apiDocsEnabled() ? 'missing' : 'ok',
      says:
        here === 'live'
          ? 'Never shown on the live shop.'
          : here === 'local'
            ? 'Shown, as it should be on a computer.'
            : apiDocsEnabled()
              ? 'Shown on staging to anyone with the address.'
              : 'Not shown on staging.',
      fix: 'Remove the setting when you are done with it.',
      where: onServer('API_DOCS'),
    },
    {
      key: 'safety.gleamshelfOrigins',
      title: 'Preview addresses of gleamshelf.com',
      state: isEnvSet('GLEAMSHELF_SITE_ORIGINS') ? 'ok' : 'off',
      says: isEnvSet('GLEAMSHELF_SITE_ORIGINS')
        ? 'Set.'
        : 'None. gleamshelf.com itself always works; only a preview of it cannot send its sign-up form here.',
      fix: 'List the addresses of the previews if you use any.',
      where: onServer('GLEAMSHELF_SITE_ORIGINS'),
    },
    byHand(
      'safety.monitor',
      'A monitor that tells you when the shop is down',
      'This server cannot see whether one is watching.',
      "Point a free uptime monitor at the API's /health/shop and at the website's front page, with an alert to you.",
      'Your uptime monitor',
    ),
  ]);

  // ---- Optional features ----------------------------------------------------------------------------
  const pickupOn = localPickupSwitchOn();
  const signupOn = emailSignupEnabled();
  const optional = group('optional', 'Optional features', [
    feature(
      'optional.sales',
      'SALE_EVENTS',
      'Sales',
      saleEventsEnabled(),
      'A percent off chosen products between two times, from Admin > Sales.',
      flag('saleEvents'),
    ),
    feature(
      'optional.signup',
      'EMAIL_SIGNUP',
      'Email sign-up',
      signupOn,
      "The sign-up for the shop's email list, at the foot of the website.",
      flag('emailSignup'),
      // the sign-up itself works without the address, so only the live shop, which writes to real people, is asked for it
      here === 'live' &&
        needsAddress("On, but its emails lack the address Canada's anti-spam law asks for."),
    ),
    feature(
      'optional.pickup',
      'LOCAL_PICKUP',
      'Pick up in Calgary',
      pickupOn,
      `Free pickup at checkout.${pickupOn ? '' : ` Its instructions are ${localPickupInstructions() ? 'set' : 'not set'}, and it needs them.`}`,
      flag('localPickup'),
      !localPickupInstructions() && {
        says: 'On, but pickup is not offered, because there are no instructions for the buyer.',
        fix: 'Set where, when and what to bring, or turn pickup off.',
        where: onServer('LOCAL_PICKUP_INSTRUCTIONS'),
      },
    ),
    feature(
      'optional.restock',
      'RESTOCK_EMAILS',
      'Back in stock emails by themselves',
      restockEmailsOn(),
      'Emails everyone who pressed "Notify me" once the item can be bought again, people already waiting included. Off, staff send them from the product.',
      'It needs no website flag.',
    ),
    feature(
      'optional.arrivals',
      'FOLLOW_ARRIVALS',
      'New arrival emails',
      followArrivalsOn(),
      'Emails shoppers who follow a series, maker or character when something new is in stock.',
      flag('preorderFollow'),
      needsAddress('On, but nothing is sent, because the mailing address is not set.'),
    ),
    feature(
      'optional.broadcasts',
      'EMAIL_BROADCASTS',
      'Send news',
      broadcastsOn(),
      'Lets the owner write to the whole email list, from Admin > Send news.',
      flag('emailBroadcasts'),
      needsAddress('On, but nothing can be sent, because the mailing address is not set.'),
    ),
    feature(
      'optional.winBack',
      'WIN_BACK',
      'Emails to past buyers',
      winBackOn(),
      'Writes to shoppers who have not ordered for a while.',
      'It needs no website flag.',
      needsAddress('On, but nothing is sent, because the mailing address is not set.'),
    ),
    feature(
      'optional.notes',
      'WISHLIST_NOTES',
      'Wishlist notes',
      wishlistNotesEnabled(),
      'Shoppers can write a private note on a product they saved.',
      `The website's own flags "wishlistNotes" and "account" also have to be on (src/features.ts).`,
    ),
    feature(
      'optional.faces',
      'FACE_POINTS',
      'Faces in photos',
      facePointsEnabled(),
      'The photo computer finds the face in product photos, so large pictures are framed on it.',
      'It needs no website flag.',
    ),
    feature(
      'optional.holdPaypal',
      'HOLD_PAYPAL_UNITS',
      'Hold what PayPal sold',
      holdPaypalUnits(),
      "Keeps an item sold through PayPal off sale until its order ships, since Square never hears of it. While it is on, lower Square's count when the order ships, not before and not later.",
      'It needs no website flag.',
    ),
  ]);

  return [alerts, email, square, paypal, couriers, ebay, safety, optional];
}
