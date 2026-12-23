import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { RateLimit } from '../../common/guards/rate-limit.guard.js';
import { Access } from '../auth/access.js';
import { SignupDto } from './dto/usage.dto.js';
import { GleamshelfUsageService } from './gleamshelf-usage.service.js';

/** gleamshelf.com's "Get the app" form (gleamshelf apps/web). Nothing is emailed from here; the owner reads the list. */
@ApiTags('Gleamshelf updates')
@Controller('gleamshelf/signups')
export class GleamshelfSignupsController {
  constructor(private readonly usage: GleamshelfUsageService) {}

  /** Anyone; 5 an hour per address. Signing up again with the same email replaces the earlier details. */
  @Post()
  @HttpCode(200)
  @Access('public')
  @RateLimit({ limit: 5, windowMs: 3_600_000 })
  signup(@Body() dto: SignupDto) {
    return this.usage.signup(dto);
  }

  @Get()
  @Access('owner')
  signups() {
    return this.usage.signups();
  }

  /** For someone who wrote in to stop news: they keep their place for the download. */
  @Post(':id/stop-news')
  @HttpCode(200)
  @Access('owner')
  stopNews(@Param('id', ParseUUIDPipe) id: string) {
    return this.usage.stopSignupNews(id);
  }

  /** For someone who wrote in to be deleted. The whole row goes and cannot be brought back. */
  @Delete(':id')
  @Access('owner')
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.usage.deleteSignup(id);
  }
}
