import { Module } from '@nestjs/common';
import { EmailModule } from '../../integrations/email/email.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { RemindersModule } from '../reminders/reminders.module.js';
import { AccountAddressesService } from './account-addresses.service.js';
import { AccountController } from './account.controller.js';
import { ProfileService } from './profile.service.js';
import { ItemRequestService } from './item-request.service.js';
import { RestockAlertService } from './restock-alert.service.js';
import { WishlistService } from './wishlist.service.js';

/** A signed-in customer: profile, saved addresses, wishlist and restock alerts. */
@Module({
  imports: [AuthModule, EmailModule, RemindersModule],
  controllers: [AccountController],
  providers: [
    WishlistService,
    RestockAlertService,
    ItemRequestService,
    ProfileService,
    AccountAddressesService,
  ],
})
export class AccountModule {}
