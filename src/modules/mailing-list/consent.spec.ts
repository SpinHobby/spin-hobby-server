import { afterEach, describe, expect, it } from 'vitest';
import { consentText, consentVersion } from './consent.js';

describe('the words of consent', () => {
  const before = process.env.SHOP_MAILING_ADDRESS;
  afterEach(() => {
    if (before === undefined) delete process.env.SHOP_MAILING_ADDRESS;
    else process.env.SHOP_MAILING_ADDRESS = before;
  });

  it('name the shop, where it is and how to reach it, and get a new version when they change', () => {
    delete process.env.SHOP_MAILING_ADDRESS;
    const plain = consentText();
    expect(plain).toContain('Spin Hobby (Calgary, Alberta, Canada; info@spinhobby.com)');
    expect(plain).toContain('unsubscribe at any time');
    process.env.SHOP_MAILING_ADDRESS = '123 Example St, Calgary, AB T2X 0X0';
    const withAddress = consentText();
    expect(withAddress).toContain(
      'Spin Hobby (123 Example St, Calgary, AB T2X 0X0; info@spinhobby.com)',
    );
    expect(consentVersion(plain)).toMatch(/^v1\.[0-9a-f]{8}$/);
    expect(consentVersion(withAddress)).not.toBe(consentVersion(plain));
    expect(consentVersion()).toBe(consentVersion(withAddress));
  });
});
