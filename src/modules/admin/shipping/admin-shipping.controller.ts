import { Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access } from '../../auth/access.js';
import { AdminShippingService } from './admin-shipping.service.js';

/** What shipping costs, for staff pricing an item: which products still need a packed size, and one product's courier price range. */
@ApiTags('Admin: shipping')
@Controller('admin')
@Access('staff')
export class AdminShippingController {
  constructor(private readonly shipping: AdminShippingService) {}

  /** How many visible products use their own packed size, their category's, or only the shop's default, and the list of the last ones. */
  @Get('shipping/packed-sizes')
  async packedSizes() {
    return { success: true, ...(await this.shipping.packedSizes()) };
  }

  /** What couriers charge to send one of the product to a few sample places. Asks the couriers, so only on a press; buys nothing. */
  @Post('products/:id/shipping-range')
  @HttpCode(200)
  async range(@Param('id') squareItemId: string) {
    return { success: true, ...(await this.shipping.range(squareItemId)) };
  }
}
