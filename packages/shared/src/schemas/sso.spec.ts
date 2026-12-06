import {
  isSsoErrorCode,
  SSO_ERROR_CODES,
  ssoConfigSchema,
  ssoSettingsSchema,
  testSsoSettingsSchema,
  updateSsoSettingsSchema,
} from './sso.js';

describe('ssoConfigSchema', () => {
  it('carries only what the sign-in page needs', () => {
    expect(Object.keys(ssoConfigSchema.shape).sort()).toEqual(['enabled', 'localLoginEnabled', 'providerName']);
  });

  it('rejects a payload with the wrong types', () => {
    expect(ssoConfigSchema.safeParse({ enabled: 'yes', providerName: 'x', localLoginEnabled: true }).success).toBe(false);
  });
});

describe('isSsoErrorCode', () => {
  it.each([...SSO_ERROR_CODES])('accepts %s', (code) => {
    expect(isSsoErrorCode(code)).toBe(true);
  });

  it.each(['', 'denied', 'NO_ACCOUNT', null, undefined, 42])('rejects %p', (value) => {
    expect(isSsoErrorCode(value)).toBe(false);
  });
});

describe('updateSsoSettingsSchema', () => {
  // Every save names the revision the form loaded.
  const parse = (v: Record<string, unknown>) =>
    updateSsoSettingsSchema.parse({ expectedUpdatedAt: null, ...v });
  const ok = (v: Record<string, unknown>) =>
    updateSsoSettingsSchema.safeParse({ expectedUpdatedAt: null, ...v }).success;

  it('requires at least one field besides the revision', () => {
    expect(ok({})).toBe(false);
  });

  it('requires the revision the form loaded, null or an ISO time', () => {
    expect(updateSsoSettingsSchema.safeParse({ enabled: true }).success).toBe(false);
    expect(ok({ enabled: true, expectedUpdatedAt: '2026-11-01T10:00:00.000Z' })).toBe(true);
    expect(ok({ enabled: true, expectedUpdatedAt: 'yesterday' })).toBe(false);
  });

  it('trims text and turns empty optional text into null', () => {
    const r = parse({
      issuer: '  https://idp.example.test/x  ',
      allowedTenantId: '   ',
      clientId: '',
    });
    expect(r.issuer).toBe('https://idp.example.test/x');
    expect(r.allowedTenantId).toBeNull();
    expect(r.clientId).toBeNull();
  });

  it('keeps an omitted client secret omitted (keep) and rejects an empty one', () => {
    expect('clientSecret' in parse({ enabled: true })).toBe(false);
    expect(ok({ clientSecret: '' })).toBe(false);
  });

  it('refuses setting and clearing the secret together', () => {
    expect(ok({ clientSecret: 'x', clearClientSecret: true })).toBe(false);
    expect(ok({ clearClientSecret: true })).toBe(true);
  });

  it('requires a provider name when one is sent, and caps its length', () => {
    expect(ok({ providerName: '  ' })).toBe(false);
    expect(ok({ providerName: 'x'.repeat(61) })).toBe(false);
  });
});

describe('ssoSettingsSchema', () => {
  it('has no field that could carry the client secret', () => {
    const keys = Object.keys(ssoSettingsSchema.shape);
    expect(keys).toContain('clientSecretSet');
    expect(keys).not.toContain('clientSecret');
    expect(keys.some((k) => /ciphertext/i.test(k))).toBe(false);
  });
});

describe('testSsoSettingsSchema', () => {
  it('accepts an empty body (test the saved issuer)', () => {
    expect(testSsoSettingsSchema.parse({})).toEqual({});
  });
});
