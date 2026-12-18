import { Body, Controller, Get, Header, HttpCode, Post, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AppError } from '../../common/errors.js';
import { RateLimit } from '../../common/guards/rate-limit.guard.js';
import { storefrontUrl } from '../../config/app.config.js';
import { Access } from '../auth/access.js';
import { ConfirmMailingListDto, JoinMailingListDto } from './dto/mailing-list.dto.js';
import { MailingListService } from './mailing-list.service.js';

/**
 * The shop's email list ("New arrivals and sales by email" in the website's footer): asking to join, the confirmation link, and the
 * unsubscribe link in every email. Double opt-in; see docs/EMAIL.md.
 */
@ApiTags('Email list')
@Controller('mailing-list')
export class MailingListController {
  constructor(private readonly list: MailingListService) {}

  /** Whether joining is open here, and the words the form must show next to its button (with their version, sent back on joining). */
  @Get()
  @Access('public')
  terms() {
    return { success: true, ...this.list.terms() };
  }

  /**
   * Asks to join: `{ email, firstName?, source, consentVersion }`. Always the same answer, whether or not the address is known; a
   * confirmation email goes out unless the address is already on the list. 5 per 10 minutes per sender, 3 emails a day per address.
   */
  @Post()
  @HttpCode(200)
  @Access('public')
  @RateLimit({ limit: 5, windowMs: 600_000 })
  async join(@Body() dto: JoinMailingListDto) {
    await this.list.join({
      email: dto.email,
      firstName: dto.firstName ?? null,
      source: dto.source,
      consentVersion: dto.consentVersion,
    });
    return { success: true, status: 'check-inbox' };
  }

  /** The confirmation email's link (`{ token }`), sent by the website's confirmation page. Works once, for CONFIRM_DAYS days. */
  @Post('confirm')
  @HttpCode(200)
  @Access('public')
  @RateLimit({ limit: 20, windowMs: 600_000 })
  async confirm(@Body() dto: ConfirmMailingListDto) {
    return { success: true, ...(await this.list.confirm(dto.token)) };
  }

  /**
   * The unsubscribe link in every email, opened in a browser: on to the website's page, which asks before unsubscribing (so a mail
   * scanner opening the link unsubscribes no one).
   */
  @Get('stop')
  @Access('public')
  @RateLimit({ limit: 20, windowMs: 60_000 })
  @Header('Cache-Control', 'no-store')
  stopPage(@Query('token') token: string | undefined, @Res() res: Response) {
    const shop = storefrontUrl().replace(/\/$/, '');
    res.redirect(303, `${shop}/email/unsubscribe?token=${encodeURIComponent(token ?? '')}`);
  }

  /**
   * Unsubscribes, with nothing to confirm: what the website's page sends, and what a mail app's own Unsubscribe button sends (a POST
   * to the List-Unsubscribe link). Answers 200 for a known link whatever its state, so a second click is not an error.
   */
  @Post('stop')
  @HttpCode(200)
  @Access('public')
  @RateLimit({ limit: 20, windowMs: 60_000 })
  async stop(@Query('token') token: string | undefined) {
    if (!token || !(await this.list.stop(token)))
      throw new AppError('This unsubscribe link is not recognised.', 404, 'LINK_UNKNOWN');
    return { success: true, status: 'unsubscribed' };
  }
}

/** The owner's view of the list: counts, and the confirmed subscribers as CSV. */
@ApiTags('Email list')
@Controller('admin/mailing-list')
export class MailingListAdminController {
  constructor(private readonly list: MailingListService) {}

  /** Confirmed, waiting to confirm and unsubscribed: in all, and by where the form was shown. */
  @Get()
  @Access('owner')
  async counts() {
    return { success: true, ...(await this.list.counts()) };
  }

  /** Confirmed subscribers only, as CSV, each with the record of consent and their own unsubscribe link. */
  @Get('export')
  @Access('owner')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="spin-hobby-email-list.csv"')
  @Header('Cache-Control', 'no-store')
  async export() {
    return this.list.exportCsv();
  }
}
