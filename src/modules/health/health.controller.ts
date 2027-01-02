import { Controller, Get, Header, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { RateLimit, SkipRateLimit } from '../../common/guards/rate-limit.guard.js';
import { HealthService } from './health.service.js';
import { ShopHealthService } from './shop-health.js';

/**
 * Health checks. Free of rate limits: /health/live, which the host calls constantly and which touches nothing, and /health/shop,
 * which uptime monitors call and which reuses its answer for 30 seconds. The full report has a limit.
 */
@ApiTags('Health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthService,
    private readonly shopHealth: ShopHealthService,
  ) {}

  /** Liveness only (used by the host's health check): the process is up. */
  @SkipRateLimit()
  @Get('live')
  live() {
    return { success: true, status: 'live', time: new Date().toISOString() };
  }

  /**
   * For an uptime monitor: 200 when the shop can sell and take money safely, 503 when a person should look, with one plain sentence
   * per problem (shop-health.ts). Answers HEAD too, and is at most 30 seconds old.
   */
  @SkipRateLimit()
  @Get('shop')
  @Header('Cache-Control', 'no-store')
  async shop(@Res({ passthrough: true }) res: Response) {
    const answer = await this.shopHealth.report();
    res.status(answer.success ? 200 : 503);
    return answer;
  }

  /** Readiness and diagnostics: 200 when everything required works, 503 otherwise. Each report asks the database and Supabase. */
  @RateLimit({ limit: 30, windowMs: 60_000 })
  @Get()
  async readiness(@Res({ passthrough: true }) res: Response) {
    const { ok, body } = await this.health.report();
    res.status(ok ? 200 : 503);
    return body;
  }
}
