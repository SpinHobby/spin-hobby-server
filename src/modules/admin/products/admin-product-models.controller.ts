import { Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access, CurrentUser } from '../../auth/access.js';
import type { AppUser } from '../../auth/auth.service.js';
import { ProductModelDto } from './dto/product-model.dto.js';
import { ProductModelsService } from './product-models.service.js';

/**
 * A product's 3D model, beside its photos: staff give the web address of its model file (a .glb kept elsewhere), say what it is and how
 * tall the item really is. The shop stores the address only; it never fetches or carries the file.
 */
@ApiTags('Admin: product models')
@Controller('admin')
@Access('staff')
export class AdminProductModelsController {
  constructor(private readonly models: ProductModelsService) {}

  /** The product's model, hidden or not; null when it has none. */
  @Get('products/:id/model')
  async get(@Param('id') itemId: string) {
    return { success: true, model: await this.models.get(itemId) };
  }

  /** Sets the product's model (the whole model each time). */
  @Put('products/:id/model')
  @HttpCode(200)
  async set(
    @CurrentUser() admin: AppUser,
    @Param('id') itemId: string,
    @Body() dto: ProductModelDto,
  ) {
    return { success: true, model: await this.models.set(admin.id, itemId, dto) };
  }

  /** Forgets the product's model; the file itself is not touched. */
  @Delete('products/:id/model')
  async remove(@CurrentUser() admin: AppUser, @Param('id') itemId: string) {
    return { success: true, removed: await this.models.remove(admin.id, itemId) };
  }
}
