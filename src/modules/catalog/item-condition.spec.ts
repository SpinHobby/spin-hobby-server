import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validGtin } from '../../common/barcode.js';
import { CONDITION_RULES, guessedCondition, itemCondition } from './item-condition.js';

interface SharedRules {
  conditionRules: object[];
  conditionFromText: {
    name: string;
    category: string | null;
    categoryPath?: string;
    description: string | null;
    condition: string;
    rule: string | null;
  }[];
  conditionFromStaff: {
    condition: string | null;
    boxCondition: string | null;
    description: string | null;
    google: string;
    rule: string | null;
  }[];
  barcodes: { code: string | null; gtin: string | null; why: string }[];
}
const shared = JSON.parse(
  readFileSync(new URL('./google-rules.json', import.meta.url), 'utf8'),
) as SharedRules;

describe('the rules shared with the website (google-rules.json)', () => {
  it('is the same file as the website has', () => {
    // Changed the file? Copy it to spin-hobby's src/seo/google-rules.json, then put the new value here and in scripts/seo-condition.test.mjs there.
    expect(createHash('sha256').update(JSON.stringify(shared)).digest('hex')).toBe(
      'e371f60526bfa22eed48f7507e51cc351a49647fe65784da61908cc24fee293b',
    );
  });

  it('has the same patterns, in the same order', () => {
    expect(
      CONDITION_RULES.map((r) => ({
        rule: r.rule,
        label: r.label,
        field: r.field,
        stored: r.stored,
        pattern: r.pattern.source,
        flags: r.pattern.flags,
      })),
    ).toEqual(shared.conditionRules);
  });

  it.each(shared.conditionFromText)(
    'reads $name ($category; $description) as $condition',
    ({ rule, condition, ...text }) => {
      const found = itemCondition(text);
      expect(found?.rule ?? null).toBe(rule);
      expect(found ? 'used' : 'new').toBe(condition);
    },
  );

  it.each(shared.conditionFromStaff)(
    'reads stored $condition, box $boxCondition ($description) as $google',
    ({ condition, boxCondition, description, google, rule }) => {
      const found = itemCondition({ name: 'Rem', condition, boxCondition, description });
      expect(found?.rule ?? null).toBe(rule);
      expect(found ? 'used' : 'new').toBe(google);
    },
  );

  it.each(shared.barcodes)('sends Google $gtin for the barcode $code ($why)', ({ code, gtin }) => {
    expect(validGtin(code)).toBe(gtin);
  });
});

describe('guessedCondition', () => {
  it('is what the text says while staff have stored nothing for it', () => {
    expect(guessedCondition({ name: 'Rem figure open box' })).toMatchObject({
      label: 'Open box',
      matched: 'open box',
    });
    expect(guessedCondition({ name: 'Rem', categoryPath: 'Figures › Open Box' })).toMatchObject({
      rule: 'open box',
    });
    // the box was looked at, the piece was not
    expect(
      guessedCondition({ name: 'Rem', description: 'Missing part', boxCondition: 'opened' }),
    ).toMatchObject({ field: 'condition', rule: 'junk or damaged' });
  });

  it('is nothing for new stock, or once staff have chosen', () => {
    expect(guessedCondition({ name: 'Rem figure' })).toBeNull();
    expect(guessedCondition({ name: 'Rem open box', boxCondition: 'opened' })).toBeNull();
    expect(guessedCondition({ name: 'Rem open box', boxCondition: 'sealed' })).toBeNull();
    expect(guessedCondition({ name: 'Rem, pre-owned', condition: 'used' })).toBeNull();
  });
});
