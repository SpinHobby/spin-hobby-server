import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access, CurrentUser } from '../../auth/access.js';
import type { AppUser } from '../../auth/auth.service.js';
import type { BoothPhotoRow } from '../../../database/rows.js';
import { BoothPhotosService } from './booth-photos.service.js';
import { CreateBoothPhotoDto, UpdateBoothPhotoDto } from './dto/booth-photo.dto.js';

/** Photos of the shop's table at conventions, as the public page shows them. No sign-in. */
@ApiTags('Booth photos')
@Controller('booth-photos')
export class BoothPhotosController {
  constructor(private readonly photos: BoothPhotosService) {}

  @Get()
  @Header('Cache-Control', 'public, max-age=60')
  async list() {
    return { success: true, photos: await this.photos.visible() };
  }
}

/** Admin > Events: add, order, hide and remove the booth photos. */
@ApiTags('Admin: booth photos')
@Controller('admin/booth-photos')
@Access('staff')
export class AdminBoothPhotosController {
  constructor(private readonly photos: BoothPhotosService) {}

  @Get()
  async list() {
    return { success: true, photos: await this.photos.list().then((rows) => rows.map(adminPhoto)) };
  }

  @Post()
  @HttpCode(200)
  async create(@CurrentUser() admin: AppUser, @Body() dto: CreateBoothPhotoDto) {
    return { success: true, photo: adminPhoto(await this.photos.create(admin.id, dto)) };
  }

  @Put(':id')
  async update(
    @CurrentUser() admin: AppUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateBoothPhotoDto,
  ) {
    return { success: true, photo: adminPhoto(await this.photos.update(admin.id, id, dto)) };
  }

  @Delete(':id')
  async remove(@CurrentUser() admin: AppUser, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.photos.remove(admin.id, id);
    return { success: true };
  }
}

/** A photo as the admin sees it (camelCase, no timestamps). */
function adminPhoto(row: BoothPhotoRow) {
  return {
    id: row.id,
    imageUrl: row.image_url,
    caption: row.caption,
    eventName: row.event_name,
    isVisible: row.is_visible,
    sortOrder: row.sort_order,
  };
}
