import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access, CurrentUser } from '../auth/access.js';
import type { AppUser } from '../auth/auth.service.js';
import { CreateNoteDto } from './dto/notes.dto.js';
import { NotesService } from './notes.service.js';

/** The signed-in shopper's own notes on wishlist products. Nobody else, staff included, can read them here. */
@ApiTags('Notes')
@Controller('notes')
@Access('user')
export class NotesController {
  constructor(private readonly notes: NotesService) {}

  /** `GET /notes?productId=...`: the signed-in user's note on that product (`note` is null when there is none). */
  @Get()
  async getNote(@CurrentUser() user: AppUser, @Query('productId') productId?: string) {
    if (!productId || typeof productId !== 'string')
      throw new BadRequestException('productId is required.');
    return { success: true, note: await this.notes.getNote(user.id, productId) };
  }

  /** `POST /notes`: saves the note; a second one on the same product replaces the first. */
  @Post()
  @HttpCode(200)
  async saveNote(@CurrentUser() user: AppUser, @Body() dto: CreateNoteDto) {
    return { success: true, note: await this.notes.saveNote(user.id, dto.productId, dto.note) };
  }

  /** `DELETE /notes/:productId`: removes the signed-in user's note on that product. */
  @Delete(':productId')
  @HttpCode(200)
  async deleteNote(@CurrentUser() user: AppUser, @Param('productId') productId: string) {
    await this.notes.deleteNote(user.id, productId);
    return { success: true };
  }
}
