import { Body, Controller, Get, HttpCode, Post, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AppError } from '../../common/errors.js';
import { RateLimit } from '../../common/guards/rate-limit.guard.js';
import { escapeHtml as escape } from '../../common/html.js';
import { Access } from '../auth/access.js';
import { ARRIVAL_KINDS, ArrivalFollowService } from './arrival-follow.service.js';
import { ArrivalFollowDto } from './dto/arrival-follow.dto.js';
import { button, page, UUID } from './reminders.controller.js';

/** "Email me when something new arrives" of a series, from a maker or with a character: following, and the stop links in those emails. */
@ApiTags('Reminders')
@Controller('arrival-follows')
export class ArrivalFollowsController {
  constructor(private readonly arrivals: ArrivalFollowService) {}

  /** Whether new arrivals can be followed here, and what: the website offers only that. */
  @Get()
  @Access('public')
  status() {
    return { success: true, enabled: this.arrivals.off() === null, kinds: ARRIVAL_KINDS };
  }

  /** Follows a series, maker or character: `{ email, kind: "series" | "maker" | "character", name }`. Open to guests. */
  @Post()
  @HttpCode(200)
  @Access('public')
  @RateLimit({ limit: 20, windowMs: 60_000 })
  async follow(@Body() dto: ArrivalFollowDto) {
    return { success: true, ...(await this.arrivals.follow(dto.email, dto.kind, dto.name)) };
  }

  /** A new-arrivals email's stop link (one per follow, and one for all): a page with a button first, then stopped (`&confirm=1`). */
  @Get('stop')
  @Access('public')
  @RateLimit({ limit: 20, windowMs: 60_000 })
  async stopLink(
    @Query('token') token: string | undefined,
    @Query('confirm') confirm: string | undefined,
    @Res() res: Response,
  ) {
    if (!token || !UUID.test(token))
      return page(res, 'Link not recognised', '<p>This link is incomplete.</p>', 400);
    if (confirm !== '1')
      return page(res, 'Stop this new-arrivals news?', button(token, 'Stop these emails'));
    const stopped = await this.arrivals.stop(token);
    return page(
      res,
      'Stopped',
      stopped.length
        ? `<p>Done. No more new-arrivals news about ${stopped.map(escape).join(', ')}.</p>`
        : '<p>These emails were already stopped.</p>',
    );
  }

  /** The same stop in one click (the mail app's own "Unsubscribe" button). 200 for a used link too, so a second click is not an error. */
  @Post('stop')
  @HttpCode(200)
  @Access('public')
  @RateLimit({ limit: 20, windowMs: 60_000 })
  async stopOneClick(@Query('token') token: string | undefined) {
    if (!token || !UUID.test(token)) throw new AppError('This link is incomplete.');
    await this.arrivals.stop(token);
    return { success: true };
  }
}
