import { describe, expect, it } from 'vitest';
import {
  CA_POSTAL_FIRST_LETTER,
  CA_PROVINCES,
  checkoutAddress,
  US_STATES,
} from './checkout-address.js';
import { statesOfZip } from './zip-states.js';

const shipping = checkoutAddress('shipping');
const billing = checkoutAddress('billing');
const home = {
  firstName: ' Aki ',
  lastName: 'Tanaka',
  address1: '10 Jasper Ave',
  address2: 'Unit 4',
  city: 'Edmonton',
  province: 'ab',
  postalCode: 't5j0n3',
  country: 'ca',
  phone: '+1 780-555-0100',
};

describe('checkoutAddress', () => {
  it('cleans a good address and keeps the optional parts', () => {
    expect(shipping(home)).toEqual({
      ...home,
      firstName: 'Aki',
      province: 'AB',
      postalCode: 'T5J 0N3',
      country: 'CA',
    });
  });

  it('knows a first letter for every province and territory, and X for both NT and NU', () => {
    const served = new Set(Object.values(CA_POSTAL_FIRST_LETTER).flat());
    expect([...served].sort()).toEqual(Object.keys(CA_PROVINCES).sort());
    expect(CA_POSTAL_FIRST_LETTER.X).toEqual(['NT', 'NU']);
  });

  it.each([
    ['T2P 1J9', 'AB'],
    ['V6B 1A1', 'BC'],
    ['R3C 4T3', 'MB'],
    ['E1C 4M3', 'NB'],
    ['A1C 5M2', 'NL'],
    ['B3H 4R2', 'NS'],
    ['X1A 2P5', 'NT'],
    ['X0A 0H0', 'NU'],
    ['K1A 0B1', 'ON'],
    ['P3E 2C6', 'ON'],
    ['C1A 4P3', 'PE'],
    ['H2X 1Y4', 'QC'],
    ['G1R 4P5', 'QC'],
    ['S4P 3Y2', 'SK'],
    ['Y1A 2C6', 'YT'],
  ])('accepts %s in %s', (postalCode, province) => {
    expect(shipping({ ...home, postalCode, province })).toMatchObject({ postalCode, province });
  });

  it('accepts ZIP and ZIP+4 for a real state', () => {
    const us = { ...home, country: 'US', province: 'dc', postalCode: '20500' };
    expect(shipping(us)).toMatchObject({ country: 'US', province: 'DC', postalCode: '20500' });
    expect(shipping({ ...us, postalCode: '20500 0003' }).postalCode).toBe('20500-0003');
  });

  it.each([
    ['90001', 'CA'],
    ['98101', 'WA'],
    ['06390', 'NY'], // Fishers Island, beside Connecticut's own
    ['06390', 'CT'],
    ['20101', 'VA'],
    ['56901', 'DC'],
    ['88510', 'TX'],
    ['42223', 'TN'], // a post office that serves homes across the state line
    ['09012', 'NY'], // military mail and prefixes not in the table are not judged
    ['00901', 'FL'],
    ['98701', 'OR'],
  ])('accepts ZIP %s in %s', (postalCode, province) => {
    expect(shipping({ ...home, country: 'US', postalCode, province })).toMatchObject({
      postalCode,
      province,
    });
  });

  it('refuses a ZIP code of another state, naming both', () => {
    const us = { ...home, country: 'US', province: 'WA' };
    expect(() => shipping({ ...us, postalCode: '90001' })).toThrow(
      'Shipping address: the ZIP code 90001 is in California, but the state chosen is Washington. Check the ZIP code and the state.',
    );
    expect(() => billing({ ...us, postalCode: '06390-1234' })).toThrow(
      'Billing address: the ZIP code 06390 is in Connecticut or New York, but the state chosen is Washington.',
    );
  });

  it('knows a ZIP code for every state offered', () => {
    const states = new Set(
      Array.from({ length: 1000 }, (_, n) => statesOfZip(String(n).padStart(3, '0')) ?? []).flat(),
    );
    expect([...states].sort()).toEqual(Object.keys(US_STATES).sort());
  });

  it.each([
    [null, 'Billing and shipping addresses are required.'],
    ['Edmonton', 'Billing and shipping addresses are required.'],
    [[home], 'Billing and shipping addresses are required.'],
    [{ ...home, lastName: 7 }, 'Shipping address: enter the last name.'],
    [
      { ...home, province: 'ON' },
      'Shipping address: the postal code T5J 0N3 is in Alberta, but the province chosen is Ontario. Check the postal code and the province.',
    ],
    [
      { ...home, postalCode: 'D5J 0N3' },
      "Shipping address: the postal code D5J 0N3 isn't a Canadian postal code. Check the postal code.",
    ],
    [{ ...home, postalCode: '12345' }, 'Shipping address: enter the postal code as A1A 1A1.'],
    [
      { ...home, country: 'US', province: 'PR', postalCode: '00901' },
      'Shipping address: choose a state.',
    ],
    [
      { ...home, country: 'US', province: 'WA', postalCode: '98101-12' },
      'Shipping address: enter the ZIP code as 12345 or 12345-6789.',
    ],
    [
      { ...home, country: undefined },
      'Shipping address: we ship to Canada and the United States only.',
    ],
  ])('refuses %j', (value, message) => {
    expect(() => shipping(value)).toThrow(message);
  });

  it('says which address is wrong', () => {
    expect(() => billing({ ...home, city: ' ' })).toThrow('Billing address: enter the city.');
  });
});
