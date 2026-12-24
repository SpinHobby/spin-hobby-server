import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access, CurrentUser } from '../../auth/access.js';
import type { AppUser } from '../../auth/auth.service.js';
import { OrderIdParam } from '../../orders/dto/order-id.dto.js';
import { BuyLabelDto } from './dto/shipping-labels.dto.js';
import { ShippingLabelsService } from './shipping-labels.service.js';

/** An order's shipping label, bought through EasyPost. Buying is the owner's: it spends the shop's money. */
@ApiTags('Admin: orders')
@Controller('admin/orders/:id/shipping-label')
@Access('staff')
export class ShippingLabelsController {
  constructor(private readonly labels: ShippingLabelsService) {}

  /** The order's label (null when none was bought) and whether one can be bought now. For staff too: they print it and ship the order. */
  @Get()
  async get(@Param() params: OrderIdParam) {
    return { success: true, ...(await this.labels.get(params.id)) };
  }

  /** What a label for the order costs, cheapest first. Buys nothing. */
  @Post('rates')
  @HttpCode(200)
  @Access('owner')
  async rates(@Param() params: OrderIdParam) {
    return { success: true, ...(await this.labels.rates(params.id)) };
  }

  /** Buys the label at the price confirmed. At most one per order: the same request again returns the label already bought. */
  @Post('buy')
  @HttpCode(200)
  @Access('owner')
  async buy(
    @CurrentUser() admin: AppUser,
    @Param() params: OrderIdParam,
    @Body() dto: BuyLabelDto,
  ) {
    return { success: true, ...(await this.labels.buy(admin.id, params.id, dto)) };
  }
}
