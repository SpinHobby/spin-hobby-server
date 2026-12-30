import { Module } from '@nestjs/common';
import { NotesController } from './notes.controller.js';
import { NotesService } from './notes.service.js';

/** A signed-in shopper's private notes on the products in their wishlist. */
@Module({
  controllers: [NotesController],
  providers: [NotesService],
})
export class NotesModule {}
