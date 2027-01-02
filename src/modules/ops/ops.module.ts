import { Module } from '@nestjs/common';
import { AnalyticsModule } from '../analytics/analytics.module.js';
import { CashierModule } from '../cashier/cashier.module.js';
import { SquareSyncModule } from '../square-sync/square-sync.module.js';
import { StoreModule } from '../store/store.module.js';
import { AdminOpsController, OpsController } from './ops.controller.js';
import { OpsService } from './ops.service.js';

/** Owner-only operations: AI spend budgets, database diagnostics, the checklist of server settings and the security policy's reports. */
@Module({
  imports: [AnalyticsModule, CashierModule, SquareSyncModule, StoreModule],
  controllers: [OpsController, AdminOpsController],
  providers: [OpsService],
})
export class OpsModule {}
