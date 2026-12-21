import { Module } from '@nestjs/common';
import { SquareModule } from '../../integrations/square/square.module.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { SquareSyncController } from './square-sync.controller.js';
import { SquareFreshnessService } from './square-freshness.service.js';
import { SquareSyncService } from './square-sync.service.js';

/** Mirrors the Square catalog and stock into Postgres, on demand and optionally on a timer. */
@Module({
  imports: [SquareModule, CatalogModule],
  controllers: [SquareSyncController],
  providers: [SquareSyncService, SquareFreshnessService],
  exports: [SquareSyncService, SquareFreshnessService],
})
export class SquareSyncModule {}
