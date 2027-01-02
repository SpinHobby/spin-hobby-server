import { Body, Controller, Get, HttpCode, Ip, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AppError } from '../../common/errors.js';
import { RateLimit, RateLimiter, SkipRateLimit } from '../../common/guards/rate-limit.guard.js';
import { Access } from '../auth/access.js';
import { AnalyticsService } from './analytics.service.js';
import { parseCspReport } from './csp-report.js';
import { CspReportsService } from './csp-reports.service.js';
import { SourceReportQuery } from './dto/source-report.dto.js';
import { TestReportQuery } from './dto/test-report.dto.js';
import { parseEvents } from './events.js';
import { parseTests } from './experiments.js';
import { parseSource } from './source.js';

/** Content-Security-Policy reports logged and counted per address (see cspReport). */
const cspReportLimiter = new RateLimiter();

const text = (v: unknown, max: number) =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;

/** The website's anonymous step counts and browser error reports (public), and their summary for the admin (staff). */
@ApiTags('Analytics')
@Controller()
export class AnalyticsController {
  constructor(
    private readonly analytics: AnalyticsService,
    private readonly csp: CspReportsService,
  ) {}

  /**
   * A batch of shopping steps from one page: `{ events: [{ name: "product_view", productId }], source?, tests? }` (at most 20; names
   * the server does not know are dropped, the rest still count). `source` is where the visit came from, `{ source, medium, campaign,
   * landing }` (see source.ts); without it (an older website) the steps count under 'unknown'. `tests` is the version of each
   * traffic test the visit is in, `{ box_art: "a" }` (see experiments.ts).
   */
  @Post('analytics/events')
  @HttpCode(204)
  @Access('public')
  @RateLimit({ limit: 60, windowMs: 60_000 })
  async events(@Body() body: unknown) {
    const batch = (body ?? {}) as { events?: unknown; source?: unknown; tests?: unknown };
    const list = batch.events;
    if (!Array.isArray(list) || list.length < 1 || list.length > 20)
      throw new AppError('Send 1 to 20 events.');
    const events = parseEvents(list);
    if (events.length)
      await this.analytics.record(events, parseSource(batch.source), parseTests(batch.tests));
  }

  /** An error a shopper's browser ran into: `{ message, stack?, page?, release? }`. */
  @Post('client-errors')
  @HttpCode(204)
  @Access('public')
  @RateLimit({ limit: 20, windowMs: 60_000 })
  clientError(@Body() body: unknown) {
    const b = (body ?? {}) as Record<string, unknown>;
    const message = text(b.message, 500);
    if (!message) throw new AppError('message is required.');
    this.analytics.clientError({
      message,
      stack: text(b.stack, 4000),
      page: text(b.page, 300),
      release: text(b.release, 40),
    });
  }

  /**
   * What the website's Content-Security-Policy refused, or would refuse, as the browser reports it (the `report-uri` shape or the
   * Reporting API's; see csp-report.ts). Browsers send these on their own, so the body is the browser's, not a DTO.
   *
   * Outside the usual limits on purpose: a page can cause dozens of reports at once, and counted against the shopper's address they
   * could use up its global allowance and get the shop's own calls (cart, checkout) refused. Instead, past 30 a minute from one
   * address the reports are dropped quietly (a browser does nothing with the answer).
   */
  @Post('csp-reports')
  @HttpCode(204)
  @Access('public')
  @SkipRateLimit()
  cspReport(@Body() body: unknown, @Ip() ip: string) {
    const violations = parseCspReport(body);
    if (!violations) throw new AppError('Send a CSP violation report.');
    if (cspReportLimiter.hit(ip ?? 'unknown', 30, 60_000).allowed) this.csp.record(violations);
  }

  /** Visits, product views, add-to-carts, checkouts, paid orders and home page clicks over the last `days` (default 30), for the dashboard. */
  @Get('admin/analytics')
  @Access('staff')
  async summary(@Query('days') days?: string) {
    return { success: true, ...(await this.analytics.summary(days ? Number(days) : 30)) };
  }

  /** Where sales come from, for the owner: steps, paid orders and revenue by source, campaign and landing page over `days`. */
  @Get('admin/analytics/sources')
  @Access('owner')
  async sources(@Query() query: SourceReportQuery) {
    return { success: true, ...(await this.analytics.sourceReport(query.days)) };
  }

  /** The traffic tests, for the dashboard: visits, product views, add-to-carts and checkouts per version over `days`. */
  @Get('admin/analytics/tests')
  @Access('staff')
  async tests(@Query() query: TestReportQuery) {
    return { success: true, ...(await this.analytics.testReport(query.days)) };
  }
}
