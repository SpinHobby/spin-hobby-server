import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Logger,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AppError } from '../../../common/errors.js';
import { SkipRateLimit } from '../../../common/guards/rate-limit.guard.js';
import { jsonBody, stringValue } from '../../../common/validation/rules.js';
import { Access, CurrentUser } from '../../auth/access.js';
import type { AppUser } from '../../auth/auth.service.js';
import { ReceiptReadersService } from './receipt-readers.service.js';
import { day } from './receipt-values.js';
import { ReceiptsExportService } from './receipts-export.service.js';
import { ReceiptsService } from './receipts.service.js';

const Id = () => Param('id', new ParseUUIDPipe());
const logger = new Logger('Receipts');
/** A file that stops halfway is a failed download in the browser. Nest would end it as if it were complete. */
function whole(file: StreamableFile) {
  const usual = file.errorHandler;
  return file.setErrorHandler((error, res) => {
    logger.warn(`A download stopped: ${error.message}`);
    if (res.headersSent) (res as unknown as Response).destroy();
    else usual(error, res);
  });
}

/** The version of the entry the person was looking at. */
const versionOf = (body: unknown) => {
  const { version } = jsonBody(body);
  if (!Number.isInteger(version)) throw new AppError('version is required.');
  return version as number;
};
const attachment = (name: string) =>
  `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`;

/**
 * Admin > Audit > Receipts. Looking and downloading is for everyone who may open Audit (the accountant too); changing is for owners and
 * the staff they allowed. Nothing here deletes a receipt or its file.
 */
@ApiTags('Admin: receipts')
@Controller('admin/audit/receipts')
@Access('auditor')
export class ReceiptsController {
  constructor(
    private readonly receipts: ReceiptsService,
    private readonly exports: ReceiptsExportService,
    private readonly readers: ReceiptReadersService,
  ) {}

  /** Entries of a year (`year`: 2026, `undated` or `all`), filtered by `view`, `category` and `q`, with counts and sums. */
  @Get()
  async list(@Query() query: Record<string, unknown>) {
    return { success: true, ...(await this.receipts.list(query)) };
  }

  /** Categories, GST settings, years, and the computers that read receipts. */
  @Get('setup')
  async setup() {
    const [setup, readers] = await Promise.all([this.receipts.setup(), this.readers.list()]);
    return { success: true, ...setup, readers };
  }

  /** The workbook for the accountant. */
  @Get('export.xlsx')
  async workbook(
    @CurrentUser() user: AppUser,
    @Query('year') year: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { bytes, name } = await this.exports.workbook(user, year);
    res.setHeader('Cache-Control', 'private, no-store');
    return new StreamableFile(bytes, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: attachment(name),
    });
  }

  /** The workbook and every receipt, as one .zip. */
  @Get('export.zip')
  async package(
    @CurrentUser() user: AppUser,
    @Query('year') year: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { stream, name } = await this.exports.package(user, year);
    res.setHeader('Cache-Control', 'private, no-store');
    return whole(
      new StreamableFile(stream, { type: 'application/zip', disposition: attachment(name) }),
    );
  }

  /** `{ registered, from, method }`: how the shop deals with GST. Owner only. */
  @Put('settings')
  @Access('owner')
  async settings(@CurrentUser() owner: AppUser, @Body() body: unknown) {
    const { registered, from, method } = jsonBody(body);
    if (typeof registered !== 'boolean' || (method !== 'regular' && method !== 'quick'))
      throw new AppError('Say if the shop is registered for GST, and which method it uses.');
    const gst = { registered, from: from ? day(from) : null, method } as const;
    return { success: true, gst: await this.receipts.saveSettings(owner, gst) };
  }

  /** A one-time code to connect a computer that reads receipts. Owner only. */
  @Post('readers/code')
  @HttpCode(200)
  @Access('owner')
  async readerCode(@CurrentUser() owner: AppUser) {
    return { success: true, ...(await this.readers.startPairing(owner.id)) };
  }

  @Delete('readers/:id')
  @Access('owner')
  async disconnect(@CurrentUser() owner: AppUser, @Id() id: string) {
    await this.readers.disconnect(owner.id, id);
    return { success: true };
  }

  /** Looks through the Drive folder: `{ added, copies, refused, left }`. While `left` is not 0, call it again. */
  @Post('look')
  @HttpCode(200)
  @Access('bookkeeper')
  @SkipRateLimit() // called again and again until a first big folder is taken in
  async look(@CurrentUser() user: AppUser) {
    return { success: true, ...(await this.receipts.look(user)) };
  }

  @Get(':id')
  async get(@Id() id: string) {
    return { success: true, receipt: await this.receipts.get(id) };
  }

  /** The original file, from Google Drive, if it is still the one that was added. Logged as viewed. */
  @Get(':id/file')
  async file(
    @CurrentUser() user: AppUser,
    @Id() id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const file = await this.receipts.file(user, id);
    res.setHeader('Cache-Control', 'private, no-store');
    return whole(
      new StreamableFile(file.body, {
        type: file.mimeType,
        length: file.bytes,
        disposition: `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      }),
    );
  }

  /** Changes values: `{ version, vendor?, receiptDate?, totalCents?, ... }`; null empties one. */
  @Patch(':id')
  @Access('bookkeeper')
  async update(@CurrentUser() user: AppUser, @Id() id: string, @Body() body: unknown) {
    return { success: true, receipt: await this.receipts.update(user, id, body) };
  }

  /** `{ version }`: a person checked it; it counts from now on. */
  @Post(':id/confirm')
  @HttpCode(200)
  @Access('bookkeeper')
  async confirm(@CurrentUser() user: AppUser, @Id() id: string, @Body() body: unknown) {
    return { success: true, receipt: await this.receipts.confirm(user, id, versionOf(body)) };
  }

  /** `{ version, reason }`: not counted, but kept. */
  @Post(':id/exclude')
  @HttpCode(200)
  @Access('bookkeeper')
  async exclude(@CurrentUser() user: AppUser, @Id() id: string, @Body() body: unknown) {
    const reason = stringValue(jsonBody(body).reason, 'A reason', 300);
    const receipt = await this.receipts.exclude(user, id, versionOf(body), reason);
    return { success: true, receipt };
  }

  @Post(':id/reopen')
  @HttpCode(200)
  @Access('bookkeeper')
  async reopen(@CurrentUser() user: AppUser, @Id() id: string, @Body() body: unknown) {
    return { success: true, receipt: await this.receipts.reopen(user, id, versionOf(body)) };
  }

  @Post(':id/read-again')
  @HttpCode(200)
  @Access('bookkeeper')
  async readAgain(@CurrentUser() user: AppUser, @Id() id: string, @Body() body: unknown) {
    return { success: true, receipt: await this.receipts.readAgain(user, id, versionOf(body)) };
  }

  /** `{ version }`: the file was changed in Drive, and a person says the new one is right. */
  @Post(':id/accept-file')
  @HttpCode(200)
  @Access('bookkeeper')
  async acceptFile(@CurrentUser() user: AppUser, @Id() id: string, @Body() body: unknown) {
    return { success: true, receipt: await this.receipts.acceptFile(user, id, versionOf(body)) };
  }

  /** `{ version, otherId }`: these two are different purchases. */
  @Post(':id/not-duplicate')
  @HttpCode(200)
  @Access('bookkeeper')
  async notDuplicate(@CurrentUser() user: AppUser, @Id() id: string, @Body() body: unknown) {
    const other = stringValue(jsonBody(body).otherId, 'otherId', 36);
    if (!/^[0-9a-f-]{36}$/i.test(other)) throw new AppError('otherId is not valid.');
    const receipt = await this.receipts.notDuplicate(user, id, other, versionOf(body));
    return { success: true, receipt };
  }

  /** Another entry from the same file (a scan with several receipts). */
  @Post(':id/another')
  @HttpCode(200)
  @Access('bookkeeper')
  async another(@CurrentUser() user: AppUser, @Id() id: string) {
    return { success: true, receipt: await this.receipts.addFromSameFile(user, id) };
  }
}
