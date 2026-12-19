import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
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
}
