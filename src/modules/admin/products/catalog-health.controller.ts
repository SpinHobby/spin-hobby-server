import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access, CurrentUser } from '../../auth/access.js';
import type { AppUser } from '../../auth/auth.service.js';
import { CatalogHealthService } from './catalog-health.service.js';
import { ApplySeriesDto } from './dto/apply-series.dto.js';

@ApiTags('Admin: products')
@Controller('admin/catalog-health')
@Access('staff')
export class CatalogHealthController {
  constructor(private readonly health: CatalogHealthService) {}

  /**
   * Everything on sale now (or as a pre-order) that is held back by its data: per problem, how many products, the units and the
   * stock value at their prices, and the products themselves (largest value first). See catalog-health.ts for the shape. Read only.
   */
  @Get()
  async report() {
    return { success: true, ...(await this.health.report()) };
  }

  /** Accepts suggested series: each listed product that still has none gets the named series from the list. */
  @Post('series')
  @HttpCode(200)
  async applySeries(@CurrentUser() admin: AppUser, @Body() dto: ApplySeriesDto) {
    return { success: true, ...(await this.health.applySeries(admin.id, dto.items)) };
  }
}
