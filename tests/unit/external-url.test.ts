import { describe, expect, it } from 'vitest';

import { webUrl } from '../../src/main/externalUrl';

describe('webUrl', () => {
  it('returns the normalised href for http and https', () => {
    expect(webUrl('http://example.com/a?b=1')).toBe('http://example.com/a?b=1');
    expect(webUrl('https://example.com')).toBe('https://example.com/');
    expect(webUrl('HTTPS://EXAMPLE.COM')).toBe('https://example.com/');
  });

  it('normalises surrounding whitespace and embedded tabs', () => {
    expect(webUrl('  https://example.com/a \n')).toBe('https://example.com/a');
    expect(webUrl('https://exa\tmple.com/p\tq')).toBe('https://example.com/pq');
  });

  it('rejects userinfo lookalikes', () => {
    expect(webUrl('https://google.com@evil.com/')).toBeNull();
    expect(webUrl('https://user:pass@example.com/')).toBeNull();
  });

  it('rejects other schemes, garbage, and non-strings', () => {
    for (const u of ['file:///C:/Windows/System32/calc.exe', 'javascript:alert(1)', 'ms-settings:', 'vscode://x/y', 'not a url', '', '//example.com']) {
      expect(webUrl(u)).toBeNull();
    }
    expect(webUrl(undefined)).toBeNull();
    expect(webUrl(42)).toBeNull();
    expect(webUrl(`https://example.com/${'a'.repeat(9000)}`)).toBeNull();
  });
});
