import { Injectable } from '@nestjs/common';
import { AppError, notFound } from '../../../common/errors.js';
import { Db } from '../../../database/db.service.js';
import type { BoothPhotoRow } from '../../../database/rows.js';
import { AdminLog } from '../admin-log.service.js';
import { sentFields } from '../dto/defined-fields.js';
import type { CreateBoothPhotoDto, UpdateBoothPhotoDto } from './dto/booth-photo.dto.js';

export const MAX_BOOTH_PHOTOS = 24;

const COLUMN: Record<string, string> = {
  caption: 'caption',
  eventName: 'event_name',
  isVisible: 'is_visible',
  sortOrder: 'sort_order',
};

/** Photos of the shop's table at conventions: the owner adds, orders and hides them; the public page shows the visible ones. */
@Injectable()
export class BoothPhotosService {
  constructor(
    private readonly db: Db,
    private readonly log: AdminLog,
  ) {}

  list() {
    return this.db.many<BoothPhotoRow>(
      'select * from public.booth_photos order by sort_order, created_at',
    );
  }

  /** What the public page shows: the visible photos in the owner's order. */
  async visible() {
    const rows = await this.db.many<BoothPhotoRow>(
      'select * from public.booth_photos where is_visible order by sort_order, created_at',
    );
    return rows.map((row) => ({
      id: row.id,
      imageUrl: row.image_url,
      caption: row.caption,
      eventName: row.event_name,
    }));
  }

  async create(adminId: string, dto: CreateBoothPhotoDto) {
    // one statement, so two requests at once cannot both pass the limit
    const photo = await this.db.one<BoothPhotoRow>(
      `insert into public.booth_photos (image_url, caption, event_name, is_visible, sort_order)
       select $1, $2, $3, $4, coalesce(max(sort_order) + 1, 0) from public.booth_photos
       having count(*) < $5 returning *`,
      [dto.imageUrl, dto.caption, dto.eventName, dto.isVisible, MAX_BOOTH_PHOTOS],
    );
    if (!photo)
      throw new AppError(
        `You have ${MAX_BOOTH_PHOTOS} photos. That is the most the page can show. Delete one to add another.`,
      );
    await this.log.write(adminId, 'booth_photo.created', photo.id);
    return photo;
  }

  /** Updates only the fields that were sent. With nothing to change, returns the photo as it is. */
  async update(adminId: string, id: string, dto: UpdateBoothPhotoDto) {
    const changes = Object.fromEntries(
      Object.entries(sentFields(dto)).map(([key, value]) => [COLUMN[key], value]),
    );
    const columns = Object.keys(changes);
    const photo = columns.length
      ? await this.db.one<BoothPhotoRow>(
          `update public.booth_photos set ${columns.map((c, i) => `${c} = $${i + 2}`).join(', ')} where id = $1 returning *`,
          [id, ...columns.map((c) => changes[c])],
        )
      : await this.db.one<BoothPhotoRow>('select * from public.booth_photos where id = $1', [id]);
    if (!photo) throw notFound('Photo');
    await this.log.write(adminId, 'booth_photo.updated', id, changes);
    return photo;
  }

  async remove(adminId: string, id: string) {
    const gone = await this.db.one<BoothPhotoRow>(
      'delete from public.booth_photos where id = $1 returning *',
      [id],
    );
    if (!gone) throw notFound('Photo');
    await this.log.write(adminId, 'booth_photo.deleted', id);
  }
}
