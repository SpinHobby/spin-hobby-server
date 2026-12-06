import {
  Body,
  Controller,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { AppError, notFound } from '../../../common/errors.js';
import { Access } from '../../auth/access.js';
import type { Upload } from '../../cashier/cashier.service.js';
import { ClaimJobDto, JobFailDto } from '../imports/dto/imports.dto.js';
import { AppToken, GleamshelfTokenGuard } from '../imports/gleamshelf-token.guard.js';
import { ModelFiles } from './model-files.js';
import { MAX_MODEL_BYTES, MAX_THUMB_BYTES } from './model-job-rules.js';
import { ModelJobsService } from './model-jobs.service.js';

/** What the photo computer calls for 3D model jobs, with its Gleamshelf token (like the listing jobs). */
@ApiTags('Gleamshelf app')
@Controller('gleamshelf/model-jobs')
@Access('public')
export class GleamshelfModelJobsController {
  constructor(
    private readonly jobs: ModelJobsService,
    private readonly files: ModelFiles,
  ) {}

  /** The next job (phase `find` or `make`), or no job. It must say it can make models (`"model3d"` in `features`). */
  @Post('claim')
  @HttpCode(200)
  @UseGuards(GleamshelfTokenGuard)
  @ApiBearerAuth()
  async claim(@AppToken() tokenId: string, @Body() dto: ClaimJobDto) {
    return { success: true, job: await this.jobs.claim(tokenId, dto.features) };
  }

  /** `{ progress, step }`: how far it has got. Each report keeps the job's lease alive. */
  @Post(':id/progress')
  @HttpCode(200)
  @UseGuards(GleamshelfTokenGuard)
  @ApiBearerAuth()
  async progress(
    @AppToken() tokenId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    await this.jobs.progress(tokenId, id, body);
    return { success: true };
  }

  /** A small copy of a photo it found: file `thumb` (JPEG, at most 512 px and 300 KB) and field `photoId`. */
  @Post(':id/thumb')
  @HttpCode(200)
  @UseGuards(GleamshelfTokenGuard)
  @ApiBearerAuth()
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('thumb', { limits: { fileSize: MAX_THUMB_BYTES + 1 } }))
  async thumb(
    @AppToken() tokenId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Upload | undefined,
    @Body() body: unknown,
  ) {
    const photoId = (body as { photoId?: unknown } | null)?.photoId;
    return { success: true, thumbUrl: await this.jobs.thumb(tokenId, id, photoId, file) };
  }

  /** What it found (photos, verdict, engines): the job becomes `found`. */
  @Post(':id/sources')
  @HttpCode(200)
  @UseGuards(GleamshelfTokenGuard)
  @ApiBearerAuth()
  async sources(
    @AppToken() tokenId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    await this.jobs.sources(tokenId, id, body);
    return { success: true };
  }

  /** `{ bytes, sha256 }` of the model file: a signed address to PUT it to (the API never carries it), and its public `url`. */
  @Post(':id/upload')
  @HttpCode(200)
  @UseGuards(GleamshelfTokenGuard)
  @ApiBearerAuth()
  async upload(
    @AppToken() tokenId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    return { success: true, ...(await this.jobs.upload(tokenId, id, body)) };
  }

  /** The made model, once its file is uploaded: the job is `made`; it becomes the product's model, hidden, unless the product shows one. */
  @Post(':id/result')
  @HttpCode(200)
  @UseGuards(GleamshelfTokenGuard)
  @ApiBearerAuth()
  async result(
    @AppToken() tokenId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    await this.jobs.result(tokenId, id, body);
    return { success: true };
  }

  /** It could not do this job: tried again until the third failure. */
  @Post(':id/fail')
  @HttpCode(200)
  @UseGuards(GleamshelfTokenGuard)
  @ApiBearerAuth()
  async fail(
    @AppToken() tokenId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: JobFailDto,
  ) {
    await this.jobs.fail(tokenId, id, dto.error ?? '');
    return { success: true };
  }

  // Local development only (no Supabase): the upload address points here, signed; the file lands in the local upload folder.

  @Put('files/:job/:name')
  @ApiExcludeEndpoint()
  async putFile(
    @Param('job') job: string,
    @Param('name') name: string,
    @Query('expires') expires: string,
    @Query('sig') sig: string,
    @Req() req: Request,
  ) {
    const file = this.files.localFile(`${job}/${name}`, expires, sig);
    // signed, and still the file of a job being made (not cancelled, made, or replaced by another upload since)
    if (!file || !(await this.jobs.takesUpload(job, `${job}/${name}`)))
      throw notFound('Upload address');
    if (Number(req.headers['content-length'] ?? 0) > MAX_MODEL_BYTES)
      throw new AppError('A model file must be at most 30 MB.', 413);
    return { saved: true, bytes: await this.files.saveLocal(file, req) };
  }
}
