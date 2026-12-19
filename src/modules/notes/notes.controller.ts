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
  UnauthorizedException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access, CurrentUser } from '../auth/access.js';
import type { AppUser } from '../auth/auth.service.js';
import { CreateNoteDto } from './dto/notes.dto.js';
import { NotesService } from './notes.service.js';

/** The signed-in shopper's notes on wishlist products. */
@ApiTags('Notes')
@Controller('notes')
@Access('public')
export class NotesController {
  constructor(private readonly notes: NotesService) {}

  /** `GET /notes?productId=...`: the signed-in user's note on that product (`note` is null when there is none). */
  @Get()
  async getNote(@CurrentUser() user: AppUser | null, @Query('productId') productId?: string) {
    const userId = this.signedIn(user);
    if (!productId) throw new BadRequestException('productId is required.');
    return { success: true, note: await this.notes.getNote(userId, productId) };
  }

  /** `POST /notes`: saves the note; a second one on the same product replaces the first. */
  @Post()
  @HttpCode(200)
  async saveNote(@CurrentUser() user: AppUser | null, @Body() dto: CreateNoteDto) {
    const userId = this.signedIn(user);
    return { success: true, note: await this.notes.saveNote(userId, dto.productId, dto.note) };
  }

  /** `DELETE /notes/:productId`: removes the signed-in user's note on that product. */
  @Delete(':productId')
  @HttpCode(200)
  async deleteNote(@CurrentUser() user: AppUser | null, @Param('productId') productId: string) {
    const userId = this.signedIn(user);
    await this.notes.deleteNote(userId, productId);
    return { success: true };
  }

  /** Notes belong to a signed-in user; the route itself stays public so signed-out visitors get a clear message. */
  private signedIn(user: AppUser | null): string {
    if (!user) throw new UnauthorizedException('Sign in to use notes.');
    return user.id;
  }
}
