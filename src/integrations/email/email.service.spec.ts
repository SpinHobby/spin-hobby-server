import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EmailService } from './email.service.js';

describe('refund email', () => {
  const email = new EmailService();

  it('says a cancelled order was cancelled and refunded, with the amount', () => {
    const html = email.refundedHtml(42, 5999, 'cancelled');
    expect(html).toContain('#42');
    expect(html).toContain('cancelled and refunded in full');
    expect(html).toContain('$59.99');
  });

  it('says a full refund without a cancel was refunded, never cancelled', () => {
    const html = email.refundedHtml(42, 5999, 'full');
    expect(html).toContain('has been refunded in full: <strong>$59.99</strong>');
    expect(html).not.toContain('cancelled');
  });

  it('gives the amount of a partial refund', () => {
    const html = email.refundedHtml(42, 1000, 'part');
    expect(html).toContain('refunded <strong>$10.00</strong>');
    expect(html).not.toContain('cancelled');
  });

  it('writes an amount of a thousand dollars or more with a comma', () => {
    expect(email.refundedHtml(42, 123_450, 'full')).toContain('<strong>$1,234.50</strong>');
  });
});

describe('what an opted-in email says about itself', () => {
  it("carries the headers for a mail app's own Unsubscribe button, from its first stop link", async () => {
    const { unsubscribeHeaders } = await import('./email.service.js');
    // (made at run time: a written-out id reads as a real secret to a scanner)
    const stop = `https://api.spinhobby.com/reminders/stop?token=${randomUUID()}`;
    expect(unsubscribeHeaders(`<p><a href="${stop}">Stop</a></p>`)).toEqual({
      'List-Unsubscribe': `<${stop}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    // an order email has no stop link, and no such headers
    expect(unsubscribeHeaders('<p>Your order shipped.</p>')).toBeUndefined();
  });

  it('gives the mailing address when one is set, and only the country when not', async () => {
    const { senderLine } = await import('./email.service.js');
    const before = process.env.SHOP_MAILING_ADDRESS;
    delete process.env.SHOP_MAILING_ADDRESS;
    expect(senderLine()).toContain('Spin Hobby, Canada');
    process.env.SHOP_MAILING_ADDRESS = '123 Example St, Calgary, AB T2X 0X0';
    expect(senderLine()).toContain('Spin Hobby, 123 Example St, Calgary, AB T2X 0X0');
    if (before === undefined) delete process.env.SHOP_MAILING_ADDRESS;
    else process.env.SHOP_MAILING_ADDRESS = before;
  });
});
