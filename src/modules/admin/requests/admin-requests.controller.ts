import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { notFound } from '../../../common/errors.js';
import { Access, CurrentUser } from '../../auth/access.js';
import type { AppUser } from '../../auth/auth.service.js';
import { AdminRequestsService } from './admin-requests.service.js';
import { AnswerRequestDto } from './dto/answer-request.dto.js';

/** "Ask us to find one": the requests shoppers left on sold items, and the shop's answers. */
@ApiTags('Admin: requests')
@Controller('admin/requests')
@Access('staff')
export class AdminRequestsController {
  constructor(private readonly requests: AdminRequestsService) {}

  /** The waiting requests by item, the most wanted first; with ITEM_HOLDS on also `holds`, the items kept for a shopper now. */
  @Get()
  async list() {
    const [items, holds] = await Promise.all([this.requests.waiting(), this.requests.holds()]);
    return {
      success: true,
      items,
      waiting: items.reduce((n, i) => n + i.count, 0),
      ...(holds ? { holds } : {}),
    };
  }

  /** Ends a kept item early: it is for everyone again. */
  @Post('holds/:id/release')
  @HttpCode(200)
  async release(
    @CurrentUser() admin: AppUser,
    @Param('id', new ParseUUIDPipe({ exceptionFactory: () => notFound('Kept item') })) id: string,
  ) {
    await this.requests.release(admin.id, id);
    return { success: true };
  }

  /**
   * Answers everyone waiting for one item (found, or not found) by email and closes their requests. `sent`, `failed` (refused, still
   * waiting) and `unsure` (may not have arrived, closed) count the emails; `kept` is there when staff chose someone to keep one for.
   */
  @Post(':productId/answer')
  @HttpCode(200)
  async answer(
    @CurrentUser() admin: AppUser,
    @Param('productId') productId: string,
    @Body() dto: AnswerRequestDto,
  ) {
    return { success: true, ...(await this.requests.answer(admin.id, productId, dto)) };
  }
}
