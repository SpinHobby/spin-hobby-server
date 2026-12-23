import { Module } from '@nestjs/common';
import { EmailModule } from '../../integrations/email/email.module.js';
import { AdminLog } from '../admin/admin-log.service.js';
import { MailingListModule } from '../mailing-list/mailing-list.module.js';
import { BroadcastsController } from './broadcasts.controller.js';
import { BroadcastsScheduler } from './broadcasts.scheduler.js';
import { BroadcastsService } from './broadcasts.service.js';

/** Admin > Send news: the owner's emails to the confirmed email list (off by default). */
@Module({
  imports: [EmailModule, MailingListModule],
  controllers: [BroadcastsController],
  providers: [BroadcastsService, BroadcastsScheduler, AdminLog],
})
export class BroadcastsModule {}
