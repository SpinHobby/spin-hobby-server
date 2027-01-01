import { Module } from '@nestjs/common';
import { HealthController } from './health.controller.js';
import { HealthService } from './health.service.js';
import { ShopHealthService } from './shop-health.js';
import { SquareFreshnessService } from '../square-sync/square-freshness.service.js';
import { StuckPaymentsService } from '../payments/stuck-payments.service.js';
import { CodeUsesCheckService } from '../discounts/code-uses-check.service.js';

/**
 * Liveness and readiness checks for the host and for people debugging a deployment. (SquareFreshnessService is provided here rather
 * than imported with the Square sync module, so the health check never depends on Square's setup.)
 */
@Module({
  controllers: [HealthController],
  providers: [
    HealthService,
    ShopHealthService,
    SquareFreshnessService,
    StuckPaymentsService,
    CodeUsesCheckService,
  ],
})
export class HealthModule {}
