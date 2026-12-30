import { Text } from '../../../common/validation/decorators.js';

/** `POST /notes`: one new note on a product. */
export class CreateNoteDto {
  /** The product the note is about: its `id` in catalog responses, as for `POST /wishlist`. */
  @Text('productId', 120)
  productId!: string;

  /** The note itself (300 characters at most). */
  @Text('note', 300)
  note!: string;
}
