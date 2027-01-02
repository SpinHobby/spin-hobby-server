import { Body, Controller, Get, Param, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CspReportsService } from '../analytics/csp-reports.service.js';
import { Access } from '../auth/access.js';
import { AiBudgetDto } from './dto/ai-budget.dto.js';
import { CspSummaryQuery } from './dto/csp-summary.dto.js';
import { OpsService } from './ops.service.js';

/** Owner-only operations: AI spend limits and database size. */
@ApiTags('Ops')
@Controller('ops')
@Access('owner')
export class OpsController {
  constructor(private readonly ops: OpsService) {}

  @Get('ai-usage')
  async aiUsage() {
    return { success: true, tools: await this.ops.aiUsage() };
  }

  /** Sets the warning and stop limits for one AI tool. */
  @Put('ai-usage/:tool')
  async setBudget(@Param('tool') tool: string, @Body() dto: AiBudgetDto) {
    return {
      success: true,
      tool: await this.ops.setBudget(tool, dto.warnThresholdUsd, dto.stopThresholdUsd),
    };
  }

  @Get('database')
  async database() {
    return { success: true, ...(await this.ops.databaseSize()) };
  }
}

/** Owner-only, for Admin > Settings: what the website's security policy reported, and the checklist of server settings. */
@ApiTags('Ops')
@Controller('admin/ops')
@Access('owner')
export class AdminOpsController {
  constructor(
    private readonly csp: CspReportsService,
    private readonly ops: OpsService,
  ) {}

  /** Which server settings are set, what each missing one costs and where to set it. Never a value (setup-checklist.ts). */
  @Get('setup')
  async setup() {
    return { success: true, ...(await this.ops.setup()) };
  }

  /** What the Content-Security-Policy would block over the last `days`, and whether that was a clean run (Admin > Settings). */
  @Get('csp')
  async cspSummary(@Query() query: CspSummaryQuery) {
    return { success: true, ...(await this.csp.summary(query.days)) };
  }
}
