import { describe, expect, it } from 'vitest';
import type { StorefrontProductRow } from '../../database/rows.js';
import { broadcastHtml } from './broadcast.email.js';

const token = '11111111-2222-4333-8444-555555555555';
const product = {
  id: 'P1',
  name: 'Rin <Figure>',
  images: [],
  price_cents: 4500,
  compare_at_cents: null,
  status: 'in',
  currency: 'CAD',
} as unknown as StorefrontProductRow;

describe('a news email', () => {
  it('keeps the paragraphs and line breaks as typed, and escapes everything else', () => {
    const html = broadcastHtml('Hi & hello\n\n\nOne\nTwo <script>x</script>\n\n  ', [], token);
    expect(html.startsWith('<p>Hi &amp; hello</p><p>One<br>Two &lt;script&gt;')).toBe(true);
    expect(html.match(/<p>/g)).toHaveLength(2);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<table');
  });

  it('shows the products, and always ends with the unsubscribe link', () => {
    const html = broadcastHtml('New', [product], token);
    expect(html).toContain('Rin &lt;Figure&gt;');
    expect(html).toContain('$45.00 CAD');
    expect(html).toMatch(new RegExp(`/mailing-list/stop\\?token=${token}">Unsubscribe</a>.*</p>$`));
  });
});
