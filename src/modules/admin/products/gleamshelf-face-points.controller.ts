import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Access } from '../../auth/access.js';
import { GleamshelfTokenGuard } from '../imports/gleamshelf-token.guard.js';
import { ClaimFacePointsDto, FacePointReportDto } from './dto/face-points.dto.js';
import { FacePointsService } from './face-points.service.js';

/** What the photo computer calls to find the faces in product photos, with its Gleamshelf token (like the model jobs). */
@ApiTags('Gleamshelf app')
@Controller('gleamshelf/face-points')
@Access('public')
@UseGuards(GleamshelfTokenGuard)
@ApiBearerAuth()
export class GleamshelfFacePointsController {
  constructor(private readonly points: FacePointsService) {}

  /** Up to 20 main photos to look at: `[{ productId, imageUrl }]`. Empty when all are done, or while the shop has this switched off. */
  @Post('claim')
  @HttpCode(200)
  async claim(@Body() dto: ClaimFacePointsDto) {
    return { success: true, photos: await this.points.claim(dto.after) };
  }

  /** What it saw in one photo. `saved` is false when the answer was not used (switched off, or a person or an earlier answer came first). */
  @Post('report')
  @HttpCode(200)
  async report(@Body() { productId, imageUrl, point }: FacePointReportDto) {
    return { success: true, saved: await this.points.report(productId, imageUrl, point) };
  }
}
