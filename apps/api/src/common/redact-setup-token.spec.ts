import {
  redactSetupTokenPath,
  redactSetupTokenText,
  SETUP_TOKEN_PLACEHOLDER,
} from './redact-setup-token.js';

// An obviously fictional token-shaped string. Do not "fix" it into a real one.
const FAKE_TOKEN = 'FAKE-INVITE-do-not-use-0123456789abcdefghijklmnopq';

describe('redactSetupTokenPath', () => {
  it.each([
    `/api/v1/auth/invite/${FAKE_TOKEN}`,
    `/api/v1/auth/invite/${FAKE_TOKEN}?x=${FAKE_TOKEN}`,
    `/api/v1/AUTH/Invite/${FAKE_TOKEN}`,
    `/api/v1//auth//invite//${FAKE_TOKEN}`,
    `/api/v1/auth%2Finvite%2F${FAKE_TOKEN}`,
    `/api/v1/auth/%69nvite/${FAKE_TOKEN}`,
    // The web page that carries the token in its own path.
    `/setup/${FAKE_TOKEN}`,
    `/setup/${FAKE_TOKEN}?next=/`,
    `//setup//${FAKE_TOKEN}`,
    `/%73etup/${FAKE_TOKEN}`,
  ])('rewrites the token: %s', (target) => {
    const out = redactSetupTokenPath(target);
    expect(out).not.toContain(FAKE_TOKEN);
    expect(out).toContain(SETUP_TOKEN_PLACEHOLDER);
  });

  it('keeps the route shape so logs stay useful', () => {
    expect(redactSetupTokenPath(`/api/v1/auth/invite/${FAKE_TOKEN}`)).toBe(
      '/api/v1/auth/invite/[redacted]',
    );
    expect(redactSetupTokenPath(`/setup/${FAKE_TOKEN}`)).toBe('/setup/[redacted]');
  });

  it('leaves neighbouring and unrelated routes alone', () => {
    for (const target of [
      '/api/v1/auth/accept-invite',
      '/api/v1/auth/invite',
      '/api/v1/auth/mfa/setup?x=1',
      '/mfa/setup',
      '/setup',
      '/api/v1/health?verbose=1',
      '/api/%zz',
    ]) {
      expect(redactSetupTokenPath(target)).toBe(target);
    }
  });

  it('passes undefined through', () => {
    expect(redactSetupTokenPath(undefined)).toBeUndefined();
  });

  it('does not throw on malformed percent-encoding', () => {
    expect(redactSetupTokenPath('/api/v1/auth/invite/%zz')).toBe('/api/v1/auth/invite/[redacted]');
  });
});

describe('redactSetupTokenText', () => {
  it.each([
    [`Cannot POST /api/v1/auth/invite/${FAKE_TOKEN}`, 'Cannot POST /api/v1/auth/invite/[redacted]'],
    [`see "/setup/${FAKE_TOKEN}".`, 'see "/setup/[redacted]".'],
    [
      `open https://weavestream.example/setup/${FAKE_TOKEN}, please`,
      'open https://weavestream.example/setup/[redacted], please',
    ],
    [`Cannot GET /%73etup/${FAKE_TOKEN}`, 'Cannot GET /setup/[redacted]'],
  ])('redacts inside text: %s', (text, expected) => {
    expect(redactSetupTokenText(text)).toBe(expected);
  });

  it('leaves other text untouched', () => {
    for (const text of [
      'Cannot GET /api/v1/companies/abc',
      'either/or is fine; see https://weavestream.example/docs?a=1.',
      'Unauthorized',
    ]) {
      expect(redactSetupTokenText(text)).toBe(text);
    }
    expect(redactSetupTokenText(undefined)).toBeUndefined();
  });

  it('keeps every other character where it was', () => {
    expect(redactSetupTokenText(`  a\t/setup/${FAKE_TOKEN}\n (\u0130/auth/invite/${FAKE_TOKEN}) `)).toBe(
      '  a\t/setup/[redacted]\n (\u0130/auth/invite/[redacted]) ',
    );
  });

  it('redacts a URL whose separators are encoded', () => {
    expect(
      redactSetupTokenText(`https://weavestream.example%2Fsetup%2F${FAKE_TOKEN}`),
    ).not.toContain(FAKE_TOKEN);
  });

  // A request path can be this long and its content is the caller's. The
  // bound is generous: one pass takes a few milliseconds, a pattern that
  // backtracks over the input takes seconds.
  const SIZE = 64 * 1024;
  it.each<[string, string]>([
    ['one long word with no slash', 'a'.repeat(SIZE)],
    ['a run of slashes', '/'.repeat(SIZE)],
    ['a run of closing punctuation', `/${')'.repeat(SIZE)}x`],
    ['repeated origins', '://'.repeat(SIZE / 4)],
    ['repeated percent signs', `${'%'.repeat(SIZE)}/`],
    ['repeated encoded slashes', '%2f'.repeat(SIZE / 3)],
    ['repeated route prefixes', '/auth//'.repeat(SIZE / 8)],
    ['whitespace', ' '.repeat(SIZE)],
  ])('stays linear on 64 KB of input: %s', (_label, text) => {
    const started = performance.now();
    redactSetupTokenText(text);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
