import { Module } from '@nestjs/common';
import { EmailModule } from '../../integrations/email/email.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { ArrivalFollowService } from './arrival-follow.service.js';
import { ArrivalFollowsController } from './arrival-follows.controller.js';
import { CartReminderService } from './cart-reminder.service.js';
import { FollowService } from './follow.service.js';
import { RemindersController } from './reminders.controller.js';
import { RemindersScheduler } from './reminders.scheduler.js';
import { RestockNewsService } from './restock-news.service.js';
import { ReviewRequestService } from './review-request.service.js';
import { WinBackService } from './win-back.service.js';

/**
 * Emails shoppers ask for (one reminder of a cart they didn't finish, an item back in stock, new pre-orders from series and makers they
 * follow, new arrivals of series, makers and characters they follow, off by default) and the ones the shop sends on its own: a request
 * for a review after an order, and 'new since your last order' (win-back, off by default).
 */
@Module({
  imports: [EmailModule, OrdersModule],
  controllers: [RemindersController, ArrivalFollowsController],
  providers: [
    CartReminderService,
    FollowService,
    ArrivalFollowService,
    RestockNewsService,
    ReviewRequestService,
    WinBackService,
    RemindersScheduler,
  ],
  exports: [RemindersScheduler, RestockNewsService],
})
export class RemindersModule {}
