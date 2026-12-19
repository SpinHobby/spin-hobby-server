import { BadRequestException, Injectable } from '@nestjs/common';
import { Db } from '../../database/db.service.js';

export interface Note {
  id: string;
  productId: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

const COLUMNS = `id, product_id as "productId", body, created_at as "createdAt", updated_at as "updatedAt"`;

/** A signed-in shopper's private notes on products: one note per user per product. */
@Injectable()
export class NotesService {
  constructor(private readonly db: Db) {}

  /** The user's note on one product, or null when there is none. */
  getNote(userId: string, productId: string): Promise<Note | null> {
    return this.db.one<Note>(
      `select ${COLUMNS} from public.notes where user_id = $1 and product_id = $2`,
      [userId, productId],
    );
  }

  /** Adds the note, or replaces the text when the user already has one on this product. */
  async saveNote(userId: string, productId: string, body: string): Promise<Note> {
    const text = body.trim();
    if (!text) throw new BadRequestException('Write something in the note first.');
    const note = await this.db.one<Note>(
      `insert into public.notes (user_id, product_id, body)
       values ($1, $2, $3)
       on conflict (user_id, product_id)
       do update set body = excluded.body, updated_at = now()
       returning ${COLUMNS}`,
      [userId, productId, text],
    );
    if (!note) throw new Error('The note could not be saved.');
    return note;
  }

  /** Removes the user's note on one product (nothing happens when there is none). */
  async deleteNote(userId: string, productId: string): Promise<void> {
    await this.db.exec('delete from public.notes where user_id = $1 and product_id = $2', [
      userId,
      productId,
    ]);
  }
}
