import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access, CurrentUser } from '../../auth/access.js';
import type { AppUser } from '../../auth/auth.service.js';
import { atLeast } from '../../auth/roles.js';
import { OrderIdParam } from '../../orders/dto/order-id.dto.js';
import { AdminOrdersService } from './admin-orders.service.js';
import {
  AdminOrdersQuery,
  CancelOrderDto,
  RefundOrderDto,
  ShipOrderDto,
} from './dto/orders.dto.js';
import { OrderRefundsService } from './order-refunds.service.js';

/** Customers' orders: browse, print a packing slip, mark shipped, refund, cancel, put a refunded order's items back on sale. */
@ApiTags('Admin: orders')
@Controller('admin/orders')
@Access('staff')
export class AdminOrdersController {
  constructor(
    private readonly orders: AdminOrdersService,
    private readonly refunds: OrderRefundsService,
  ) {}

  @Get()
  async list(@Query() query: AdminOrdersQuery) {
    return { success: true, ...(await this.orders.list(query.status, query.limit)) };
  }

  @Get(':id')
  async detail(@Param() params: OrderIdParam) {
    return { success: true, order: await this.orders.detail(params.id) };
  }

  /** A printable packing slip as HTML. */
  @Get(':id/packing-slip')
  async packingSlip(@Param() params: OrderIdParam) {
    return { success: true, html: await this.orders.packingSlip(params.id) };
  }

  /** Marks a paid order (or a paid pre-order that has arrived) as shipped, records the tracking number and (if email is set up) emails the customer. */
  @Post(':id/ship')
  @HttpCode(200)
  async ship(
    @CurrentUser() admin: AppUser,
    @Param() params: OrderIdParam,
    @Body() dto: ShipOrderDto,
  ) {
    return { success: true, customerEmailed: await this.orders.ship(admin.id, params.id, dto) };
  }

  /**
   * Refunds part of the order (`amountCents`, at most what is left) or everything that is left, and optionally puts its items back
   * on sale (`restock`; owner only). The same `requestKey` again returns the first result instead of refunding twice.
   */
  @Post(':id/refund')
  @HttpCode(200)
  @Access('owner')
  async refund(
    @CurrentUser() admin: AppUser,
    @Param() params: OrderIdParam,
    @Body() dto: RefundOrderDto,
  ) {
    return { success: true, ...(await this.refunds.refund(admin.id, params.id, dto)) };
  }

  /**
   * Puts a fully refunded order's items back on sale when that did not happen with the refund (restock left unticked, or Square
   * refused its half). Owner only, as for a refund; repeating it changes nothing.
   */
  @Post(':id/restock')
  @HttpCode(200)
  @Access('owner')
  async restock(@CurrentUser() admin: AppUser, @Param() params: OrderIdParam) {
    return { success: true, ...(await this.refunds.restock(admin.id, params.id)) };
  }

  /**
   * Cancels an order: an unpaid checkout is let go and its stock freed at once (staff); a paid order that has not shipped is refunded
   * in full, its items go back on sale (unless `restock` is false) and the buyer is emailed (owner only, as for a refund). A shipped
   * order is refused.
   */
  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(
    @CurrentUser() admin: AppUser,
    @Param() params: OrderIdParam,
    @Body() dto: CancelOrderDto,
  ) {
    return {
      success: true,
      ...(await this.refunds.cancel(admin.id, atLeast(admin.role, 'owner'), params.id, dto)),
    };
  }
}
