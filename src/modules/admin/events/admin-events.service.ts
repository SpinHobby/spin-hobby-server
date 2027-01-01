import { Injectable } from '@nestjs/common';
import { AppError, notFound } from '../../../common/errors.js';
import { Db } from '../../../database/db.service.js';
import type { StoreEventRow } from '../../../database/rows.js';
import { AdminLog } from '../admin-log.service.js';
import type { EventDto } from './dto/event.dto.js';

/** Conventions and pop-up events: the ones shoppers read about once confirmed (GET /events), and what banner ads can wait for. */
@Injectable()
export class AdminEventsService {
  constructor(
    private readonly db: Db,
    private readonly log: AdminLog,
  ) {}

  list() {
    return this.db.many<StoreEventRow>(
      'select * from public.store_events order by sort_order, created_at',
    );
  }

  private values(dto: EventDto) {
    if (dto.startDate && dto.endDate && dto.endDate < dto.startDate)
      throw new AppError('End date must be on or after the start date.');
    return [
      dto.name,
      dto.city,
      dto.startDate,
      dto.endDate,
      dto.boothInfo,
      dto.isVisible,
      dto.sortOrder,
      dto.isConfirmed ?? null,
      dto.venue || null,
      dto.link ?? null,
    ];
  }

  async create(adminId: string, dto: EventDto) {
    const event = await this.db.one<StoreEventRow>(
      `insert into public.store_events (name, city, start_date, end_date, booth_info, is_visible, sort_order, is_confirmed, venue, link)
       values ($1, $2, $3, $4, $5, $6, $7, coalesce($8, false), $9, $10) returning *`,
      this.values(dto),
    );
    await this.log.write(adminId, 'event.created', event!.id, { name: dto.name });
    return event;
  }

  /**
   * Replaces every field of the event (a field left out becomes blank), except that `isConfirmed`, `venue` and `link` left out keep
   * what they had: an older website does not know them and must not erase them.
   */
  async replace(adminId: string, id: string, dto: EventDto) {
    const event = await this.db.one<StoreEventRow>(
      `update public.store_events set name = $2, city = $3, start_date = $4, end_date = $5, booth_info = $6, is_visible = $7, sort_order = $8,
              is_confirmed = coalesce($9, is_confirmed),
              venue = case when $12::boolean then $10 else venue end,
              link = case when $13::boolean then $11 else link end
        where id = $1 returning *`,
      [id, ...this.values(dto), dto.venue !== undefined, dto.link !== undefined],
    );
    if (!event) throw notFound('Event');
    await this.log.write(adminId, 'event.updated', id, { name: dto.name });
    return event;
  }

  async remove(adminId: string, id: string) {
    await this.db.exec('delete from public.store_events where id = $1', [id]);
    await this.log.write(adminId, 'event.deleted', id);
  }
}
