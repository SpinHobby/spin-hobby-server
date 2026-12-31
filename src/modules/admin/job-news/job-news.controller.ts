import { Controller, Get, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access } from '../../auth/access.js';
import { JobNewsQuery } from './dto/job-news.query.js';
import { waitForJobNews } from './job-news.js';

/** The Photos, Descriptions and Make drafts screens wait here for the photo computer's news instead of asking for their lists on a timer. */
@ApiTags('Admin: job news')
@Controller('admin/job-news')
@Access('staff')
export class JobNewsController {
  /** Waits until this kind's jobs change after `since`, then says which version they are at. Reads nothing from the database for it. */
  @Get()
  async news(@Query() { kind, since, seconds, quiet }: JobNewsQuery) {
    return {
      success: true,
      version: await waitForJobNews(kind, { since, seconds, quiet: quiet ?? 0 }),
    };
  }
}
