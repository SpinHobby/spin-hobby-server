import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UseInterceptors,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access, CurrentUser } from '../../auth/access.js';
import type { AppUser } from '../../auth/auth.service.js';
import { WakesWorker } from '../imports/wake.interceptors.js';
import { ModelJobsService } from './model-jobs.service.js';

/**
 * 3D models of products made by the photo computer: staff start a job on a product, look at the photos it found, choose photos and an
 * engine; the made model becomes the product's model, hidden, when the product has none or a hidden one, and `use` puts it on the product
 * otherwise (or shows it).
 */
@ApiTags('Admin: 3D model jobs')
@UseInterceptors(WakesWorker)
@Controller('admin')
@Access('staff')
export class AdminModelJobsController {
  constructor(private readonly jobs: ModelJobsService) {}

  /**
   * Queues a job for the product, or returns the one already working; a finished job of the product is replaced. Optional body
   * `{ page?: string | null }`: the product's page (a public https address), from which the photo computer takes the photos without
   * searching; refused (409) while a job of the product is working.
   */
  @Post('products/:id/model-job')
  @HttpCode(200)
  async start(@CurrentUser() admin: AppUser, @Param('id') itemId: string, @Body() body: unknown) {
    return { success: true, job: await this.jobs.start(admin.id, itemId, body) };
  }

  /** The product's job; null when there has never been one. */
  @Get('products/:id/model-job')
  async get(@Param('id') itemId: string) {
    return { success: true, job: await this.jobs.forProduct(itemId) };
  }

  /** Makes the model: `{ photoIds, engine, heightMm?, confirmed? }`, only once the photo computer found enough photos. */
  @Post('model-jobs/:jobId/generate')
  @HttpCode(200)
  async generate(
    @CurrentUser() admin: AppUser,
    @Param('jobId', ParseUUIDPipe) jobId: string,
    @Body() body: unknown,
  ) {
    return { success: true, job: await this.jobs.generate(admin.id, jobId, body) };
  }

  @Post('model-jobs/:jobId/cancel')
  @HttpCode(200)
  async cancel(@CurrentUser() admin: AppUser, @Param('jobId', ParseUUIDPipe) jobId: string) {
    return { success: true, job: await this.jobs.cancel(admin.id, jobId) };
  }

  /**
   * `{ hidden?: boolean }` (default false): a made job's model becomes the product's model, replacing whatever is there ("Show on the
   * website"). Only from `made`.
   */
  @Post('model-jobs/:jobId/use')
  @HttpCode(200)
  async use(
    @CurrentUser() admin: AppUser,
    @Param('jobId', ParseUUIDPipe) jobId: string,
    @Body() body: unknown,
  ) {
    return { success: true, job: await this.jobs.use(admin.id, jobId, body) };
  }

  /** A failed job back in the queue: to look again, or to make again when it failed while making. */
  @Post('model-jobs/:jobId/retry')
  @HttpCode(200)
  async retry(@CurrentUser() admin: AppUser, @Param('jobId', ParseUUIDPipe) jobId: string) {
    return { success: true, job: await this.jobs.retry(admin.id, jobId) };
  }
}
