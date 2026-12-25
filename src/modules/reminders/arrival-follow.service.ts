import { Injectable, Logger } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import { followArrivalsOn, shopMailingAddress } from '../../config/email.config.js';
import { Db } from '../../database/db.service.js';
import type { StorefrontProductRow } from '../../database/rows.js';
import { EmailService } from '../../integrations/email/email.service.js';
import { BUYABLE_SQL } from '../catalog/catalog.service.js';
import { ANNOUNCE_WITHIN_DAYS } from './follow.service.js';
import { RestockNewsService } from './restock-news.service.js';

/** What can be followed for new arrivals. */
export const ARRIVAL_KINDS = ['series', 'maker', 'character'] as const;
export type ArrivalKind = (typeof ARRIVAL_KINDS)[number];

/** At most one new-arrivals email per address in this many days. */
const ONCE_EVERY_DAYS = 1;
/** How many products one email lists; the rest are a number and a link, so a bulk import cannot make an endless email. */
const PRODUCTS = 24;

const COLUMN: Record<ArrivalKind, 'series' | 'manufacturer' | 'character'> = {
  series: 'series',
  maker: 'manufacturer',
  character: 'character',
};

/**
 * Follows (f) of a follower (w) with the news each has waiting (p): seen in stock after they asked and after their last email, and
 * still for sale. A stop link used since they asked, from any marketing email, counts for this one too (marketing_stops).
 */
const WAITING = `public.arrival_followers w
  join public.arrival_follows f on f.email = w.email
  join public.arrivals_seen a on a.is_news and a.seen_at > f.created_at
                             and (w.last_sent_at is null or a.seen_at > w.last_sent_at)
  join public.storefront_products p on p.id = a.square_item_id
   and lower(btrim(case f.kind when 'series' then p.series
                               when 'maker' then p.manufacturer
                               when 'character' then p.character end)) = lower(f.name)
 where ${BUYABLE_SQL}
   and not exists (select 1 from public.marketing_stops s where s.email = f.email and s.stopped_at >= f.created_at)`;

/**
 * How a follow (f) is named to its follower. "Hatsune Miku" can be a series and a character: someone who follows both is told which one
 * a stop link is for.
 */
const LABEL = `f.name || case when exists (
    select 1 from public.arrival_follows o where o.email = f.email and o.kind <> f.kind and lower(o.name) = lower(f.name)
  ) then ' (' || f.kind || ')' else '' end`;

interface Follower {
  email: string;
  token: string;
  last_sent_at: string | null;
}

/**
 * "Tell me when more Re:Zero arrives" (a series), or something new from Good Smile Company (a maker) or with Hatsune Miku (a
 * character): products newly listed and in stock, in at most one email a day per address. Open to guests by email, like the pre-order
 * follows (FollowService), and kept apart from them: those shoppers agreed to pre-order news only. Off unless FOLLOW_ARRIVALS is on and
 * the shop's mailing address is set.
 */
@Injectable()
export class ArrivalFollowService {
  private readonly logger = new Logger(ArrivalFollowService.name);

  constructor(
    private readonly db: Db,
    private readonly email: EmailService,
    private readonly restocks: RestockNewsService,
  ) {}

  /** Why new arrivals can't be followed right now (and nothing is sent), or null when they can. */
  off(): string | null {
    if (!followArrivalsOn()) return 'FOLLOW_ARRIVALS is not on';
    if (!shopMailingAddress()) return 'SHOP_MAILING_ADDRESS is not set';
    if (!this.email.configured) return 'no email set up';
    return null;
  }

  /**
   * Following again changes nothing, except after a stop: then it is a new yes, for what arrives from now on. Only a series,
   * maker or character some product in the shop has can be followed.
   */
  async follow(email: string, kind: ArrivalKind, name: string) {
    if (this.off())
      throw new AppError('Following new arrivals is not open yet.', 503, 'FOLLOW_ARRIVALS_OFF');
    const column = COLUMN[kind];
    const known = await this.db.one<{ name: string }>(
      `select btrim(${column}) as name from public.storefront_products where lower(btrim(${column})) = lower($1) limit 1`,
      [name],
    );
    if (!known) throw new AppError(`No ${kind} by that name in the shop.`);
    await this.db.exec(
      `with follower as (insert into public.arrival_followers (email) values ($1) on conflict do nothing)
       insert into public.arrival_follows as f (email, kind, name) values ($1, $2, $3)
       on conflict (email, kind, lower(name)) do update set created_at = now()
        where exists (select 1 from public.marketing_stops s where s.email = f.email and s.stopped_at >= f.created_at)`,
      [email, kind, known.name],
    );
    return { kind, name: known.name };
  }

  /** Stops one follow, or all of an address's (the links in each email). Returns the names stopped: none for an unknown or used link. */
  async stop(token: string) {
    const rows = await this.db.many<{ name: string }>(
      `delete from public.arrival_follows f using public.arrival_followers w
        where w.email = f.email and (f.token = $1 or w.token = $1) returning ${LABEL} as name`,
      [token],
    );
    return rows.map((r) => r.name);
  }

  /**
   * Records products seen for the first time. The very first round records everything on the shop as already there, so switching this
   * on announces nothing; after that a product is recorded once it can be bought, and is news if it was listed recently.
   */
  private recordSeen(now: Date) {
    return this.db.exec(
      `insert into public.arrivals_seen (square_item_id, seen_at, is_news)
       select p.id, $1::timestamptz,
              s.started and p.created_at >= $1::timestamptz - make_interval(days => $2)
         from public.storefront_products p, (select exists (select 1 from public.arrivals_seen) as started) s
        where not s.started or (${BUYABLE_SQL})
       on conflict do nothing`,
      [now.toISOString(), ANNOUNCE_WITHIN_DAYS],
    );
  }

  /** Forgets addresses that follow nothing any more, once the day their last email counts for is over. */
  private forgetFormer(now: Date) {
    return this.db.exec(
      `delete from public.arrival_followers w
        where not exists (select 1 from public.arrival_follows f where f.email = w.email)
          and (w.last_sent_at is null or w.last_sent_at <= $1::timestamptz - make_interval(days => $2))`,
      [now.toISOString(), ONCE_EVERY_DAYS],
    );
  }

  /** The addresses with news waiting whose last email is a day old, longest waiting first. */
  private due(now: Date) {
    return this.db.many<Follower>(
      `select distinct w.email, w.token, w.last_sent_at from ${WAITING}
          and (w.last_sent_at is null or w.last_sent_at <= $1::timestamptz - make_interval(days => $2))
        order by w.last_sent_at nulls first, w.email`,
      [now.toISOString(), ONCE_EVERY_DAYS],
    );
  }

  /**
   * What is waiting for one address, newest first, and the follows it comes from. Without the items it pressed "Notify me" on and
   * hears about in a restock email.
   */
  private async news(email: string, now: Date) {
    const waiting = await this.db.many<
      StorefrontProductRow & { follow_name: string; follow_token: string }
    >(
      `select p.*, ${LABEL} as follow_name, f.token as follow_token from ${WAITING}
          and w.email = $1
        order by a.seen_at desc, p.created_at desc, p.id, f.id`,
      [email],
    );
    const told = await this.restocks.toldAbout(email, now);
    const rows = waiting.filter((r) => !told.has(r.id));
    return {
      products: [...new Map(rows.map((r) => [r.id, r])).values()],
      follows: [...new Map(rows.map((r) => [r.follow_token, r.follow_name]))].map(
        ([token, name]) => ({ token, name }),
      ),
    };
  }

  /**
   * Takes today's one email for this address, before it is sent, so a crash, a slow round or two servers during a deploy never send
   * two. False when another round took it first.
   */
  private async claim(email: string, now: Date) {
    const row = await this.db.one(
      `update public.arrival_followers set last_sent_at = $2::timestamptz
        where email = $1 and (last_sent_at is null or last_sent_at <= $2::timestamptz - make_interval(days => $3))
        returning email`,
      [email, now.toISOString(), ONCE_EVERY_DAYS],
    );
    return row !== null;
  }

  /**
   * Emails followers what arrived since they last heard. Returns how many emails went out. Never queues: a queued email would go out
   * later showing things that have sold. When Resend's limit for news is near, or Resend says wait, the round stops and everyone left
   * is picked up in a later round.
   */
  async sendDue(now = new Date()) {
    if (this.off()) return 0;
    await this.recordSeen(now);
    await this.forgetFormer(now);
    let sent = 0;
    for (const follower of await this.due(now)) {
      if (await this.email.willQueue('news')) break;
      // read again now: since the round began the shopper may have stopped, or the products sold
      const { products, follows } = await this.news(follower.email, now);
      if (!products.length || !(await this.claim(follower.email, now))) continue;
      const subject =
        products.length === 1
          ? `New in stock: ${products[0].name}`
          : `${products.length} new arrivals at Spin Hobby`;
      const result = await this.email
        .deliver(
          follower.email,
          subject.slice(0, 150),
          this.email.arrivalNewsHtml(
            products.slice(0, PRODUCTS),
            Math.max(0, products.length - PRODUCTS),
            follows,
            follower.token,
          ),
          'news',
          { queue: false },
        )
        .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
      if (result === 'sent') {
        sent++;
        continue;
      }
      if (result === 'no-room') {
        // not sent and not kept: give the day back, so these products are still waiting once there is room
        await this.db.exec(
          'update public.arrival_followers set last_sent_at = $2 where email = $1',
          [follower.email, follower.last_sent_at],
        );
        break;
      }
      // failed outright: it may still have left, so it is not tried again
      this.logger.warn(
        `A new-arrivals email was not sent (${result === 'failed' ? 'the mail provider refused it' : result}); it will not be tried again.`,
      );
    }
    if (sent) this.logger.log(`Sent ${sent} new-arrivals email${sent === 1 ? '' : 's'}.`);
    return sent;
  }
}
