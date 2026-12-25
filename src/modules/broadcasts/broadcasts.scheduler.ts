import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { errorText } from '../../common/errors.js';
import { isTest } from '../../config/app.config.js';
import { BroadcastsService } from './broadcasts.service.js';

const CHECK_MINUTES = 1;

/** Sends the broadcasts the owner has started, a round every minute. Off in tests. */
@Injectable()
export class BroadcastsScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BroadcastsScheduler.name);
  private timer?: NodeJS.Timeout;

  constructor(private readonly broadcasts: BroadcastsService) {}

  onModuleInit() {
    if (isTest()) return;
    this.timer = setInterval(() => void this.run(), CHECK_MINUTES * 60_000);
    this.timer.unref();
    const off = this.broadcasts.off();
    this.logger.log(
      off ? `Sending news to the list is off: ${off}.` : 'Sending news to the list is on.',
    );
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private async run() {
    await this.broadcasts
      .sendDue()
      .catch((e: unknown) => this.logger.warn(`Sending news failed: ${errorText(e)}`));
  }
}
