import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access, CurrentUser } from '../auth/access.js';
import type { AppUser } from '../auth/auth.service.js';
import { AdminLog } from '../admin/admin-log.service.js';
import { sentFields } from '../admin/dto/defined-fields.js';
import { CreateSaleDto, UpdateSaleDto } from './dto/sale.dto.js';
import { SalesService } from './sales.service.js';

/**
 * Admin > Sales: a percent off a chosen set of products between two times. Staff may run them, as they may set a product's
 * own sale price. While the server's SALE_EVENTS switch is off the list still answers (saying so) and every change is refused.
 */
@ApiTags('Admin: sales')
@Controller('admin/sales')
@Access('staff')
export class AdminSalesController {
  constructor(
    private readonly sales: SalesService,
    private readonly log: AdminLog,
  ) {}

  /** Every sale (live and scheduled first), how many products each lowers, and whether sales are switched on. */
  @Get()
  async list() {
    return { success: true, ...(await this.sales.list()) };
  }

  /** What a sale would cover, before it is saved: the products, their sale prices, and what else the Sale section shows. */
  @Post('preview')
  @HttpCode(200)
  async preview(@Body() dto: CreateSaleDto) {
    return { success: true, ...(await this.sales.preview(dto)) };
  }

  @Post()
  @HttpCode(200)
  async create(@CurrentUser() admin: AppUser, @Body() dto: CreateSaleDto) {
    const sale = await this.sales.create(admin.id, dto);
    await this.log.write(admin.id, 'sale.created', sale.name, {
      id: sale.id,
      percentOff: sale.percentOff,
      scope: sale.scope,
      startsAt: sale.startsAt,
      endsAt: sale.endsAt,
    });
    return { success: true, sale };
  }

  /** Change a sale's name, percent, products or times. */
  @Patch(':id')
  async update(
    @CurrentUser() admin: AppUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSaleDto,
  ) {
    const changes = sentFields(dto);
    const sale = await this.sales.update(id, changes);
    await this.log.write(admin.id, 'sale.updated', sale.name, { id, ...changes });
    return { success: true, sale };
  }

  /** End a live sale now (prices go back at once). */
  @Post(':id/end')
  @HttpCode(200)
  async end(@CurrentUser() admin: AppUser, @Param('id', ParseUUIDPipe) id: string) {
    const sale = await this.sales.end(id);
    await this.log.write(admin.id, 'sale.ended', sale.name, { id, endsAt: sale.endsAt });
    return { success: true, sale };
  }

  @Delete(':id')
  async remove(@CurrentUser() admin: AppUser, @Param('id', ParseUUIDPipe) id: string) {
    const row = await this.sales.remove(id);
    await this.log.write(admin.id, 'sale.deleted', row.name, { id });
    return { success: true };
  }
}
