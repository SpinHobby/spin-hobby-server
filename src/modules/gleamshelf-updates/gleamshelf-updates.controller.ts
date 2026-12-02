import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeEndpoint, ApiHeader, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AppError, notFound } from '../../common/errors.js';
import { RateLimit } from '../../common/guards/rate-limit.guard.js';
import { Access } from '../auth/access.js';
import { NewKeyDto, NewReleaseDto, TAG } from './dto/updates.dto.js';
import { GleamshelfUpdatesService } from './gleamshelf-updates.service.js';
import { MAX_PART_BYTES, ReleaseFiles } from './release-files.js';
import { PUBLISH_HEADER, PublishKeyGuard, UpdateKeyGuard } from './update-guards.js';

const tagParam = (tag: string) => {
  if (!TAG.test(tag)) throw notFound('Release');
  return tag;
};

/**
 * Updates for the Gleamshelf app on shops' computers (gleamshelf installer/README.md). `latest` is what the app calls; the rest
 * is for us, with the publish key (gleamshelf: `npm run installer:publish`, `npm run installer:key`).
 */
@ApiTags('Gleamshelf updates')
@Access('public')
@Controller('gleamshelf/updates')
export class GleamshelfUpdatesController {
  constructor(
    private readonly updates: GleamshelfUpdatesService,
    private readonly files: ReleaseFiles,
  ) {}

  /** The newest release, with links to its parts that work for an hour; { tag: null } when nothing is published. */
  @Get('latest')
  @ApiBearerAuth()
  @UseGuards(UpdateKeyGuard)
  @RateLimit({ limit: 30, windowMs: 60_000 })
  latest() {
    return this.updates.latest();
  }

  @Post('keys')
  @ApiHeader({ name: PUBLISH_HEADER, required: true })
  @UseGuards(PublishKeyGuard)
  createKey(@Body() dto: NewKeyDto) {
    return this.updates.createKey(dto.shop);
  }

  @Get('keys')
  @ApiHeader({ name: PUBLISH_HEADER, required: true })
  @UseGuards(PublishKeyGuard)
  keys() {
    return this.updates.keys();
  }

  @Delete('keys/:id')
  @ApiHeader({ name: PUBLISH_HEADER, required: true })
  @UseGuards(PublishKeyGuard)
  revokeKey(@Param('id', ParseUUIDPipe) id: string) {
    return this.updates.revokeKey(id);
  }

  @Get('releases')
  @ApiHeader({ name: PUBLISH_HEADER, required: true })
  @UseGuards(PublishKeyGuard)
  releases() {
    return this.updates.releases();
  }

  /** Starts a release: the answer says where to PUT each part. */
  @Post('releases')
  @ApiHeader({ name: PUBLISH_HEADER, required: true })
  @UseGuards(PublishKeyGuard)
  startRelease(@Body() dto: NewReleaseDto) {
    return this.updates.startRelease(dto);
  }

  @Post('releases/:tag/publish')
  @HttpCode(200)
  @ApiHeader({ name: PUBLISH_HEADER, required: true })
  @UseGuards(PublishKeyGuard)
  publish(@Param('tag') tag: string) {
    return this.updates.publish(tagParam(tag));
  }

  @Post('releases/:tag/withdraw')
  @HttpCode(200)
  @ApiHeader({ name: PUBLISH_HEADER, required: true })
  @UseGuards(PublishKeyGuard)
  withdraw(@Param('tag') tag: string) {
    return this.updates.withdraw(tagParam(tag));
  }

  // Local development only (no Supabase): the parts on this computer's disk, behind the same kind of signed link.

  @Get('files/:tag/:part')
  @ApiExcludeEndpoint()
  download(
    @Param('tag') tag: string,
    @Param('part') part: string,
    @Query('expires') expires: string,
    @Query('sig') sig: string,
    @Res() res: Response,
  ) {
    const file = this.files.localFile(`${tag}/${part}`, 'get', expires, sig);
    if (!file) throw notFound('File');
    res.sendFile(file, { headers: { 'Content-Type': 'application/octet-stream' } });
  }

  @Put('files/:tag/:part')
  @ApiExcludeEndpoint()
  async upload(
    @Param('tag') tag: string,
    @Param('part') part: string,
    @Query('expires') expires: string,
    @Query('sig') sig: string,
    @Req() req: Request,
  ) {
    const file = this.files.localFile(`${tag}/${part}`, 'put', expires, sig);
    if (!file) throw notFound('File');
    if (Number(req.headers['content-length'] ?? 0) > MAX_PART_BYTES)
      throw new AppError('A part must be under 50 MB.', 413);
    await this.files.saveLocal(file, req);
    return { saved: true };
  }
}
