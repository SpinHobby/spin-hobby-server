import { AnalyticsModule } from './modules/analytics/analytics.module.js';
import { ContactModule } from './modules/contact/contact.module.js';
import { EbayModule } from './modules/ebay/ebay.module.js';
import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JsonErrorFilter } from './common/filters/json-error.filter.js';
import { RateLimitGuard } from './common/guards/rate-limit.guard.js';
import { DbModule } from './database/db.module.js';
import { EmailModule } from './integrations/email/email.module.js';
import { PayPalModule } from './integrations/paypal/paypal.module.js';
import { SquareModule } from './integrations/square/square.module.js';
import { StorageModule } from './integrations/storage/storage.module.js';
import { AccountModule } from './modules/account/account.module.js';
import { AdminModule } from './modules/admin/admin.module.js';
import { AssistantModule } from './modules/assistant/assistant.module.js';
import { AccessGuard } from './modules/auth/access.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { BroadcastsModule } from './modules/broadcasts/broadcasts.module.js';
import { CashierModule } from './modules/cashier/cashier.module.js';
import { CatalogModule } from './modules/catalog/catalog.module.js';
import { CheckoutModule } from './modules/checkout/checkout.module.js';
import { GleamshelfUpdatesModule } from './modules/gleamshelf-updates/gleamshelf-updates.module.js';
import { GlossaryModule } from './modules/glossary/glossary.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { MailingListModule } from './modules/mailing-list/mailing-list.module.js';
import { NotesModule } from './modules/notes/notes.module.js';
import { OpsModule } from './modules/ops/ops.module.js';
import { OrdersModule } from './modules/orders/orders.module.js';
import { PaymentsModule } from './modules/payments/payments.module.js';
import { RemindersModule } from './modules/reminders/reminders.module.js';
import { RewardsModule } from './modules/rewards/rewards.module.js';
import { ReviewsModule } from './modules/reviews/reviews.module.js';
import { SalesModule } from './modules/sales/sales.module.js';
import { SampleModule } from './modules/sample/sample.module.js';
import { SquareSyncModule } from './modules/square-sync/square-sync.module.js';
import { StoreModule } from './modules/store/store.module.js';
import { WebhooksModule } from './modules/webhooks/webhooks.module.js';

/**
 * The root module: lists the feature modules and registers the two things that apply to every
 * request. Read docs/ARCHITECTURE.md for how the pieces fit together.
 */
@Module({
  imports: [
    // Infrastructure and outside systems
    DbModule,
    EmailModule,
    PayPalModule,
    SquareModule,
    StorageModule,
    // Business features
    AccountModule,
    AdminModule,
    AnalyticsModule,
    AssistantModule,
    AuthModule,
    BroadcastsModule,
    CashierModule,
    CatalogModule,
    CheckoutModule,
    ContactModule,
    EbayModule,
    GleamshelfUpdatesModule,
    GlossaryModule,
    HealthModule,
    MailingListModule,
    OpsModule,
    OrdersModule,
    PaymentsModule,
    RemindersModule,
    ReviewsModule,
    SalesModule,
    RewardsModule,
    SampleModule,
    SquareSyncModule,
    StoreModule,
    WebhooksModule,
    NotesModule,
  ],
  providers: [
    // Guards run in the order they are listed: rate limits first, so abusive traffic never costs a profile lookup.
    RateLimitGuard,
    { provide: APP_GUARD, useExisting: RateLimitGuard },
    { provide: APP_GUARD, useClass: AccessGuard },
    // Turns every error into the { success: false, error } shape the storefront expects.
    { provide: APP_FILTER, useClass: JsonErrorFilter },
  ],
})
export class AppModule {}
