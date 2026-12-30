import { Controller, HttpCode, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access, CurrentUser } from '../../auth/access.js';
import type { AppUser } from '../../auth/auth.service.js';
import { OrderIdParam } from '../../orders/dto/order-id.dto.js';
import { AdminPickupService } from './admin-pickup.service.js';

/** Pickup orders (collected in Calgary instead of shipped): ready to collect, then picked up. */
@ApiTags('Admin: orders')
@Controller('admin/orders')
@Access('staff')
export class AdminPickupController {
  constructor(private readonly pickup: AdminPickupService) {}

  /** Marks a paid pickup order ready and emails the buyer, once: pressing it again sends nothing. */
  @Post(':id/pickup-ready')
  @HttpCode(200)
  async ready(@CurrentUser() admin: AppUser, @Param() params: OrderIdParam) {
    return { success: true, ...(await this.pickup.ready(admin.id, params.id)) };
  }

  /** Records that the buyer collected a paid pickup order: it becomes shipped, carrier "Picked up in Calgary", no tracking. */
  @Post(':id/picked-up')
  @HttpCode(200)
  async pickedUp(@CurrentUser() admin: AppUser, @Param() params: OrderIdParam) {
    return { success: true, ...(await this.pickup.pickedUp(admin.id, params.id)) };
  }
}
