import { Module } from '@nestjs/common';
import { PayPalModule } from '../../integrations/paypal/paypal.module.js';
import { SquareModule } from '../../integrations/square/square.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { AnalyticsModule } from '../analytics/analytics.module.js';
import { PaymentsService } from './payments.service.js';
import { PaymentRecoveryService } from './payment-recovery.service.js';
import { StuckPaymentsService } from './stuck-payments.service.js';
import { SquareOrderCloser } from './square-order-closer.service.js';

/**
 * Runs a payment with Square or PayPal for an order and records the result through OrdersService; PaymentRecoveryService finishes the
 * ones whose answer was lost.
 */
@Module({
  imports: [OrdersModule, SquareModule, PayPalModule, AnalyticsModule],
  providers: [PaymentsService, PaymentRecoveryService, StuckPaymentsService, SquareOrderCloser],
  exports: [PaymentsService, PaymentRecoveryService],
})
export class PaymentsModule {}
