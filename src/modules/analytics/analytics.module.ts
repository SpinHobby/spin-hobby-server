import { Module } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller.js';
import { AnalyticsService } from './analytics.service.js';
import { CspReportsService } from './csp-reports.service.js';

/** Anonymous shopping-step counts and browser error reports from the website. */
@Module({
  controllers: [AnalyticsController],
  providers: [AnalyticsService, CspReportsService],
  // payments saves an order's visit source through the first; the owner's operations page reads the second
  exports: [AnalyticsService, CspReportsService],
})
export class AnalyticsModule {}
