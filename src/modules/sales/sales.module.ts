import { Module } from '@nestjs/common';
import { AdminLog } from '../admin/admin-log.service.js';
import { AdminSalesController } from './admin-sales.controller.js';
import { SalesService } from './sales.service.js';

/** Sale events: Admin > Sales, and the sale prices the catalog and the cart quote work out from them (see sale-price.ts). */
@Module({
  controllers: [AdminSalesController],
  providers: [SalesService, AdminLog],
  exports: [SalesService],
})
export class SalesModule {}
