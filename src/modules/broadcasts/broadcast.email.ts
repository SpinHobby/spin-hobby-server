import type { StorefrontProductRow } from '../../database/rows.js';
import { multiline, productRow } from '../../integrations/email/email.service.js';
import { listFooter } from '../mailing-list/mailing-list.emails.js';

/** The owner's text (a blank line starts a new paragraph), the products, and the footer every email to the list ends with. */
export function broadcastHtml(body: string, products: StorefrontProductRow[], stopToken: string) {
  const paragraphs = body
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  return (
    paragraphs.map((p) => `<p>${multiline(p)}</p>`).join('') +
    (products.length
      ? `<table style="border-collapse:collapse">${products.map((p) => productRow(p)).join('')}</table>`
      : '') +
    listFooter(stopToken, "You're getting this because you joined Spin Hobby's email list.")
  );
}
