import { Injectable, Logger } from '@nestjs/common';
import { AppError, errorText } from '../../common/errors.js';
import { isStaging } from '../../config/app.config.js';
import { contactDailyLimit, contactFormOn, supportEmail } from '../../config/email.config.js';
import { Db } from '../../database/db.service.js';
import { EmailQuotaService } from '../../integrations/email/email-quota.service.js';
import { EmailService } from '../../integrations/email/email.service.js';
import { TOPICS, type ContactDto } from './dto/contact.dto.js';

/** The form must have been open this long: nobody reads it and writes a message faster. */
export const OPEN_AT_LEAST_MS = 3000;

/**
 * Turns a contact form message into one email to the shop's support address, with Reply-To set to the shopper, so staff answer by
 * pressing Reply. The shopper gets no automatic reply: anyone can type anyone's address into a public form. Whatever keeps the message
 * from being sent is an error, never a quiet success: the website then offers the shop's email address instead.
 */
@Injectable()
export class ContactService {
  private readonly logger = new Logger(ContactService.name);

  constructor(
    private readonly db: Db,
    private readonly email: EmailService,
    private readonly quota: EmailQuotaService,
  ) {}

  async send(dto: ContactDto): Promise<void> {
    if (!contactFormOn())
      throw new AppError('The contact form is not available.', 404, 'CONTACT_FORM_OFF');
    if (dto.website || dto.openMs < OPEN_AT_LEAST_MS)
      throw new AppError(
        "We couldn't take this message. Please email us instead.",
        400,
        'CONTACT_REFUSED',
      );
    const to = supportEmail();
    // an address real email is held back from (EMAIL_ALLOWLIST) would look sent and reach nobody
    if (!this.email.configured || this.email.heldBack(to)) {
      this.logger.warn(
        'Contact form: a message was refused, because email to SUPPORT_EMAIL is not set up here.',
      );
      throw this.notSent();
    }

    const order = dto.orderNumber ? await this.order(dto.orderNumber, dto.email) : null;
    const product = dto.productId ? await this.product(dto.productId) : null;
    const topic = TOPICS[dto.topic];
    // only fixed words and a number: nothing the visitor typed freely goes into a header
    const subject = `${isStaging() ? '[Staging] ' : ''}Contact form: ${topic}${order ? ` (order #${order.id})` : ''}`;
    const html = this.email.contactHtml({
      topic,
      name: dto.name,
      email: dto.email,
      text: dto.message,
      order,
      product,
    });

    if (!(await this.quota.takeContactPlace(contactDailyLimit()))) {
      this.logger.warn(
        `Contact form: ${contactDailyLimit()} messages came in today (CONTACT_DAILY_LIMIT); this one was refused.`,
      );
      throw this.notSent('CONTACT_BUSY');
    }
    const result = await this.email
      .deliver(to, subject, html, 'order', { replyTo: dto.email })
      .catch((error: unknown) => {
        this.logger.warn(`Contact form: sending failed (${errorText(error)}).`);
        return 'failed' as const;
      });
    if (result !== 'sent' && result !== 'queued') {
      await this.quota.giveContactPlaceBack();
      throw this.notSent();
    }
  }

  /** For staff only: does an order have this number and this email (any capitals)? The shopper is never told. */
  private async order(id: number, email: string) {
    const row = await this.db.one(
      'select 1 from public.orders where id = $1 and lower(billing_email) = $2',
      [id, email],
    );
    return { id, matches: Boolean(row) };
  }

  /** The product's name, or null when the catalog has none with this id (product addresses are in small letters). */
  private async product(id: string) {
    const row = await this.db.one<{ id: string; name: string }>(
      `select square_item_id as id, name from public.catalog_products where lower(square_item_id) = lower($1) limit 1`,
      [id],
    );
    return row ?? { id, name: null };
  }

  private notSent(code = 'CONTACT_NOT_SENT') {
    return new AppError("We couldn't send your message. Please email us instead.", 503, code);
  }
}
