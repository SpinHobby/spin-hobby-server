/**
 * The pure part of the character data health report: it turns plain product rows into the counts the owner reads to decide whether a
 * "faces" row on the home page can be built. No database here, so it can be tested alone.
 */

export interface HealthRow {
  character: string | null;
  series: string | null;
  /** True when the product can be bought now: price above 0, at least one photo, in stock (status in or low). */
  buyable: boolean;
  /** True when the product's FIRST photo has a row in photo_focus. */
  firstPhotoHasFocus: boolean;
  /** The Monday (in the shop's time zone) of the week the product was created, as YYYY-MM-DD. */
  weekStart: string;
  /** The product's created time cut to the minute, as text; products with the same text were added in the same minute. */
  createdMinute: string;
}

export interface CharacterHealth {
  name: string;
  key: string;
  series: string | null;
  inStock: number;
  total: number;
  hasFacePoint: boolean;
  spellings?: string[];
}

export interface WeekCount {
  weekStart: string;
  count: number;
  largestSameMinuteBatch: number;
}

export interface CharacterHealthReport {
  totalBuyable: number;
  withCharacter: number;
  withSeries: number;
  characters: CharacterHealth[];
  charactersReady: number;
  addedPerWeek: WeekCount[];
  characterSuggestions: string[];
}

export const MAX_CHARACTERS = 200;
export const MAX_SUGGESTIONS = 500;
export const WEEKS = 8;
/** A character needs this many pieces in stock (and a face point) to count as ready. */
export const READY_MIN_IN_STOCK = 2;

/** The form two spellings are compared by: trimmed, lower-cased, runs of spaces collapsed. Empty text is null. */
export function characterKey(value: string | null | undefined): string | null {
  const key = (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  return key || null;
}

const clean = (value: string | null | undefined) => (value ?? '').trim().replace(/\s+/g, ' ');

/** The value seen most often; a tie goes to the one that sorts first, so the answer never changes between runs. */
function mostCommon(values: string[]): string | null {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: string | null = null;
  let bestCount = 0;
  for (const [v, n] of counts) {
    if (n > bestCount || (n === bestCount && best !== null && v < best)) {
      best = v;
      bestCount = n;
    }
  }
  return best;
}

/** The Monday dates of the last `weeks` weeks, oldest first, ending with `currentWeekStart` (YYYY-MM-DD). */
export function weekStarts(currentWeekStart: string, weeks = WEEKS): string[] {
  const end = Date.parse(`${currentWeekStart}T00:00:00Z`);
  const out: string[] = [];
  for (let i = weeks - 1; i >= 0; i -= 1)
    out.push(new Date(end - i * 7 * 86_400_000).toISOString().slice(0, 10));
  return out;
}

export function buildCharacterHealth(
  rows: HealthRow[],
  currentWeekStart: string,
): CharacterHealthReport {
  const buyableRows = rows.filter((r) => r.buyable);

  type Group = {
    spellings: string[];
    series: string[];
    inStock: number;
    total: number;
    face: boolean;
  };
  const groups = new Map<string, Group>();
  for (const r of rows) {
    const key = characterKey(r.character);
    if (!key) continue;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { spellings: [], series: [], inStock: 0, total: 0, face: false }));
    g.spellings.push(clean(r.character));
    const series = clean(r.series);
    if (series) g.series.push(series);
    g.total += 1;
    if (r.buyable) {
      g.inStock += 1;
      if (r.firstPhotoHasFocus) g.face = true;
    }
  }

  const all: CharacterHealth[] = [...groups].map(([key, g]) => {
    const distinct = [...new Set(g.spellings)].sort();
    const entry: CharacterHealth = {
      name: mostCommon(g.spellings) ?? key,
      key,
      series: mostCommon(g.series),
      inStock: g.inStock,
      total: g.total,
      hasFacePoint: g.face,
    };
    if (distinct.length > 1) entry.spellings = distinct;
    return entry;
  });
  all.sort((a, b) => b.inStock - a.inStock || b.total - a.total || (a.key < b.key ? -1 : 1));

  const weeks = weekStarts(currentWeekStart);
  const perWeek = new Map(weeks.map((w) => [w, new Map<string, number>()]));
  for (const r of buyableRows) perWeek.get(r.weekStart)?.set(r.createdMinute, 0);
  for (const r of buyableRows) {
    const minutes = perWeek.get(r.weekStart);
    if (minutes) minutes.set(r.createdMinute, (minutes.get(r.createdMinute) ?? 0) + 1);
  }
  const addedPerWeek = weeks.map((weekStart) => {
    const minutes = [...(perWeek.get(weekStart)?.values() ?? [])];
    return {
      weekStart,
      count: minutes.reduce((a, b) => a + b, 0),
      largestSameMinuteBatch: minutes.reduce((a, b) => Math.max(a, b), 0),
    };
  });

  const spellingCounts = new Map<string, number>();
  for (const r of rows) {
    const c = clean(r.character);
    if (c) spellingCounts.set(c, (spellingCounts.get(c) ?? 0) + 1);
  }
  const characterSuggestions = [...spellingCounts]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, MAX_SUGGESTIONS)
    .map(([name]) => name);

  return {
    totalBuyable: buyableRows.length,
    withCharacter: buyableRows.filter((r) => characterKey(r.character)).length,
    withSeries: buyableRows.filter((r) => characterKey(r.series)).length,
    characters: all.slice(0, MAX_CHARACTERS),
    charactersReady: all.filter((c) => c.inStock >= READY_MIN_IN_STOCK && c.hasFacePoint).length,
    addedPerWeek,
    characterSuggestions,
  };
}
