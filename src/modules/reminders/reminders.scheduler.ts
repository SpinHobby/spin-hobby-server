import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { isTest } from '../../config/app.config.js';
import { EmailService } from '../../integrations/email/email.service.js';
import { ArrivalFollowService } from './arrival-follow.service.js';
import { CartReminderService } from './cart-reminder.service.js';
import { FollowService } from './follow.service.js';
import { RestockNewsService } from './restock-news.service.js';
import { ReviewRequestService } from './review-request.service.js';
import { WinBackService } from './win-back.service.js';

/** How often to look for restock emails, cart reminders and pre-order news that are due. */
const CHECK_MINUTES = 15;

/** Sends the opt-in emails when they're due (none without RESEND_API_KEY and FROM_EMAIL) and forgets old saved carts. Off in tests. */
@Injectable()
export class RemindersScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RemindersScheduler.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly email: EmailService,
    private readonly restocks: RestockNewsService,
    private readonly carts: CartReminderService,
    private readonly follows: FollowService,
    private readonly reviews: ReviewRequestService,
    private readonly winBack: WinBackService,
    private readonly arrivals: ArrivalFollowService,
  ) {}

  onModuleInit() {
    if (isTest()) return;
    this.timer = setInterval(() => void this.run(), CHECK_MINUTES * 60_000);
    this.timer.unref();
    this.logger.log(
      `Cart reminders and pre-order news: checking every ${CHECK_MINUTES} min${this.email.configured ? '' : ' (no email set up: nothing is sent)'}.`,
    );
    const restocksOff = this.restocks.off();
    this.logger.log(
      restocksOff
        ? `Automatic restock emails are off: ${restocksOff}.`
        : 'Automatic restock emails are on.',
    );
    const off = this.reviews.off();
    this.logger.log(off ? `Review requests are off: ${off}.` : 'Review requests are on.');
    const winBackOff = this.winBack.off();
    this.logger.log(
      winBackOff ? `Win-back emails are off: ${winBackOff}.` : 'Win-back emails are on.',
    );
    const arrivalsOff = this.arrivals.off();
    this.logger.log(
      arrivalsOff ? `New-arrivals news is off: ${arrivalsOff}.` : 'New-arrivals news is on.',
    );
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async run(now = new Date()) {
    // first: a restocked item can sell out again before the next round
    const restocks = await this.restocks.sendDue(now).catch((e) => this.fail('restock emails', e));
    const carts = await this.carts.sendDue(now).catch((e) => this.fail('cart reminders', e));
    const news = await this.follows.announceDue(now).catch((e) => this.fail('pre-order news', e));
    // after announceDue, so this week's new pre-orders are already recorded
    const digests = await this.follows
      .digestDue(now)
      .catch((e) => this.fail('weekly pre-order digests', e));
    const reviews = await this.reviews.sendDue(now).catch((e) => this.fail('review requests', e));
    const winBack = await this.winBack.sendDue(now).catch((e) => this.fail('win-back emails', e));
    const arrivals = await this.arrivals
      .sendDue(now)
      .catch((e) => this.fail('new-arrivals news', e));
    return { restocks, carts, news, digests, reviews, winBack, arrivals };
  }

  private fail(what: string, e: unknown) {
    this.logger.warn(`Sending ${what} failed: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
}
