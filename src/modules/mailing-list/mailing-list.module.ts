import { Module } from '@nestjs/common';
import { EmailModule } from '../../integrations/email/email.module.js';
import { MailingListAdminController, MailingListController } from './mailing-list.controller.js';
import { MailingListService } from './mailing-list.service.js';

/** The shop's email list: double opt-in sign-up, unsubscribe, and the owner's count and export. */
@Module({
  imports: [EmailModule],
  controllers: [MailingListController, MailingListAdminController],
  providers: [MailingListService],
  exports: [MailingListService],
})
export class MailingListModule {}
