import { AppError } from '../../../common/errors.js';
import { Rule, withCode } from '../../../common/validation/decorators.js';
import { email } from '../../../common/validation/rules.js';

/** What a message can be about: the key the website sends, and the words in the email's subject. The website has the same list (Support.tsx). */
export const TOPICS = {
  order: 'Order question',
  preorder: 'Pre-order question',
  shipping: 'Shipping question',
  damaged: 'Problem with an order',
  other: 'Question',
} as const;
export type ContactTopic = keyof typeof TOPICS;

export const MESSAGE_MIN = 10;
export const MESSAGE_MAX = 3000;
const NAME_MAX = 80;
/** The largest order number the database can hold. */
const ORDER_MAX = 2_147_483_647;

const blank = (v: unknown) => v === undefined || v === null || v === '';
/** One line of text: line breaks, tabs and other control characters become single spaces. */
const oneLine = (v: string) => v.replace(/[\s\p{Cc}\u2028\u2029]+/gu, ' ').trim();
/** Text with its line breaks (as \n) and tabs, without other control characters. */
const plainText = (v: string) =>
  v
    .replace(/\r\n?/g, '\n')
    .replace(/[^\P{Cc}\n\t]/gu, '')
    .trim();

/** A message from the website's contact form. Each refusal has a code, so the form shows it at the right box. */
export class ContactDto {
  /** One of TOPICS. */
  @Rule((v) => {
    if (typeof v !== 'string' || !Object.hasOwn(TOPICS, v))
      throw new AppError(`topic must be one of: ${Object.keys(TOPICS).join(', ')}.`);
    return v;
  }, withCode('TOPIC_INVALID'))
  topic!: ContactTopic;

  /** Where the shop's answer goes. Becomes the email's Reply-To, so nothing that could make it more than one address. */
  @Rule((v) => {
    const address = email(v);
    if (/[,;:<>()[\]"\\\p{Cc}]/u.test(address)) throw new AppError('Enter a valid email address.');
    return address;
  }, withCode('EMAIL_INVALID'))
  email!: string;

  /** Optional. */
  @Rule((v) => {
    if (blank(v)) return null;
    if (typeof v !== 'string') throw new AppError('Name must be text.');
    const name = oneLine(v);
    if (name.length > NAME_MAX) throw new AppError(`Name: up to ${NAME_MAX} characters.`);
    return name || null;
  }, withCode('NAME_INVALID'))
  name: string | null = null;

  /** Optional: the order's number, digits only (a "#" before it is fine). */
  @Rule((v) => {
    if (blank(v)) return null;
    const digits = typeof v === 'number' || typeof v === 'string' ? String(v).trim() : 'x';
    if (!digits) return null;
    const n = /^#?\s*\d{1,10}$/.test(digits) ? Number(digits.replace(/\D/g, '')) : 0;
    if (n < 1 || n > ORDER_MAX) throw new AppError('Enter the order number only, like 123.');
    return n;
  }, withCode('ORDER_NUMBER_INVALID'))
  orderNumber: number | null = null;

  /** Optional: the product the message is about, its `id` in catalog responses. */
  @Rule((v) => {
    if (blank(v)) return null;
    if (typeof v !== 'string' || !/^[\w-]{1,120}$/.test(v))
      throw new AppError('Invalid productId.');
    return v;
  }, withCode('PRODUCT_INVALID'))
  productId: string | null = null;

  /** The message, 10 to 3,000 characters. */
  @Rule((v) => {
    const text = typeof v === 'string' ? plainText(v) : '';
    if (text.length < MESSAGE_MIN)
      throw new AppError(`Write a few words, at least ${MESSAGE_MIN} characters.`);
    if (text.length > MESSAGE_MAX)
      throw new AppError(
        `The message can be up to ${MESSAGE_MAX.toLocaleString('en-CA')} characters.`,
      );
    return text;
  }, withCode('MESSAGE_INVALID'))
  message!: string;

  /** The form's hidden field ("website"), which people leave empty. */
  @Rule((v) => !blank(v))
  website: boolean = false;

  /** How long the form had been open when it was sent, in milliseconds. */
  @Rule((v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0))
  openMs: number = 0;
}
