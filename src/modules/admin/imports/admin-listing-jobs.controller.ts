import { ChangesDrafts, WakesWorker } from './wake.interceptors.js';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Access, CurrentUser } from '../../auth/access.js';
import type { AppUser } from '../../auth/auth.service.js';
import type { Upload } from '../../cashier/cashier.service.js';
import { DraftAgainDto, UploadListingsDto } from './dto/imports.dto.js';
import { ListingJobsService } from './listing-jobs.service.js';

/** New listings from photos: upload photos of products that are not in the shop yet, and a photo computer makes a draft listing of each for the Imports inbox. */
@ApiTags('Admin: new listings from photos')
@UseInterceptors(WakesWorker)
@Controller('admin/listing-jobs')
@Access('staff')
export class AdminListingJobsController {
  constructor(private readonly jobs: ListingJobsService) {}

  /** Sends the photos to the photo computer. Photos are WebP, JPEG or PNG, up to 5 MB each, at most 40 at a time. */
  @Post()
  @HttpCode(200)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FilesInterceptor('photos', 40, { limits: { fileSize: 5 * 1024 * 1024 } }))
  async upload(
    @CurrentUser() admin: AppUser,
    @UploadedFiles() files: Upload[] | undefined,
    @Body() dto: UploadListingsDto,
  ) {
    return { success: true, ...(await this.jobs.createBatch(admin.id, files ?? [], dto.options)) };
  }

  /**
   * Makes a draft again: with base photos of the figure (a window box whose maker's photos were not found; up to 4, 5 MB each), or with
   * `fullDraft: true` and no photos, the whole draft of a product the shop already lists.
   */
  @Post('drafts/:importId')
  @UseInterceptors(ChangesDrafts)
  @HttpCode(200)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FilesInterceptor('photos', 4, { limits: { fileSize: 5 * 1024 * 1024 } }))
  async tryDraftAgain(
    @CurrentUser() admin: AppUser,
    @Param('importId', ParseUUIDPipe) importId: string,
    @UploadedFiles() files: Upload[] | undefined,
    @Body() dto: DraftAgainDto,
  ) {
    return {
      success: true,
      ...(await this.jobs.tryDraftAgain(admin.id, importId, files ?? [], dto.fullDraft)),
    };
  }

  /** Recent photos with how far each has got, and whether a photo computer that can write listings is connected. */
  @Get()
  async list() {
    return { success: true, ...(await this.jobs.list()) };
  }

  /** The photo computers alone, as in the list: for a screen that shows which are connected and none of the jobs. */
  @Get('workers')
  async workers() {
    return { success: true, workers: await this.jobs.workers() };
  }

  /**
   * "Try search now": asks the photo computers resting because web search stopped answering to test it at once. A waiting photo computer is
   * woken (WakesWorker) so it asks within seconds; `asked` is how many photo computers were asked. If search is still down, they say so again.
   */
  @Post('retry-search')
  @HttpCode(200)
  async retrySearch(@CurrentUser() admin: AppUser) {
    return { success: true, ...(await this.jobs.requestSearchRetry(admin.id)) };
  }

  /** Takes a photo that has not started out of the queue. */
  @Post(':id/cancel')
  @UseInterceptors(ChangesDrafts)
  @HttpCode(200)
  async cancel(@CurrentUser() admin: AppUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.jobs.cancel(admin.id, id);
    return { success: true };
  }

  /** Puts a failed photo back in the queue. */
  @Post(':id/retry')
  @UseInterceptors(ChangesDrafts)
  @HttpCode(200)
  async retry(@CurrentUser() admin: AppUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.jobs.retry(admin.id, id);
    return { success: true };
  }
}
