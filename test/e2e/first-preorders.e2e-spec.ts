import type { PGlite } from '@electric-sql/pglite';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FollowService } from '../../src/modules/reminders/follow.service.js';
import { createApp, createDatabase, mockFetch, seedProduct } from '../support/harness.js';

let pglite: PGlite;
let app: INestApplication;

beforeAll(async () => {
  Object.assign(process.env, { RESEND_API_KEY: 're_test', FROM_EMAIL: 'shop@spinhobby.com' });
  const db = await createDatabase();
  pglite = db.pglite;
  app = await createApp(db.driver);
});

afterAll(async () => {
  await app?.close();
  await pglite?.close();
});

describe('a shop that never had a pre-order', () => {
  it('tells followers about its very first one, once', async () => {
    await seedProduct(pglite, {
      id: 'ELF1',
      name: 'Frieren Keychain',
      category: 'Goods',
      priceCents: 1500,
      stock: 3,
      series: 'Frieren',
    });
    const follows = app.get(FollowService);
    await follows.follow('fan@example.com', 'series', 'Frieren', null);
    await follows.follow('weekly@example.com', 'all', '', null);
    const mail = mockFetch({ 'api.resend.com': () => ({ id: 'mail' }) });
    try {
      expect(await follows.announceDue()).toBe(0); // nothing to announce yet
      await seedProduct(pglite, {
        id: 'ELF2',
        name: 'Frieren 1/7 Scale Figure',
        category: 'Scale Figures',
        priceCents: 21900,
        availability: 'preorder',
        orderBy: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        series: 'Frieren',
      });
      expect(await follows.announceDue()).toBe(1);
      expect(await follows.announceDue()).toBe(0);
      expect(mail.calls.map((c) => [c.body.to[0], c.body.subject])).toEqual([
        ['fan@example.com', 'New pre-order: Frieren 1/7 Scale Figure'],
      ]);
      // the weekly digest lists that one product and nothing else
      expect(await follows.digestDue(new Date(Date.now() + 8 * 86_400_000))).toBe(1);
      expect(mail.calls[1].body.subject).toBe(
        'New pre-order at Spin Hobby: Frieren 1/7 Scale Figure',
      );
    } finally {
      mail.restore();
    }
  });
});
