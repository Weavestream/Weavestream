import { effectiveSession } from './session-policy.js';

const ON = { localLoginEnabled: true, trustIdpMfa: true };
const row = (o: Partial<{ authMethod: string; idpMfa: boolean; mfaPending: boolean }> = {}) => ({
  authMethod: 'password',
  idpMfa: false,
  mfaPending: false,
  ...o,
});

describe('effectiveSession', () => {
  it('passes an ordinary password session through unchanged', () => {
    expect(effectiveSession(row(), { role: 'TECHNICIAN' }, ON)).toEqual({
      allowed: true,
      authMethod: 'password',
      idpMfa: false,
      mfaPending: false,
    });
  });

  it('refuses a password session once password sign-in is off, except for SUPER_ADMIN', () => {
    const off = { ...ON, localLoginEnabled: false };
    expect(effectiveSession(row(), { role: 'ADMIN' }, off).allowed).toBe(false);
    expect(effectiveSession(row(), { role: 'SUPER_ADMIN' }, off).allowed).toBe(true);
    expect(effectiveSession(row({ authMethod: 'sso' }), { role: 'ADMIN' }, off).allowed).toBe(true);
  });

  it('counts provider MFA only while it is trusted', () => {
    const sso = row({ authMethod: 'sso', idpMfa: true });
    expect(effectiveSession(sso, { role: 'ADMIN' }, ON)).toMatchObject({
      idpMfa: true,
      mfaPending: false,
    });
    expect(effectiveSession(sso, { role: 'ADMIN' }, { ...ON, trustIdpMfa: false })).toMatchObject({
      idpMfa: false,
      mfaPending: true,
    });
  });

  it('keeps a stored pending challenge pending', () => {
    expect(effectiveSession(row({ mfaPending: true }), { role: 'ADMIN' }, ON).mfaPending).toBe(
      true,
    );
  });

  it('treats an unknown method as a password session', () => {
    const off = { ...ON, localLoginEnabled: false };
    expect(effectiveSession(row({ authMethod: 'x' }), { role: 'ADMIN' }, off)).toMatchObject({
      allowed: false,
      authMethod: 'password',
    });
  });
});
