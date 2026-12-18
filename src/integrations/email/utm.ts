import { escapeHtml } from '../../common/html.js';

/** What kind of email a link was in: the utm_medium on its links, and what the owner's source report lists under "email". */
export type EmailMedium =
  | 'order'
  | 'shipped'
  | 'welcome'
  | 'reminder'
  | 'review'
  | 'win_back'
  | 'preorder_news'
  | 'restock'
  | 'request';

const unescapeAttr = (v: string) =>
  v
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

/**
 * Adds `utm_source=email&utm_medium=<kind>` to every link in an email that opens the website (`site`), so the website can count
 * the visit, and any order from it, under "email". Links anywhere else are left exactly as they were: stop (unsubscribe) links on
 * the API, tracking links, Discord and Instagram, pictures. A link that already carries a utm_source keeps it. The website ignores
 * the extra values everywhere else (order status, restoring a cart), so every link still opens the same page.
 */
export function tagEmailLinks(html: string, site: string, medium: EmailMedium): string {
  let origin: string;
  try {
    origin = new URL(site).origin;
  } catch {
    return html;
  }
  return html.replace(/href="([^"]*)"/g, (whole, raw: string) => {
    let url: URL;
    try {
      url = new URL(unescapeAttr(raw));
    } catch {
      return whole;
    }
    if (url.origin !== origin || url.searchParams.has('utm_source')) return whole;
    if (/\/stop$/.test(url.pathname)) return whole; // a stop link, even if the API ever shares the website's address
    url.searchParams.append('utm_source', 'email');
    url.searchParams.append('utm_medium', medium);
    return `href="${escapeHtml(url.toString())}"`;
  });
}
