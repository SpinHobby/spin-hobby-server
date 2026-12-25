import { describe, expect, it } from 'vitest';
import { AppValidationPipe } from '../../../common/validation/validation.pipe.js';
import { AddressDto } from './address.dto.js';

const pipe = new AppValidationPipe();
const body = (value: unknown) => pipe.transform(value, { type: 'body', metatype: AddressDto });

const home = {
  firstName: 'Aki',
  lastName: 'Tanaka',
  phone: '780-555-0100',
  address: {
    address1: '10 Jasper Ave',
    address2: 'Unit 4',
    city: 'Edmonton',
    province: 'AB',
    postalCode: 'T5J 0N3',
    country: 'CA',
  },
};

describe('AddressDto', () => {
  it('trims and tidies a good address', async () => {
    expect(
      await body({
        firstName: ' Aki ',
        lastName: ' Tanaka ',
        phone: ' 780-555-0100 ',
        address: {
          address1: ' 10 Jasper Ave ',
          address2: ' Unit 4 ',
          city: ' Edmonton ',
          province: 'ab',
          postalCode: 't5j0n3',
          country: 'CA',
        },
      }),
    ).toEqual(home);
  });

  it('takes an address without the optional parts', async () => {
    const { phone: _phone, ...noPhone } = home;
    const { address2: _address2, ...street } = home.address;
    const clean = await body({ ...noPhone, address: street });
    expect(clean.phone).toBeUndefined();
    expect(clean.address.address2).toBeNull();
    expect((await body({ ...home, phone: '' })).phone).toBeNull();
  });

  it.each([
    [{ firstName: ' ' }, 'Enter the first name.'],
    [{ lastName: undefined }, 'Enter the last name.'],
    [{ phone: 'call me' }, 'Enter a phone number like 416 555 0123.'],
    [{ address: undefined }, 'Enter the street address.'],
    [{ address: 'Edmonton' }, 'Enter the address as street, city, province and postal code.'],
    [{ firstName: 'a'.repeat(81) }, 'The first name can be at most 80 characters.'],
  ])('refuses %j', async (change, message) => {
    await expect(body({ ...home, ...change })).rejects.toMatchObject({ status: 400, message });
  });

  it.each([
    [{ address1: '' }, 'Enter the street address.'],
    [{ city: ' ' }, 'Enter the city.'],
    [{ province: '' }, 'Choose the province.'],
    [{ postalCode: '12345' }, 'Enter the postal code like A1A 1A1.'],
    [{ country: 'US', province: 'WA' }, 'Enter the ZIP code like 12345.'],
    [{ country: 'JP' }, 'We ship to Canada and the United States.'],
    [{ address1: 'a'.repeat(121) }, 'The street address can be at most 120 characters.'],
    [{ address2: 'a'.repeat(121) }, 'The apartment or suite can be at most 120 characters.'],
    [{ city: 'a'.repeat(81) }, 'The city can be at most 80 characters.'],
  ])('refuses an address with %j', async (change, message) => {
    await expect(body({ ...home, address: { ...home.address, ...change } })).rejects.toMatchObject({
      status: 400,
      message,
    });
  });
});
