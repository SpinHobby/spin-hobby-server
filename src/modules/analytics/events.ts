import { ACCEPTED_EVENTS, type AnalyticsEvent } from './analytics.service.js';

const text = (v: unknown, max: number) =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;

/**
 * The events of one batch the server knows. A name it does not know is dropped on its own: a newer website talking to an older
 * server (or the other way round) must not cost the batch its add-to-cart and checkout counts.
 */
export function parseEvents(list: unknown[]): { name: AnalyticsEvent; productId: string | null }[] {
  const events: { name: AnalyticsEvent; productId: string | null }[] = [];
  for (const e of list) {
    const name = (e as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || !ACCEPTED_EVENTS.includes(name)) continue;
    events.push({
      name: name as AnalyticsEvent,
      productId: text((e as { productId?: unknown }).productId, 120),
    });
  }
  return events;
}
