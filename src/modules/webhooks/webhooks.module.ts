import { Module } from '@nestjs/common';
import { PayPalModule } from '../../integrations/paypal/paypal.module.js';
import { SquareSyncModule } from '../square-sync/square-sync.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { WebhooksController } from './webhooks.controller.js';
import { WebhooksService } from './webhooks.service.js';

/** Inbound webhooks from Square and PayPal (signature-checked, de-duplicated). */
@Module({
  imports: [PayPalModule, SquareSyncModule, OrdersModule, PaymentsModule],
  controllers: [WebhooksController],
  providers: [WebhooksService],
})
export class WebhooksModule {}
