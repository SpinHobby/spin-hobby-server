/**
 * The website's Content-Security-Policy (spin-hobby: scripts/csp.mjs) names POST /csp-reports as its report address. A browser
 * that sees the page load something the policy doesn't allow sends one of two shapes:
 *
 * - `report-uri` (every browser): `{ "csp-report": { "document-uri", "violated-directive", "blocked-uri", ... } }`,
 *   sent as `application/csp-report`;
 * - the Reporting API (`report-to`): `[{ type: "csp-violation", url, body: { documentURL, effectiveDirective, blockedURL, ... } }]`,
 *   sent as `application/reports+json`.
 *
 * Both become a short list of violations. Reports caused by browser extensions (they inject their own scripts into every page)
 * are dropped: they say nothing about the shop and would bury the real ones.
 */
export interface CspViolation {
  /** The directive that refused it, such as "script-src-elem". */
  directive: string;
  /** What was refused: an address (origin and path, no query), or "inline", "eval", "data" and the like. */
  blocked: string;
  /** The page's path, such as "/checkout" (no query string, which could carry a shopper's search or an order link). */
  page: string;
  /** The file and line that did it, when the browser says. */
  source: string | null;
  /** True when the policy was only being tested (Content-Security-Policy-Report-Only): nothing was actually blocked. */
  reportOnly: boolean;
}

const EXTENSION = /^(chrome|moz|safari|safari-web|ms-browser|edge)-extension:/i;

/**
 * Control characters (newlines included) and Unicode line breaks: anyone can post a report, and a newline in one would print a
 * line of its own in the server's logs that could pass for a real error.
 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** A report's text field, on one line, trimmed and capped, or null when empty or not text. */
const str = (v: unknown, max = 300) => {
  if (typeof v !== 'string') return null;
  const text = v.replace(CONTROL, ' ').trim();
  return text ? text.slice(0, max) : null;
};

/** An address without its query or fragment (they can carry personal data); keywords such as "inline" pass through. */
function withoutQuery(value: string | null): string | null {
  if (!value) return value;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? `${url.origin}${url.pathname}`
      : url.protocol.replace(/:$/, '');
  } catch {
    return value.split(/[?#]/)[0];
  }
}

function pathOf(value: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).pathname;
  } catch {
    return null;
  }
}

function one(r: Record<string, unknown>): CspViolation | null {
  const directive = str(
    r['effective-directive'] ?? r.effectiveDirective ?? r['violated-directive'],
    60,
  );
  const blockedRaw = str(r['blocked-uri'] ?? r.blockedURL);
  const sourceRaw = str(r['source-file'] ?? r.sourceFile);
  const page = pathOf(str(r['document-uri'] ?? r.documentURL, 2000));
  if (!directive || !page) return null;
  if ([blockedRaw, sourceRaw].some((v) => v && EXTENSION.test(v))) return null;
  const blocked = withoutQuery(blockedRaw);
  const sourceFile = withoutQuery(sourceRaw);
  const line = Number(r['line-number'] ?? r.lineNumber);
  return {
    directive: directive.split(' ')[0],
    blocked: blocked || 'inline',
    page,
    source: sourceFile
      ? `${sourceFile}${Number.isInteger(line) && line > 0 ? `:${line}` : ''}`
      : null,
    reportOnly: r.disposition !== 'enforce',
  };
}

/**
 * At most 10 violations from a report body (an empty list when they all came from extensions), or null when the body isn't a
 * CSP report at all.
 */
export function parseCspReport(body: unknown): CspViolation[] | null {
  const raw: unknown[] = [];
  if (Array.isArray(body)) {
    for (const item of body.slice(0, 10)) {
      const report = item as { type?: unknown; body?: unknown } | null;
      if (report?.type === 'csp-violation') raw.push(report.body);
    }
  } else if (body && typeof body === 'object' && 'csp-report' in body) {
    raw.push((body as Record<string, unknown>)['csp-report']);
  } else {
    return null;
  }
  return raw
    .filter((r) => r && typeof r === 'object' && !Array.isArray(r))
    .map((r) => one(r as Record<string, unknown>))
    .filter((v): v is CspViolation => v !== null);
}
