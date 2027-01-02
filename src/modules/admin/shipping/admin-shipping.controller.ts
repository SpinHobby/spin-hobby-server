import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AppUser } from '../../auth/auth.service.js';
import { Access, CurrentUser } from '../../auth/access.js';
import { AdminShippingService } from './admin-shipping.service.js';
import { SavePackedSizesDto } from './dto/packed-sizes.dto.js';

/** What shipping costs, for staff pricing an item: which products still need a packed size, and one product's courier price range. */
@ApiTags('Admin: shipping')
@Controller('admin')
@Access('staff')
export class AdminShippingController {
  constructor(private readonly shipping: AdminShippingService) {}

  /** How many visible products use their own packed size, their category's, or only the shop's default, the last ones, and the categories whose size would cover them. */
  @Get('shipping/packed-sizes')
  async packedSizes() {
    return { success: true, ...(await this.shipping.packedSizes()) };
  }

  /** Saves the packed size of up to 200 products at once: all of them, or none when one of them can't be saved. */
  @Put('shipping/packed-sizes')
  async savePackedSizes(@CurrentUser() admin: AppUser, @Body() dto: SavePackedSizesDto) {
    return { success: true, ...(await this.shipping.savePackedSizes(admin.id, dto.items)) };
  }

  /** What couriers charge to send one of the product to a few sample places. Asks the couriers, so only on a press; buys nothing. */
  @Post('products/:id/shipping-range')
  @HttpCode(200)
  async range(@Param('id') squareItemId: string) {
    return { success: true, ...(await this.shipping.range(squareItemId)) };
  }
}
