import { Module } from '@nestjs/common';
import { SquareModule } from '../../integrations/square/square.module.js';
import { SquareSyncModule } from '../square-sync/square-sync.module.js';
import { StoreModule } from '../store/store.module.js';
import { AiUsageService } from './ai-usage.service.js';
import { CashierController } from './cashier.controller.js';
import { CashierService } from './cashier.service.js';
import { IdentifyService } from './identify.service.js';

/** The in-person cashier tool: photo identification with Claude and creating/editing Square items. */
@Module({
  imports: [SquareModule, SquareSyncModule, StoreModule],
  controllers: [CashierController],
  providers: [CashierService, IdentifyService, AiUsageService],
  exports: [AiUsageService],
})
export class CashierModule {}
