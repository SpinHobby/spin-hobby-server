/**
 * What an item's own text says about its condition, for Admin > Catalog health. A port of the website's src/seo/condition.js, which
 * decides what Google is told; the patterns must stay the same as there. google-rules.json lists them with example names and expected
 * answers, the same file is in the website (src/seo/google-rules.json), and a test on each side checks its own rules against it.
 */
const BOX = String.raw`(?:outer\s+)?(?:box(?:es)?|packag\w*|case)`;
const HARM = String.raw`(?<!\b(?:no|not|without)\s)(?:damage[ds]?|dent(?:ed|s)?|crush(?:ed)?|torn|tears?|scuff(?:ed|s)?|wear|worn|creas(?:ed|es?))`;
const BOX_DAMAGE = new RegExp(
  String.raw`\b${BOX}\b[^.\n]{0,25}?\b${HARM}\b|\b${HARM}\s+(?:(?:on|to)\s+)?(?:the\s+|its\s+)?${BOX}\b`,
  'gi',
);

type Field = 'condition' | 'boxCondition';

export interface ConditionRule {
  rule: string;
  label: string;
  field: Field;
  /** The values of `field` staff can choose that mean the same as the words in `pattern`. */
  stored: string[];
  pattern: RegExp;
  /** The text the pattern is read on, when not all of it. */
  text?: (fields: string) => string;
}

/** First match wins: the most serious first. */
export const CONDITION_RULES: ConditionRule[] = [
  {
    rule: 'junk or damaged',
    label: 'Junk / damaged',
    field: 'condition',
    stored: ['damaged'],
    pattern:
      /\bjunk\b|(?<!\b(no|not|without)\s(\w+\s(or|and)\s)?)\bdamaged?\b|\bbroken\b|\bdefect(ive|s)?\b|\bmissing (a |some )?(part|piece|accessor)/i,
    // damage to the box alone is the next rule's, so the piece itself is not called damaged
    text: (fields) => fields.replace(BOX_DAMAGE, ' '),
  },
  {
    rule: 'box damaged',
    label: 'Box damaged',
    field: 'boxCondition',
    stored: ['damaged'],
    pattern: new RegExp(BOX_DAMAGE.source, 'i'),
  },
  {
    rule: 'used',
    label: 'Used',
    field: 'condition',
    stored: ['used', 'like_new'],
    pattern:
      /\bpre[\s-]?(owned|loved)\b|\bsecond[\s-]?hand\b|\blike[\s-]new\b|中古|\bdisplayed\b|\bused\s+(for|as|in|on)\s+(a\s+)?display\b|\b(was|been|be)\s+on\s+display\b|\bdisplay\s+(item|piece|unit|model|sample)\b|(?<!\b(never|not|hasn't|has not|wasn't)\s(been\s)?)\bused\b(?!\s+(to|for|as|in|with|by|on|at)\b)/i,
  },
  {
    rule: 'open box',
    label: 'Open box',
    field: 'boxCondition',
    stored: ['opened'],
    pattern:
      /\bopen(ed)?[\s-]*box(ed)?\b|\bbox[\s-]*opened\b|\bout\s+of\s+(the\s+)?box\b|(?<!\b(never|not|un)\s?)\bopened\b/i,
  },
  {
    rule: 'no box',
    label: 'No box',
    field: 'boxCondition',
    stored: ['no_box'],
    pattern:
      /\b(no|non|without)[\s-]*(the\s+|its\s+|original\s+)*box(ed)?\b|\bw\/o\s+(the\s+)?box\b|\bbox[\s-]?less\b|\bunboxed\b|\bloose\b|箱なし/i,
  },
];

export interface ConditionSource {
  condition?: string | null;
  boxCondition?: string | null;
  name?: string | null;
  category?: string | null;
  categoryPath?: string | null;
  description?: string | null;
}

export interface ConditionFound {
  rule: string;
  label: string;
  field: Field;
  /** The words in the item's own text that say so; null when staff chose it. */
  matched: string | null;
}

/** Why Google is told an item is used, or null when it is sent as new: what staff chose first, else the item's own text. */
export function itemCondition(p: ConditionSource): ConditionFound | null {
  const fields = [p.name, p.category, p.categoryPath, p.description].filter(Boolean).join('\n');
  for (const r of CONDITION_RULES) {
    const value = p[r.field];
    const found = { rule: r.rule, label: r.label, field: r.field };
    if (value && r.stored.includes(value)) return { ...found, matched: null };
    // staff chose another value a rule names, so the text is not read for that field ("new" and "sealed" are named by none)
    if (value && CONDITION_RULES.some((o) => o.field === r.field && o.stored.includes(value)))
      continue;
    const m = r.pattern.exec(r.text ? r.text(fields) : fields);
    if (m) return { ...found, matched: m[0] };
  }
  return null;
}

/** The condition Google is told only because of words in the item's text: staff stored nothing for what the words are about. */
export function guessedCondition(p: ConditionSource): ConditionFound | null {
  const found = itemCondition(p);
  return found?.matched && !p[found.field]?.trim() ? found : null;
}
