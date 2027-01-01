import { Controller, Get, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { RateLimit, SkipRateLimit } from '../../common/guards/rate-limit.guard.js';
import { HealthService } from './health.service.js';

/** Health checks. Only /health/live, which the host calls constantly and which touches nothing, is free of rate limits. */
@ApiTags('Health')
@Controller('health')
export class HealthController {
  constructor(private readonly health: HealthService) {}

  /** Liveness only (used by the host's health check): the process is up. */
  @SkipRateLimit()
  @Get('live')
  live() {
    return { success: true, status: 'live', time: new Date().toISOString() };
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
