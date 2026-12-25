import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { RateLimit } from '../../../common/guards/rate-limit.guard.js';
import { Access } from '../../auth/access.js';
import { ReaderId, ReceiptReaderGuard, ReceiptReadersService } from './receipt-readers.service.js';

/** What the shop's own computer calls to read receipts (scripts/receipt-reader.mjs), with its own token. */
@ApiTags('Receipt reader')
@Controller('receipt-reader')
@Access('public')
export class ReceiptReaderController {
  constructor(private readonly readers: ReceiptReadersService) {}

  /** `{ code, label }`: trades the code from Admin > Audit > Receipts for a token. */
  @Post('pair')
  @HttpCode(200)
  @RateLimit({ limit: 10, windowMs: 60_000 })
  async pair(@Body() body: unknown) {
    return { success: true, ...(await this.readers.pair(body)) };
  }

  @Post('claim')
  @HttpCode(200)
  @UseGuards(ReceiptReaderGuard)
  @ApiBearerAuth()
  async claim(@ReaderId() reader: string) {
    return { success: true, job: await this.readers.claim(reader) };
  }

  /** The file of the receipt this computer is reading now. */
  @Get('jobs/:id/file')
  @UseGuards(ReceiptReaderGuard)
  @ApiBearerAuth()
  async file(
    @ReaderId() reader: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const file = await this.readers.file(reader, id);
    res.setHeader('Cache-Control', 'private, no-store');
    return new StreamableFile(file.body, { type: file.mimeType, length: file.bytes });
  }

  /** `{ model, pages, textLayer, transcript, values }`: checked before anything is filled in (reading.ts). */
  @Post('jobs/:id/result')
  @HttpCode(200)
  @UseGuards(ReceiptReaderGuard)
  @ApiBearerAuth()
  async result(
    @ReaderId() reader: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ) {
    await this.readers.result(reader, id, body);
    return { success: true };
  }

  /** `{ error }`: it could not read this one. */
  @Post('jobs/:id/fail')
  @HttpCode(200)
  @UseGuards(ReceiptReaderGuard)
  @ApiBearerAuth()
  async fail(
    @ReaderId() reader: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ) {
    await this.readers.fail(reader, id, body);
    return { success: true };
  }
}
