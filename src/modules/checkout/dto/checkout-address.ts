import { AppError } from '../../../common/errors.js';
import { statesOfZip } from './zip-states.js';

/*
 * The address an order is paid for decides its tax and shipping zone, so when an order is created its addresses must be complete and
 * agree with themselves: a Canadian postal code's first letter belongs to the province chosen, a US ZIP belongs to
 * the state chosen (./zip-states.ts). (The quote stays forgiving while the buyer is still typing.)
 */

/** Provinces and territories, with the name used in messages. */
export const CA_PROVINCES: Record<string, string> = {
  AB: 'Alberta',
  BC: 'British Columbia',
  MB: 'Manitoba',
  NB: 'New Brunswick',
  NL: 'Newfoundland and Labrador',
  NS: 'Nova Scotia',
  NT: 'the Northwest Territories',
  NU: 'Nunavut',
  ON: 'Ontario',
  PE: 'Prince Edward Island',
  QC: 'Quebec',
  SK: 'Saskatchewan',
  YT: 'Yukon',
};

/** Canada Post's first letter of a postal code and the provinces it serves. X is shared by the Northwest Territories and Nunavut. */
export const CA_POSTAL_FIRST_LETTER: Record<string, string[]> = {
  A: ['NL'],
  B: ['NS'],
  C: ['PE'],
  E: ['NB'],
  G: ['QC'],
  H: ['QC'],
  J: ['QC'],
  K: ['ON'],
  L: ['ON'],
  M: ['ON'],
  N: ['ON'],
  P: ['ON'],
  R: ['MB'],
  S: ['SK'],
  T: ['AB'],
  V: ['BC'],
  X: ['NT', 'NU'],
  Y: ['YT'],
};

/** The 50 states and the District of Columbia (the states the checkout offers), with the name used in messages. */
export const US_STATES: Record<string, string> = {
  AL: 'Alabama',
  AK: 'Alaska',
  AZ: 'Arizona',
  AR: 'Arkansas',
  CA: 'California',
  CO: 'Colorado',
  CT: 'Connecticut',
  DE: 'Delaware',
  DC: 'the District of Columbia',
  FL: 'Florida',
  GA: 'Georgia',
  HI: 'Hawaii',
  ID: 'Idaho',
  IL: 'Illinois',
  IN: 'Indiana',
  IA: 'Iowa',
  KS: 'Kansas',
  KY: 'Kentucky',
  LA: 'Louisiana',
  ME: 'Maine',
  MD: 'Maryland',
  MA: 'Massachusetts',
  MI: 'Michigan',
  MN: 'Minnesota',
  MS: 'Mississippi',
  MO: 'Missouri',
  MT: 'Montana',
  NE: 'Nebraska',
  NV: 'Nevada',
  NH: 'New Hampshire',
  NJ: 'New Jersey',
  NM: 'New Mexico',
  NY: 'New York',
  NC: 'North Carolina',
  ND: 'North Dakota',
  OH: 'Ohio',
  OK: 'Oklahoma',
  OR: 'Oregon',
  PA: 'Pennsylvania',
  RI: 'Rhode Island',
  SC: 'South Carolina',
  SD: 'South Dakota',
  TN: 'Tennessee',
  TX: 'Texas',
  UT: 'Utah',
  VT: 'Vermont',
  VA: 'Virginia',
  WA: 'Washington',
  WV: 'West Virginia',
  WI: 'Wisconsin',
  WY: 'Wyoming',
};

const REQUIRED = [
  ['firstName', 'first name'],
  ['lastName', 'last name'],
  ['address1', 'street address'],
  ['city', 'city'],
] as const;

/** Every field an address keeps, with its name in messages and the longest it may be. */
const FIELDS = [
  ['firstName', 'first name', 80],
  ['lastName', 'last name', 80],
  ['address1', 'street address', 200],
  ['address2', 'second address line', 200],
  ['city', 'city', 100],
  ['province', 'province or state', 100],
  ['postalCode', 'postal code', 100],
  ['country', 'country', 100],
  ['phone', 'phone number', 40],
] as const;

/** "Ontario", "the Northwest Territories or Nunavut". */
const provinceNames = (codes: string[]) => codes.map((c) => CA_PROVINCES[c]).join(' or ');

const refusal = (which: 'shipping' | 'billing', message: string) =>
  new AppError(`${which === 'shipping' ? 'Shipping address' : 'Billing address'}: ${message}`);

/**
 * The known fields of an address, trimmed, and nothing else: the result is stored with the order and loaded with every list of orders,
 * so it holds only what an address needs. Empty fields and anything that isn't text are left out; a field that is too long is refused.
 */
export function addressFields(which: 'shipping' | 'billing') {
  return (value: unknown): Record<string, string> => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new AppError('Billing and shipping addresses are required.');
    const sent = value as Record<string, unknown>;
    const kept: Record<string, string> = {};
    for (const [key, name, max] of FIELDS) {
      const raw = sent[key];
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (text.length > max) throw refusal(which, `the ${name} is too long.`);
      if (text) kept[key] = text;
    }
    return kept;
  };
}

/**
 * Checks one address of a checkout and returns it cleaned (parts trimmed, country and province upper-cased, the postal code as
 * "T2P 1J9" or "98101" / "98101-1234"), with only the fields an address has (see `addressFields`). Each refusal names the address and
 * the field to fix.
 */
export function checkoutAddress(which: 'shipping' | 'billing') {
  const fields = addressFields(which);
  const refuse = (message: string) => refusal(which, message);
  return (value: unknown): Record<string, unknown> => {
    const cleaned = fields(value);
    const text = (key: string) => cleaned[key] ?? '';
    for (const [key, name] of REQUIRED) if (!text(key)) throw refuse(`enter the ${name}.`);
    const country = text('country').toUpperCase();
    const province = text('province').toUpperCase();
    const postal = text('postalCode').toUpperCase().replace(/\s+/g, '');
    if (country === 'CA') {
      if (!CA_PROVINCES[province]) throw refuse('choose a province or territory.');
      if (!/^[A-Z]\d[A-Z]\d[A-Z]\d$/.test(postal))
        throw refuse('enter the postal code as A1A 1A1.');
      const shown = `${postal.slice(0, 3)} ${postal.slice(3)}`;
      const served = CA_POSTAL_FIRST_LETTER[postal.charAt(0)];
      if (!served)
        throw refuse(
          `the postal code ${shown} isn't a Canadian postal code. Check the postal code.`,
        );
      if (!served.includes(province))
        throw refuse(
          `the postal code ${shown} is in ${provinceNames(served)}, but the province chosen is ${CA_PROVINCES[province]}. ` +
            'Check the postal code and the province.',
        );
      cleaned.postalCode = shown;
    } else if (country === 'US') {
      if (!US_STATES[province]) throw refuse('choose a state.');
      const zip = /^(\d{5})(?:-?(\d{4}))?$/.exec(postal);
      if (!zip) throw refuse('enter the ZIP code as 12345 or 12345-6789.');
      const states = statesOfZip(postal);
      if (states && !states.includes(province))
        throw refuse(
          `the ZIP code ${zip[1]} is in ${states.map((c) => US_STATES[c]).join(' or ')}, but the state chosen is ${US_STATES[province]}. ` +
            'Check the ZIP code and the state.',
        );
      cleaned.postalCode = zip[2] ? `${zip[1]}-${zip[2]}` : zip[1];
    } else {
      throw refuse('we ship to Canada and the United States only.');
    }
    cleaned.country = country;
    cleaned.province = province;
    return cleaned;
  };
}
