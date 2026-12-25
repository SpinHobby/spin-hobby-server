import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AppError, errorText } from '../../../common/errors.js';
import { refundCheckIntervalMinutes } from '../../../config/payments.config.js';
import { paypalClientId, paypalClientSecret } from '../../../config/paypal.config.js';
import { squareAccessToken } from '../../../config/square.config.js';
import { Db } from '../../../database/db.service.js';
import { OrderRefundsService } from './order-refunds.service.js';

/** The providers that can be asked: those with keys here. */
const askable = () => [
  ...(squareAccessToken() ? ['square'] : []),
  ...(paypalClientId() && paypalClientSecret() ? ['paypal'] : []),
];

/**
 * Refunds these providers ($1) accepted but had not finished ('refund_pending' events, OrderRefundsService), those never asked
 * about first, then the longest since they were last asked, so slow ones never crowd out newer ones. Taking them notes the time.
 */
const TAKE_DUE = `with due as (
    select e.id as event_id, r.id
      from public.order_refunds r
      join public.orders o on o.id = r.order_id and o.provider::text = any($1::text[])
      join public.order_events e on e.order_id = r.order_id and e.event_type = 'refund_pending'
       and (e.data ->> 'refund')::int = r.seq
     where r.status = 'pending'
     order by (e.data ->> 'asked_at')::timestamptz nulls first, r.id
     limit 50)
  update public.order_events e set data = e.data || jsonb_build_object('asked_at', now())
    from due where e.id = due.event_id
  returning due.id`;

export interface RefundCheckSummary {
  checked: number;
  completed: number;
  failed: number;
}

/**
 * Follows accepted refunds to their end: every REFUND_CHECK_INTERVAL_MINUTES the provider is asked again about each one still on
 * its way (nothing is asked of a provider with no keys). It only looks refunds up, it never asks for one. Safe to run
 * twice at once: a refund is settled only once.
 */
@Injectable()
export class RefundCheckService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RefundCheckService.name);
  private timer?: NodeJS.Timeout;
  private running: Promise<RefundCheckSummary> | null = null;

  constructor(
    private readonly db: Db,
    private readonly refunds: OrderRefundsService,
  ) {}

  onModuleInit() {
    const minutes = refundCheckIntervalMinutes();
    if (!minutes) return;
    this.timer = setInterval(() => {
      this.run()
        .then((s) => {
          if (s.completed || s.failed)
            this.logger.log(`Refund check: ${s.completed} completed, ${s.failed} failed.`);
        })
        .catch((e) => this.logger.error(`Refund check failed: ${errorText(e)}`));
    }, minutes * 60_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** One pass. A pass already running in this process is joined rather than started twice. */
  run(): Promise<RefundCheckSummary> {
    this.running ??= this.pass().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(): Promise<RefundCheckSummary> {
    const due = await this.db.many<{ id: number }>(TAKE_DUE, [askable()]);
    const summary: RefundCheckSummary = { checked: due.length, completed: 0, failed: 0 };
    for (const { id } of due) {
      try {
        const progress = await this.refunds.followUp(Number(id));
        if (progress === 'completed' || progress === 'failed') summary[progress]++;
      } catch (e) {
        // a provider that can't be asked is already in the log (OrderRefundsService.ask); the refund is asked about again next time
        if (!(e instanceof AppError && e.code === 'REFUND_UNCONFIRMED'))
          this.logger.warn(`Refund check for refund ${id} failed: ${errorText(e)}`);
      }
    }
    return summary;
  }
}
