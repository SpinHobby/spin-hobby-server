import { AppError } from '../../../common/errors.js';
import { Provided, Rule } from '../../../common/validation/decorators.js';
import { phoneValue, requiredAddress, requiredName, type SavedAddress } from './profile.dto.js';

/**
 * Refuses text that is too long. The rules shared with checkout shorten it instead, but someone editing their saved addresses
 * should be told rather than find a street cut off.
 */
const atMost = (max: number, label: string, v: unknown) => {
  if (typeof v === 'string' && v.trim().length > max)
    throw new AppError(`The ${label} can be at most ${max} characters.`);
};

const nameValue = (label: string) => {
  const clean = requiredName(label);
  return (v: unknown) => {
    atMost(80, label, v);
    return clean(v);
  };
};

const streetAddress = (v: unknown) => {
  const a = (v ?? {}) as Record<string, unknown>;
  atMost(120, 'street address', a.address1);
  atMost(120, 'apartment or suite', a.address2);
  atMost(80, 'city', a.city);
  return requiredAddress(v);
};

/** `POST /account/addresses` and `PUT /account/addresses/:id`: the same body as `PUT /account/address`. */
export class AddressDto {
  @Rule(nameValue('first name'))
  firstName!: string;

  @Rule(nameValue('last name'))
  lastName!: string;

  /** Left out or empty: no phone number is kept with this address. */
  @Provided()
  @Rule(phoneValue)
  phone?: string | null;

  /** `{ address1, address2, city, province, postalCode, country }`; country is CA or US. */
  @Rule(streetAddress)
  address!: SavedAddress;
}
