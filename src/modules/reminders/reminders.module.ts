import { Module } from '@nestjs/common';
import { EmailModule } from '../../integrations/email/email.module.js';
import { CartReminderService } from './cart-reminder.service.js';
import { FollowService } from './follow.service.js';
import { RemindersController } from './reminders.controller.js';
import { RemindersScheduler } from './reminders.scheduler.js';
import { ReviewRequestService } from './review-request.service.js';

/**
 * Emails shoppers ask for (one reminder of a cart they didn't finish, new pre-orders from series and makers they follow) and the one
 * the shop sends after an order: a request for a review.
 */
@Module({
  imports: [EmailModule],
  controllers: [RemindersController],
  providers: [CartReminderService, FollowService, ReviewRequestService, RemindersScheduler],
  exports: [RemindersScheduler],
})
export class RemindersModule {}
