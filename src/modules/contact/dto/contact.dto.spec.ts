import { describe, expect, it } from 'vitest';
import { AppValidationPipe } from '../../../common/validation/validation.pipe.js';
import { ContactDto } from './contact.dto.js';

const good = {
  topic: 'order',
  email: 'Hana@Example.com',
  message: 'Where is my parcel?',
  openMs: 9000,
};
const read = (changes: Record<string, unknown>) =>
  new AppValidationPipe().transform(
    { ...good, ...changes },
    { type: 'body', metatype: ContactDto },
  ) as Promise<ContactDto>;

describe('ContactDto', () => {
  it('cleans a message and leaves out what was not given', async () => {
    expect(await read({})).toMatchObject({
      topic: 'order',
      email: 'hana@example.com',
      name: null,
      orderNumber: null,
      productId: null,
      message: 'Where is my parcel?',
      website: false,
      openMs: 9000,
    });
  });

  it('keeps line breaks in the message only', async () => {
    const dto = await read({
      name: 'Hana\r\nBcc: someone@example.com\u2028x',
      message: '  First line\r\nsecond\u0000 line\rthird  ',
    });
    expect(dto.name).toBe('Hana Bcc: someone@example.com x');
    expect(dto.message).toBe('First line\nsecond line\nthird');
  });

  it('reads an order number typed with or without "#"', async () => {
    for (const typed of ['41', ' #41 ', '# 41', 41])
      expect((await read({ orderNumber: typed })).orderNumber).toBe(41);
    expect((await read({ orderNumber: ' ' })).orderNumber).toBeNull();
  });

  it.each([
    ['topic', 'refund', 'TOPIC_INVALID'],
    ['topic', 'order\r\nBcc: x@example.com', 'TOPIC_INVALID'],
    ['topic', 'toString', 'TOPIC_INVALID'],
    ['email', 'hana', 'EMAIL_INVALID'],
    ['email', undefined, 'EMAIL_INVALID'],
    ['email', 'hana@example.com\r\nBcc: x@example.com', 'EMAIL_INVALID'],
    ['email', 'hana,other@example.com', 'EMAIL_INVALID'],
    ['email', 'hana<other@example.com>', 'EMAIL_INVALID'],
    ['name', 'x'.repeat(81), 'NAME_INVALID'],
    ['name', { a: 1 }, 'NAME_INVALID'],
    ['orderNumber', '12a', 'ORDER_NUMBER_INVALID'],
    ['orderNumber', '0', 'ORDER_NUMBER_INVALID'],
    ['orderNumber', '9999999999', 'ORDER_NUMBER_INVALID'],
    ['orderNumber', -4, 'ORDER_NUMBER_INVALID'],
    ['productId', '../admin', 'PRODUCT_INVALID'],
    ['message', '   too few   ', 'MESSAGE_INVALID'],
    ['message', 'x'.repeat(3001), 'MESSAGE_INVALID'],
    ['message', undefined, 'MESSAGE_INVALID'],
  ])('refuses %s %j with its own code', async (field, value, code) => {
    await expect(read({ [field]: value })).rejects.toMatchObject({ status: 400, code });
  });

  it('takes a message of 10 and of 3,000 characters', async () => {
    expect((await read({ message: 'x'.repeat(10) })).message).toHaveLength(10);
    expect((await read({ message: 'x'.repeat(3000) })).message).toHaveLength(3000);
  });

  it('counts a missing or odd opening time as no time at all', async () => {
    for (const openMs of [undefined, '9000', null]) expect((await read({ openMs })).openMs).toBe(0);
  });
});
