import {
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  Param,
  Post,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { reportError } from '../../../integrations/sentry/sentry.js';
import { Access, CurrentUser } from '../../auth/access.js';
import type { AppUser } from '../../auth/auth.service.js';
import { atLeast } from '../../auth/roles.js';
import { OrderIdParam } from '../../orders/dto/order-id.dto.js';
import { AdminOrdersService } from './admin-orders.service.js';
import {
  AdminOrdersQuery,
  CancelOrderDto,
  CorrectTrackingDto,
  NewPaidQuery,
  OrdersExportQuery,
  PackingSlipsQuery,
  RefundOrderDto,
  ShipOrderDto,
} from './dto/orders.dto.js';
import { OrderRefundsService } from './order-refunds.service.js';
import { OrdersExportService } from './orders-export.service.js';

/** Customers' orders: browse, print a packing slip, mark shipped, refund, cancel, put a refunded order's items back on sale. */
@ApiTags('Admin: orders')
@Controller('admin/orders')
@Access('staff')
export class AdminOrdersController {
  private readonly logger = new Logger(AdminOrdersController.name);

  constructor(
    private readonly orders: AdminOrdersService,
    private readonly refunds: OrderRefundsService,
    private readonly exports: OrdersExportService,
  ) {}

  /** A page of orders, newest first: one tab (`view`) or status, a search, `offset` for the next pages; with each tab's count. */
  @Get()
  async list(@Query() query: AdminOrdersQuery) {
    return { success: true, ...(await this.orders.list(query)) };
  }

  /** How many orders were paid since `since` (the "new" badge on the Orders tab), and the moment to ask from next time. */
  @Get('new-paid')
  async newPaid(@Query() query: NewPaidQuery) {
    return { success: true, ...(await this.orders.newPaid(query.since, query.seen)) };
  }

  /** Several orders' packing slips as one printable HTML page, one slip per sheet, oldest paid first. */
  @Get('packing-slips')
  async packingSlips(@Query() query: PackingSlipsQuery) {
    return { success: true, html: await this.orders.packingSlips(query.ids) };
  }

  /**
   * The orders paid in a period (Calgary days, both included) as a CSV file for bookkeeping: number, date, status, buyer,
   * destination, items, every money line, payment and tracking. Owner only. Streamed, a batch of orders at a time.
   */
  @Get('export.csv')
  @Access('owner')
  async exportCsv(@Query() query: OrdersExportQuery, @Res({ passthrough: true }) res: Response) {
    this.exports.check(query.from, query.to);
    const csv = await this.exports.open(query.from, query.to);
    res.setHeader('Cache-Control', 'private, no-store');
    return new StreamableFile(csv, {
      type: 'text/csv; charset=utf-8',
      disposition: `attachment; filename="spin-hobby-orders-${query.from}-to-${query.to}.csv"`,
    }).setErrorHandler((error) => {
      // A batch failed after the file had started: report it and break the download, so the owner's browser says it failed
      // instead of saving a file that looks complete but stops part way.
      this.logger.error(
        `Orders export ${query.from} to ${query.to} failed part way: ${error.stack ?? error.message}`,
      );
      reportError(error);
      if (res.headersSent) res.destroy(error);
      else res.status(500).json({ success: false, error: 'The export failed. Please try again.' });
    });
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
   * Corrects the carrier and tracking number of an order already marked shipped, and (`emailCustomer`) emails the buyer the tracking
   * again. `changed` is false when they were already as sent; `customerEmailed` says whether the email went out.
   */
  @Post(':id/tracking')
  @HttpCode(200)
  async correctTracking(
    @CurrentUser() admin: AppUser,
    @Param() params: OrderIdParam,
    @Body() dto: CorrectTrackingDto,
  ) {
    return { success: true, ...(await this.orders.correctTracking(admin.id, params.id, dto)) };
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
