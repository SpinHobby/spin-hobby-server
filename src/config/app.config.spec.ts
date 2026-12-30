import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  apiDocsEnabled,
  gleamshelfSiteOrigin,
  originAllowed,
  shopAssistantEnabled,
} from './app.config.js';

describe('originAllowed', () => {
  afterEach(() => {
    delete process.env.ALLOWED_ORIGINS;
  });

  it('always allows the storefront and exact ALLOWED_ORIGINS entries', () => {
    process.env.ALLOWED_ORIGINS = 'https://staging--spinhobby.netlify.app';
    expect(originAllowed('https://spinhobby.com')).toBe(true);
    expect(originAllowed('https://staging--spinhobby.netlify.app')).toBe(true);
    expect(originAllowed('https://evil.example')).toBe(false);
  });

  it('matches one subdomain label for * entries and nothing more', () => {
    process.env.ALLOWED_ORIGINS = 'https://*--spinhobby.netlify.app';
    expect(originAllowed('https://deploy-preview-12--spinhobby.netlify.app')).toBe(true);
    expect(originAllowed('https://a.b--spinhobby.netlify.app')).toBe(false);
    expect(originAllowed('https://x--spinhobby.netlify.app.evil.com')).toBe(false);
    expect(originAllowed('https://x--spinhobbyXnetlify.app')).toBe(false);
  });
});

describe('gleamshelfSiteOrigin', () => {
  afterEach(() => {
    delete process.env.GLEAMSHELF_SITE_ORIGINS;
  });

  it('is gleamshelf.com and GLEAMSHELF_SITE_ORIGINS, and is not a storefront origin', () => {
    process.env.GLEAMSHELF_SITE_ORIGINS = 'https://*--gleamshelf.netlify.app';
    expect(gleamshelfSiteOrigin('https://gleamshelf.com')).toBe(true);
    expect(gleamshelfSiteOrigin('https://www.gleamshelf.com')).toBe(true);
    expect(gleamshelfSiteOrigin('https://deploy-preview-3--gleamshelf.netlify.app')).toBe(true);
    expect(gleamshelfSiteOrigin('https://gleamshelf.com.evil.example')).toBe(false);
    expect(originAllowed('https://gleamshelf.com')).toBe(false);
  });
});

describe('apiDocsEnabled', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { where: 'local', NODE_ENV: 'development', APP_ENV: '', API_DOCS: '', served: true },
    { where: 'local', NODE_ENV: 'development', APP_ENV: '', API_DOCS: 'off', served: true },
    { where: 'tests', NODE_ENV: 'test', APP_ENV: '', API_DOCS: '', served: true },
    { where: 'staging', NODE_ENV: 'production', APP_ENV: 'staging', API_DOCS: '', served: false },
    {
      where: 'staging',
      NODE_ENV: 'production',
      APP_ENV: 'staging',
      API_DOCS: 'yes',
      served: false,
    },
    { where: 'staging', NODE_ENV: 'production', APP_ENV: 'staging', API_DOCS: 'on', served: true },
    { where: 'staging', NODE_ENV: '', APP_ENV: 'staging', API_DOCS: '', served: false },
    { where: 'the live site', NODE_ENV: 'production', APP_ENV: '', API_DOCS: '', served: false },
    { where: 'the live site', NODE_ENV: 'production', APP_ENV: '', API_DOCS: 'on', served: false },
  ])(
    'on $where (NODE_ENV="$NODE_ENV") with API_DOCS="$API_DOCS": $served',
    ({ NODE_ENV, APP_ENV, API_DOCS, served }) => {
      vi.stubEnv('NODE_ENV', NODE_ENV);
      vi.stubEnv('APP_ENV', APP_ENV);
      vi.stubEnv('API_DOCS', API_DOCS);
      expect(apiDocsEnabled()).toBe(served);
    },
  );
});

describe('shopAssistantEnabled', () => {
  const keep = { ...process.env };
  afterEach(() => {
    process.env = { ...keep };
  });
  const with_ = (vars: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(vars))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    return shopAssistantEnabled();
  };

  it('is on locally and on staging (which also runs as NODE_ENV=production), off on the live site, unless SHOP_ASSISTANT says', () => {
    expect(with_({ NODE_ENV: 'development', APP_ENV: undefined, SHOP_ASSISTANT: undefined })).toBe(
      true,
    );
    expect(with_({ NODE_ENV: 'production', APP_ENV: 'staging', SHOP_ASSISTANT: undefined })).toBe(
      true,
    );
    expect(with_({ NODE_ENV: 'production', APP_ENV: undefined, SHOP_ASSISTANT: undefined })).toBe(
      false,
    );
    expect(with_({ NODE_ENV: 'production', APP_ENV: undefined, SHOP_ASSISTANT: 'on' })).toBe(true);
    expect(with_({ NODE_ENV: 'production', APP_ENV: 'staging', SHOP_ASSISTANT: 'off' })).toBe(
      false,
    );
  });
});
