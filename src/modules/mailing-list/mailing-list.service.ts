import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { AppError } from '../../common/errors.js';
import { RateLimiter } from '../../common/guards/rate-limit.guard.js';
import { isProduction } from '../../config/app.config.js';
import { emailSignupEnabled, mailingListDailyConfirms } from '../../config/email.config.js';
import { Db } from '../../database/db.service.js';
import { EmailService } from '../../integrations/email/email.service.js';
import { consentText, consentVersion, type Source } from './consent.js';
import { confirmEmail, confirmUrl, stopUrl, welcomeEmail } from './mailing-list.emails.js';

/** How long a confirmation link works. */
export const CONFIRM_DAYS = 3;
/** Confirmation emails one address can be sent: at most this many a day, whoever asks (so the form cannot be used to flood an inbox). */
export const CONFIRMS_PER_ADDRESS_PER_DAY = 3;

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * Who is on the list, for a query over `public.mailing_list m`: confirmed, and not in marketing_stops since. That table keeps when an
 * address last said stop, so a yes confirmed after it is a new one. The one rule for who gets news, the owner's counts and the export.
 */
export const ON_THE_LIST = `m.status = 'confirmed' and not exists (
  select 1 from public.marketing_stops s where s.email = m.email and s.stopped_at >= m.confirmed_at)`;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const COLUMNS = `email, first_name, status, source, consent_version, consent_text, requested_at, confirmed_at, stop_token`;

type Status = 'pending' | 'confirmed' | 'unsubscribed';

interface ListRow {
  id: number;
  email: string;
  first_name: string | null;
  status: Status;
  stop_token: string;
}

/** A CSV cell: quoted, and a leading = + - @ made harmless so a spreadsheet never runs it as a formula. */
const cell = (value: string | number | Date | null | undefined) => {
  const text = value == null ? '' : value instanceof Date ? value.toISOString() : String(value);
  return `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
};

/**
 * The shop's email list, double opt-in (Canada's anti-spam law): asking to join records the consent and emails a link; only the link
 * puts someone on the list. The answer to asking is the same whatever the address's state, so the form never tells a stranger who is
 * on the list. Every email to the list carries a one-click unsubscribe link. The owner's news emails are in src/modules/broadcasts.
 */
@Injectable()
export class MailingListService {
  private readonly logger = new Logger(MailingListService.name);
  private readonly perAddress = new RateLimiter();
  /** Every confirmation email sent, whoever asked: at most mailingListDailyConfirms() a day (see there). */
  private readonly allConfirms = new RateLimiter();

  constructor(
    private readonly db: Db,
    private readonly email: EmailService,
  ) {}

  /** What the website shows next to the button, and whether joining is open here. */
  terms() {
    const text = consentText();
    return { enabled: emailSignupEnabled(), consent: { version: consentVersion(text), text } };
  }

  /**
   * Asks to join. A new address, or one that left the list (ON_THE_LIST), becomes `pending` with this consent and gets a confirmation
   * email; a pending one gets a fresh link (the older link stops working); one on the list gets nothing. At most
   * CONFIRMS_PER_ADDRESS_PER_DAY emails per address and mailingListDailyConfirms() in all. `trap` is the form's hidden field, which
   * only a bot fills in: then nothing happens, with the same answer.
   */
  async join(input: {
    email: string;
    firstName: string | null;
    source: Source;
    consentVersion: string;
    trap?: boolean;
  }) {
    if (!emailSignupEnabled())
      throw new AppError('Email sign-up is not open yet.', 503, 'EMAIL_SIGNUP_OFF');
    const text = consentText();
    if (input.consentVersion !== consentVersion(text))
      throw new AppError(
        'The sign-up wording has changed. Reload the page and try again.',
        409,
        'CONSENT_CHANGED',
      );

    const member = await this.db.one(
      `select 1 from public.mailing_list m where m.email = $1 and ${ON_THE_LIST}`,
      [input.email],
    );
    if (member) return;
    if (input.trap) {
      this.logger.log("Email list: the form's hidden field was filled in (a bot); nothing sent.");
      return;
    }
    if (!this.perAddress.hit(input.email, CONFIRMS_PER_ADDRESS_PER_DAY, 86_400_000).allowed) {
      this.logger.log(
        'Email list: a confirmation was asked for too often for one address; not sent.',
      );
      return;
    }
    if (!this.allConfirms.hit('all', mailingListDailyConfirms(), 86_400_000).allowed) {
      this.logger.warn(
        `Email list: ${mailingListDailyConfirms()} confirmation emails went out in the last 24 hours (MAILING_LIST_DAILY_CONFIRMS); not sent.`,
      );
      return;
    }

    const token = randomBytes(32).toString('base64url');
    const expires = new Date(Date.now() + CONFIRM_DAYS * 86_400_000).toISOString();
    // one row per address: a second ask updates it (and the unique index stops a race from adding another)
    const row = await this.db.one<ListRow>(
      `insert into public.mailing_list as m (email, first_name, status, source, consent_version, consent_text, confirm_hash, confirm_expires_at)
       values ($1, $2, 'pending', $3, $4, $5, $6, $7)
       on conflict (email) do update set
         first_name = coalesce(excluded.first_name, m.first_name),
         status = 'pending', source = excluded.source, consent_version = excluded.consent_version,
         consent_text = excluded.consent_text, requested_at = now(), confirm_hash = excluded.confirm_hash,
         confirm_expires_at = excluded.confirm_expires_at, confirmed_at = null
       where not (${ON_THE_LIST})
       returning id, email, first_name, status, stop_token`,
      [
        input.email,
        input.firstName,
        input.source,
        consentVersion(text),
        text,
        hash(token),
        expires,
      ],
    );
    if (!row) return; // confirmed in the meantime
    const mail = confirmEmail(token, row.stop_token, CONFIRM_DAYS);
    // as news: near Resend's limit it waits behind sign-in codes and order emails instead of taking their room
    const ok = await this.email.send(row.email, mail.subject, mail.html, 'news').catch(() => false);
    if (!ok && isProduction())
      throw new AppError(
        "We couldn't send the confirmation email. Please try again later.",
        503,
        'EMAIL_FAILED',
      );
    // on this computer without a local inbox (Mailpit): the links in the log instead, like sign-up codes
    if (!ok)
      this.logger.log(
        `Email list: confirm ${row.email} at ${confirmUrl(token)} (unsubscribe: ${stopUrl(row.stop_token)}); the local inbox didn't take it`,
      );
  }

  /** The confirmation link: once, before it expires. Then a short welcome email with the unsubscribe link. */
  async confirm(token: string) {
    if (!TOKEN.test(token)) throw this.badLink();
    const row = await this.db.one<ListRow>(
      `update public.mailing_list set status = 'confirmed', confirmed_at = now(), confirm_hash = null, confirm_expires_at = null
        where confirm_hash = $1 and status = 'pending' and confirm_expires_at > now()
        returning id, email, first_name, status, stop_token`,
      [hash(token)],
    );
    if (!row) throw this.badLink();
    const mail = welcomeEmail(row.first_name, row.stop_token);
    // the confirmation already stands: a welcome email that fails is only logged
    const ok = await this.email
      .send(row.email, mail.subject, mail.html, 'welcome')
      .catch(() => false);
    if (!ok) this.logger.warn('Email list: the welcome email after confirming was not sent.');
    return { status: 'confirmed' as const };
  }

  /**
   * Unsubscribes the address behind a stop link (pending or confirmed), and stops the win-back email for it too (`marketing_stops`).
   * True when the token is known, whatever state it was in, so a second click is not an error.
   */
  async stop(token: string) {
    if (!UUID.test(token)) return false;
    const row = await this.db.one<{ email: string }>(
      `update public.mailing_list set
         status = 'unsubscribed',
         unsubscribed_at = case when status = 'unsubscribed' then unsubscribed_at else now() end,
         confirm_hash = null, confirm_expires_at = null
        where stop_token = $1 returning email`,
      [token],
    );
    if (!row) return false;
    await this.db.exec(
      'insert into public.marketing_stops (email) values ($1) on conflict (email) do update set stopped_at = now()',
      [row.email],
    );
    return true;
  }

  /**
   * For the owner: how many are confirmed, waiting to confirm and unsubscribed, in all and by where they signed up. Someone confirmed
   * who used another marketing email's stop link since counts as unsubscribed, so `confirmed` is who news goes to and who is exported.
   */
  async counts() {
    const rows = await this.db.many<{ source: string; status: Status; n: number }>(
      `select source, status, count(*)::int as n
         from (
           select m.source,
                  case when m.status = 'confirmed' and not (${ON_THE_LIST}) then 'unsubscribed' else m.status end as status
             from public.mailing_list m) listed
        group by source, status order by source`,
    );
    const empty = () => ({ confirmed: 0, pending: 0, unsubscribed: 0 });
    const total = empty();
    const bySource = new Map<string, ReturnType<typeof empty>>();
    for (const r of rows) {
      total[r.status] += r.n;
      const s = bySource.get(r.source) ?? empty();
      s[r.status] += r.n;
      bySource.set(r.source, s);
    }
    return { ...total, bySource: [...bySource].map(([source, c]) => ({ source, ...c })) };
  }

  /**
   * For the owner: the people news may go to (ON_THE_LIST), as CSV, each with the record of their consent and their own
   * unsubscribe link (for a mailing tool that sends on the shop's behalf).
   */
  async exportCsv() {
    const rows = await this.db.many<Record<string, string | number | Date | null>>(
      `select ${COLUMNS} from public.mailing_list m where ${ON_THE_LIST} order by confirmed_at, id`,
    );
    const header = [
      'email',
      'first_name',
      'source',
      'asked_at',
      'confirmed_at',
      'consent_version',
      'consent_text',
      'unsubscribe_url',
    ];
    const lines = rows.map((r) =>
      [
        r.email,
        r.first_name,
        r.source,
        r.requested_at,
        r.confirmed_at,
        r.consent_version,
        r.consent_text,
        stopUrl(String(r.stop_token)),
      ]
        .map(cell)
        .join(','),
    );
    return [header.join(','), ...lines].join('\r\n') + '\r\n';
  }

  /** How many people news would go to now, and how many confirmed ones it leaves out because they pressed a stop link since. */
  async reach() {
    const row = await this.db.one<{ recipients: number; stopped: number }>(
      `select count(*) filter (where ${ON_THE_LIST})::int as recipients,
              count(*) filter (where not (${ON_THE_LIST}))::int as stopped
         from public.mailing_list m where m.status = 'confirmed'`,
    );
    return row!;
  }

  /** The unsubscribe token of someone news may go to now, or null when it may not (any more). */
  async stopTokenOf(email: string) {
    const row = await this.db.one<{ stop_token: string }>(
      `select m.stop_token from public.mailing_list m where m.email = $1 and ${ON_THE_LIST}`,
      [email],
    );
    return row?.stop_token ?? null;
  }

  private badLink() {
    return new AppError(
      'This link has expired or was already used. If you confirmed already, you are on the list.',
      410,
      'LINK_EXPIRED',
    );
  }
}
