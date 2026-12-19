import { Module } from '@nestjs/common';
import { EmailModule } from '../../integrations/email/email.module.js';
import { CartReminderService } from './cart-reminder.service.js';
import { FollowService } from './follow.service.js';
import { RemindersController } from './reminders.controller.js';
import { RemindersScheduler } from './reminders.scheduler.js';
import { ReviewRequestService } from './review-request.service.js';
import { WinBackService } from './win-back.service.js';

/**
 * Emails shoppers ask for (one reminder of a cart they didn't finish, new pre-orders from series and makers they follow) and the ones
 * the shop sends on its own: a request for a review after an order, and 'new since your last order' (win-back, off by default).
 */
@Module({
  imports: [EmailModule],
  controllers: [RemindersController],
  providers: [
    CartReminderService,
    FollowService,
    ReviewRequestService,
    WinBackService,
    RemindersScheduler,
  ],
  exports: [RemindersScheduler],
})
export class RemindersModule {}
