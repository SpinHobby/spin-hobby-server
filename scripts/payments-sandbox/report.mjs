// The report of a sandbox check, as JSON and as Markdown. It names orders and provider codes only; `scrub` (settings.mjs) has the last look.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const RESULTS = {
  pass: 'pass',
  differs: 'DIFFERS',
  'not run': 'not run',
  'by hand': 'by hand',
};

const shown = (value) => `\`${(JSON.stringify(value) ?? 'nothing').replaceAll('`', "'")}\``;
const cell = (value) => String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
export const callLine = (c) =>
  `${c.provider} ${c.method} ${c.path} -> ${[c.lost ?? c.status, c.state, ...(c.codes ?? [])].filter(Boolean).join(' ')}`;

export function countResults(cases) {
  const counts = { pass: 0, differs: 0, 'not run': 0, 'by hand': 0 };
  for (const c of cases) counts[c.result] += 1;
  return counts;
}

function section(c) {
  const lines = [
    `### ${c.title}`,
    '',
    `**${RESULTS[c.result]}**${c.reason ? `: ${c.reason}` : ''}`,
    '',
  ];
  if (c.orders?.length) lines.push(`Orders: ${c.orders.map((id) => `#${id}`).join(', ')}`, '');
  for (const note of c.notes ?? []) lines.push(`- ${note}`);
  if (c.notes?.length) lines.push('');
  if (c.steps) lines.push(...c.steps.map((step, i) => `${i + 1}. ${step}`), '');
  if (c.checks?.length) {
    lines.push('| Checked | Expected | Found | |', '| --- | --- | --- | --- |');
    for (const k of c.checks)
      lines.push(
        `| ${cell(k.what)} | ${cell(shown(k.expected))} | ${cell(shown(k.found))} | ${k.ok ? 'ok' : '**differs**'} |`,
      );
    lines.push('');
  }
  if (c.calls?.length)
    lines.push('Provider calls:', '', '```text', ...c.calls.map(callLine), '```', '');
  return lines;
}

export function toMarkdown(report) {
  const counts = countResults(report.cases);
  return [
    `# Payment sandbox check, ${report.startedAt}`,
    '',
    report.standIn
      ? '**Run against a local stand-in, not a sandbox: it says nothing about the real Square or PayPal.**'
      : 'Run against the Square and PayPal sandboxes. No real money moved.',
    '',
    `${counts.pass} passed, ${counts.differs} differ, ${counts['not run']} not run, ${counts['by hand']} by hand.${report.finished ? '' : ' **The run did not finish.**'}`,
    '',
    `Code: ${report.commit}. Order numbers from #${report.firstOrderId}. Square API version: ${report.squareApiVersion}.`,
    '',
    '| Case | Provider | Result |',
    '| --- | --- | --- |',
    ...report.cases.map(
      (c) =>
        `| ${cell(c.title)} | ${c.provider} | ${RESULTS[c.result]}${c.reason ? `: ${cell(c.reason)}` : ''} |`,
    ),
    '',
    ...report.cases.flatMap(section),
  ].join('\n');
}

/** Writes both files and returns their paths. */
export function saveReport(folder, report, scrub) {
  mkdirSync(folder, { recursive: true });
  const name = `payments-sandbox-${report.startedAt.replace(/[:.]/g, '-')}`;
  const files = { markdown: join(folder, `${name}.md`), json: join(folder, `${name}.json`) };
  writeFileSync(files.markdown, scrub(toMarkdown(report)));
  writeFileSync(files.json, `${scrub(JSON.stringify(report, null, 2))}\n`);
  return files;
}
