import { Injectable } from '@nestjs/common';
import { notFound } from '../../common/errors.js';
import { Db } from '../../database/db.service.js';
import type { AddressDto } from './dto/address.dto.js';
import { LOCK_CUSTOMER, publicAddress, type AddressRow } from './profile.service.js';

type SavedAddressRow = AddressRow & { id: string; is_default: boolean };

const COLUMNS =
  'id, first_name, last_name, address1, address2, city, province, postal_code, country, phone, is_default';

const savedAddress = (row: SavedAddressRow) => ({
  id: row.id,
  ...publicAddress(row),
  isDefault: row.is_default,
});

/** The values of $2 to $10 in the queries that write an address ($1 is the customer). */
const valuesOf = ({ firstName, lastName, phone, address: a }: AddressDto) => [
  firstName,
  lastName,
  a.address1,
  a.address2,
  a.city,
  a.province,
  a.postalCode,
  a.country,
  phone ?? null,
];

/**
 * A signed-in customer's saved addresses (Account > Addresses). One of them is the default, which checkout fills in
 * (ProfileService reads and replaces that one). Every query names the customer, so someone else's address is "not found".
 */
@Injectable()
export class AccountAddressesService {
  constructor(private readonly db: Db) {}

  /** The default first, then newest first. */
  async list(userId: string) {
    const rows = await this.db.many<SavedAddressRow>(
      `select ${COLUMNS} from public.customer_addresses
        where user_id = $1 order by is_default desc, created_at desc, id`,
      [userId],
    );
    return rows.map(savedAddress);
  }

  /** Adds an address. It becomes the default when the customer has none. */
  add(userId: string, dto: AddressDto) {
    return this.db.transaction(async (tx) => {
      await this.db.exec(LOCK_CUSTOMER, [userId], tx);
      const [row] = await this.db.many<SavedAddressRow>(
        `insert into public.customer_addresses
           (user_id, first_name, last_name, address1, address2, city, province, postal_code, country, phone, is_default)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
                 not exists (select 1 from public.customer_addresses where user_id = $1 and is_default))
         returning ${COLUMNS}`,
        [userId, ...valuesOf(dto)],
        tx,
      );
      return savedAddress(row);
    });
  }

  /** Replaces what an address says; whether it is the default stays as it was. */
  async replace(userId: string, id: string, dto: AddressDto) {
    const row = await this.db.one<SavedAddressRow>(
      `update public.customer_addresses
          set first_name = $2, last_name = $3, address1 = $4, address2 = $5, city = $6, province = $7,
              postal_code = $8, country = $9, phone = $10
        where user_id = $1 and id = $11
        returning ${COLUMNS}`,
      [userId, ...valuesOf(dto), id],
    );
    if (!row) throw notFound('Address');
    return savedAddress(row);
  }

  /** Deletes an address. When it was the default, the newest one left takes its place. */
  async remove(userId: string, id: string) {
    await this.db.transaction(async (tx) => {
      await this.db.exec(LOCK_CUSTOMER, [userId], tx);
      const removed = await this.db.one<{ is_default: boolean }>(
        'delete from public.customer_addresses where user_id = $1 and id = $2 returning is_default',
        [userId, id],
        tx,
      );
      if (!removed) throw notFound('Address');
      if (removed.is_default)
        await this.db.exec(
          `update public.customer_addresses set is_default = true
            where id = (select id from public.customer_addresses
                         where user_id = $1 order by created_at desc, id limit 1)`,
          [userId],
          tx,
        );
    });
  }

  /** Makes one address the default, and no other. */
  makeDefault(userId: string, id: string) {
    return this.db.transaction(async (tx) => {
      await this.db.exec(LOCK_CUSTOMER, [userId], tx);
      // first, because the database never holds two; undone with the transaction when the address turns out not to be theirs
      await this.db.exec(
        'update public.customer_addresses set is_default = false where user_id = $1 and is_default',
        [userId],
        tx,
      );
      const row = await this.db.one<SavedAddressRow>(
        `update public.customer_addresses set is_default = true
          where user_id = $1 and id = $2 returning ${COLUMNS}`,
        [userId, id],
        tx,
      );
      if (!row) throw notFound('Address');
      return savedAddress(row);
    });
  }
}
