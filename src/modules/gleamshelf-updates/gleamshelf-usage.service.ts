import { Injectable } from '@nestjs/common';
import { notFound } from '../../common/errors.js';
import { Db } from '../../database/db.service.js';
import { SIGNUP_CONSENT, type SignupDto, type UsageReportDto } from './dto/usage.dto.js';

interface WeekRow {
  week: string | Date;
  shops: string | number;
  listings: string | number;
  photos: string | number;
  drafts_sent: string | number;
  models: string | number;
  medians: (number | null)[] | null;
  shop_names: string[] | null;
}

const day = (d: string | Date) =>
  typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10);

/** The middle value (the mean of the two middle ones for an even count), or null when there is none. */
export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * The "Monday number": weekly counts from shops' Gleamshelf apps (only when the shop owner switched sharing on), and sign-ups from
 * gleamshelf.com. Counts and the sign-up form's fields only; nothing here sends an email.
 */
@Injectable()
export class GleamshelfUsageService {
  constructor(private readonly db: Db) {}

  /** Keeps a shop's week; a later report for the same week replaces it. */
  async report(keyId: string, r: UsageReportDto) {
    await this.db.exec(
      `insert into public.gleamshelf_usage_reports
         (key_id, week, app_version, listings, photos, drafts_sent, models, median_seconds_per_listing)
       values ($1, $2::date, $3, $4, $5, $6, $7, $8)
       on conflict (key_id, week) do update set
         app_version = excluded.app_version, listings = excluded.listings, photos = excluded.photos,
         drafts_sent = excluded.drafts_sent, models = excluded.models,
         median_seconds_per_listing = excluded.median_seconds_per_listing, received_at = now()`,
      [
        keyId,
        r.week,
        r.appVersion,
        r.listings,
        r.photos,
        r.draftsSent,
        r.models,
        r.medianSecondsPerListing,
      ],
    );
    return { saved: true, week: r.week };
  }

  /** Per week, newest first: how many shops reported, which ones (the name each key was made for) and the totals. */
  async weeks(limit = 12) {
    const rows = await this.db.many<WeekRow>(
      `select r.week, count(*) as shops, sum(r.listings) as listings, sum(r.photos) as photos,
              sum(r.drafts_sent) as drafts_sent, sum(r.models) as models,
              array_agg(r.median_seconds_per_listing) as medians,
              array_agg(k.shop order by k.shop) as shop_names
       from public.gleamshelf_usage_reports r join public.gleamshelf_update_keys k on k.id = r.key_id
       group by r.week order by r.week desc limit $1`,
      [limit],
    );
    return rows.map((r) => ({
      week: day(r.week),
      shops: Number(r.shops),
      shopNames: r.shop_names ?? [],
      listings: Number(r.listings),
      photos: Number(r.photos),
      draftsSent: Number(r.drafts_sent),
      models: Number(r.models),
      // the middle of the shops' own medians (shops that made no listing that week are left out)
      medianSecondsPerListing: median(
        (r.medians ?? []).filter((m): m is number => m !== null).map(Number),
      ),
    }));
  }

  /**
   * One row per address: signing up again replaces the shop's details, the news choice and the time. The consent words are kept only
   * with news (the words of the box the person ticked); asking for the download alone keeps none. How they heard about Gleamshelf
   * is replaced only by a new answer: leaving it out the second time keeps the first. The reply is the same either way.
   */
  async signup(s: SignupDto) {
    const news = s.news === true;
    await this.db.exec(
      `insert into public.gleamshelf_signups (email, shop_name, sells, computer, news, consent_text, heard_from)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (email) do update set shop_name = excluded.shop_name, sells = excluded.sells,
         computer = excluded.computer, news = excluded.news, consent_text = excluded.consent_text, consented_at = now(),
         heard_from = coalesce(excluded.heard_from, gleamshelf_signups.heard_from)`,
      [
        s.email,
        s.shopName,
        s.sells,
        s.computer,
        news,
        news ? SIGNUP_CONSENT[s.lang ?? 'en'] : null,
        s.heardFrom,
      ],
    );
    return { saved: true };
  }

  async signups() {
    const rows = await this.db.many<{
      id: string;
      email: string;
      shop_name: string;
      sells: string;
      computer: string;
      news: boolean;
      consent_text: string | null;
      consented_at: string;
      created_at: string;
      heard_from: string | null;
    }>(
      `select id, email, shop_name, sells, computer, news, consent_text, consented_at, created_at, heard_from
       from public.gleamshelf_signups order by consented_at desc limit 1000`,
    );
    return rows.map((r) => ({
      id: r.id,
      email: r.email,
      shopName: r.shop_name,
      sells: r.sells,
      computer: r.computer,
      news: r.news,
      consentText: r.consent_text,
      consentedAt: r.consented_at,
      createdAt: r.created_at,
      heardFrom: r.heard_from,
    }));
  }

  /** The consent words go with the news they were for; the time stays, as it is also when the person asked for the download. */
  async stopSignupNews(id: string) {
    const row = await this.db.one<{ id: string }>(
      'update public.gleamshelf_signups set news = false, consent_text = null where id = $1 returning id',
      [id],
    );
    if (!row) throw notFound('Sign-up');
    return { stopped: true };
  }

  async deleteSignup(id: string) {
    const row = await this.db.one<{ id: string }>(
      'delete from public.gleamshelf_signups where id = $1 returning id',
      [id],
    );
    if (!row) throw notFound('Sign-up');
    return { deleted: true };
  }
}
