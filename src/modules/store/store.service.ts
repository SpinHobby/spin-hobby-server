import { Injectable } from '@nestjs/common';
import { DEFAULT_PHOTO_SIDE, type PhotoSide } from '../../common/photo-side.js';
import { Db, type Queryable } from '../../database/db.service.js';
import type { StoreSettingsRow } from '../../database/rows.js';

@Injectable()
export class StoreService {
  constructor(private readonly db: Db) {}

  async settings(tx?: Queryable): Promise<StoreSettingsRow> {
    const row = await this.db.one<StoreSettingsRow>(
      'select * from public.store_settings where id = true',
      [],
      tx,
    );
    if (!row) throw new Error('store_settings row is missing - run the Supabase migrations.');
    return row;
  }

  /**
   * The longest side the shop keeps product photos at: a limit on what is sent to Square. Until the owner chooses one it is the default,
   * which photos from the photo computer reach; the admin's own uploads are smaller until then (the website decides their size).
   */
  async photoSide(): Promise<PhotoSide> {
    return (await this.settings()).photo_max_side ?? DEFAULT_PHOTO_SIDE;
  }
}
