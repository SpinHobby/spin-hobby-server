import { describe, expect, it } from 'vitest';
import { parseCspReport } from './csp-report.js';

describe('parseCspReport', () => {
  it('keeps every field on one line, so a report cannot print a fake log line', () => {
    const [v] = parseCspReport({
      'csp-report': {
        'document-uri': 'https://spinhobby.com/x',
        'violated-directive': 'script-src\r\n[Nest] 1  - ERROR [Payments] FAKE',
        'blocked-uri': 'evil\n[Nest] 1  - ERROR [Payments] FAKE refund issued',
        'source-file': 'bad\r\n[Nest] 1  - ERROR [Orders] FAKE\u2028x',
        'line-number': 3,
      },
    })!;
    for (const text of [v.directive, v.blocked, v.page, v.source ?? ''])
      // eslint-disable-next-line no-control-regex
      expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    expect(v.directive).toBe('script-src');
    expect(v.blocked).toBe('evil [Nest] 1  - ERROR [Payments] FAKE refund issued');
    expect(v.source).toBe('bad  [Nest] 1  - ERROR [Orders] FAKE x:3');
  });

  it('reads the report-uri shape, keeping addresses without their query strings', () => {
    expect(
      parseCspReport({
        'csp-report': {
          'document-uri': 'https://spinhobby.com/checkout?code=SECRET',
          'violated-directive': 'script-src-elem',
          'effective-directive': 'script-src-elem',
          'blocked-uri': 'https://evil.example/x.js?token=abc',
          'source-file': 'https://spinhobby.com/assets/build/index-abc.js',
          'line-number': 12,
          disposition: 'report',
        },
      }),
    ).toEqual([
      {
        directive: 'script-src-elem',
        blocked: 'https://evil.example/x.js',
        page: '/checkout',
        source: 'https://spinhobby.com/assets/build/index-abc.js:12',
        reportOnly: true,
      },
    ]);
  });

  it('reads the Reporting API shape, and calls an inline script "inline"', () => {
    expect(
      parseCspReport([
        {
          type: 'csp-violation',
          url: 'https://spinhobby.com/',
          body: {
            documentURL: 'https://spinhobby.com/',
            effectiveDirective: 'script-src-elem',
            blockedURL: 'inline',
            disposition: 'enforce',
          },
        },
        { type: 'deprecation', body: { id: 'x' } },
      ]),
    ).toEqual([
      {
        directive: 'script-src-elem',
        blocked: 'inline',
        page: '/',
        source: null,
        reportOnly: false,
      },
    ]);
  });

  it('names a data: or blob: address by its scheme only', () => {
    const [v] = parseCspReport({
      'csp-report': {
        'document-uri': 'https://spinhobby.com/p/1',
        'violated-directive': 'img-src',
        'blocked-uri': 'data:image/png;base64,AAAA',
      },
    })!;
    expect(v.blocked).toBe('data');
  });

  it('drops reports caused by browser extensions, and reports without a page or directive', () => {
    expect(
      parseCspReport({
        'csp-report': {
          'document-uri': 'https://spinhobby.com/',
          'violated-directive': 'script-src',
          'blocked-uri': 'chrome-extension://abc/inject.js',
        },
      }),
    ).toEqual([]);
    expect(
      parseCspReport({
        'csp-report': {
          'document-uri': 'https://spinhobby.com/',
          'violated-directive': 'style-src',
          'source-file': 'moz-extension://abc/content.js',
        },
      }),
    ).toEqual([]);
    expect(parseCspReport({ 'csp-report': { 'blocked-uri': 'https://x.example' } })).toEqual([]);
    expect(parseCspReport({ 'csp-report': 'nonsense' })).toEqual([]);
  });

  it('takes at most 10 reports from a batch', () => {
    const report = {
      type: 'csp-violation',
      body: {
        documentURL: 'https://spinhobby.com/',
        effectiveDirective: 'img-src',
        blockedURL: 'https://x.example/a.png',
      },
    };
    expect(parseCspReport(Array.from({ length: 50 }, () => report))).toHaveLength(10);
  });

  it('gives null for anything that is not a CSP report', () => {
    expect(parseCspReport({ message: 'hi' })).toBeNull();
    expect(parseCspReport(null)).toBeNull();
    expect(parseCspReport('text')).toBeNull();
  });
});
