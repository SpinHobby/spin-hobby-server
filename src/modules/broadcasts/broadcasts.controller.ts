import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { RateLimit } from '../../common/guards/rate-limit.guard.js';
import { AdminLog } from '../admin/admin-log.service.js';
import { Access, CurrentUser } from '../auth/access.js';
import type { AppUser } from '../auth/auth.service.js';
import { BroadcastsService } from './broadcasts.service.js';
import { SaveBroadcastDto, SendBroadcastDto } from './dto/broadcast.dto.js';

/**
 * Admin > Send news (owner only): write an email to the confirmed email list, see it, send yourself a test, then send it after
 * confirming the number of people. While EMAIL_BROADCASTS is off or there is no mailing address, drafts and previews still work and
 * every send is refused. See docs/EMAIL.md.
 */
@ApiTags('Admin: send news')
@Controller('admin/broadcasts')
@Access('owner')
export class BroadcastsController {
  constructor(
    private readonly broadcasts: BroadcastsService,
    private readonly log: AdminLog,
  ) {}

  /** Every broadcast with its counts, how many people a new one would reach, and why sending is off (`off`, null when it is on). */
  @Get()
  async overview() {
    return { success: true, ...(await this.broadcasts.overview()) };
  }

  @Post()
  @HttpCode(200)
  async create(@CurrentUser() admin: AppUser, @Body() dto: SaveBroadcastDto) {
    return { success: true, broadcast: await this.broadcasts.create(admin.id, dto) };
  }

  /** Replaces a draft. Any change asks for a new test before it can be sent. */
  @Put(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SaveBroadcastDto) {
    return { success: true, broadcast: await this.broadcasts.update(id, dto) };
  }

  /** Deletes a draft (one that has started stays, as the record of who was sent what). */
  @Delete(':id')
  async remove(@CurrentUser() admin: AppUser, @Param('id', ParseUUIDPipe) id: string) {
    const { subject } = await this.broadcasts.remove(id);
    await this.log.write(admin.id, 'broadcast.deleted', subject, { id });
    return { success: true };
  }

  /** The whole email as it would go out now, and which picked products it leaves out. */
  @Get(':id/preview')
  async preview(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, ...(await this.broadcasts.preview(id)) };
  }

  /** Sends the draft to the signed-in owner's own address, and nobody else. */
  @Post(':id/test')
  @HttpCode(200)
  @RateLimit({ limit: 10, windowMs: 600_000 })
  async test(@CurrentUser() admin: AppUser, @Param('id', ParseUUIDPipe) id: string) {
    const broadcast = await this.broadcasts.test(id, admin.email);
    await this.log.write(admin.id, 'broadcast.tested', broadcast.subject, { id });
    return { success: true, broadcast };
  }

  /** Starts a tested draft, or carries on a stopped one: `{ recipients }` is the number the owner confirmed. */
  @Post(':id/send')
  @HttpCode(200)
  async send(
    @CurrentUser() admin: AppUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendBroadcastDto,
  ) {
    const broadcast = await this.broadcasts.send(id, dto.recipients);
    await this.log.write(admin.id, 'broadcast.sent', broadcast.subject, {
      id,
      recipients: dto.recipients,
    });
    return { success: true, broadcast };
  }

  /** Keeps back everyone still waiting. Sending it again carries on with them. */
  @Post(':id/stop')
  @HttpCode(200)
  async stop(@CurrentUser() admin: AppUser, @Param('id', ParseUUIDPipe) id: string) {
    const broadcast = await this.broadcasts.stop(id);
    await this.log.write(admin.id, 'broadcast.stopped', broadcast.subject, { id });
    return { success: true, broadcast };
  }

  /** Who it was sent to and when, and who it did not reach and why, as CSV. */
  @Get(':id/recipients.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="spin-hobby-news-recipients.csv"')
  @Header('Cache-Control', 'no-store')
  async recipients(@Param('id', ParseUUIDPipe) id: string) {
    return this.broadcasts.recipientsCsv(id);
  }
}
