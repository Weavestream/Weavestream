import { registrarExpiry } from './registrar-expiry.js';

const EXPIRES = new Date('2026-12-01T00:00:00Z');
const domain = (p: Partial<Parameters<typeof registrarExpiry>[0]> = {}) => ({
  registrarExpiresAt: EXPIRES,
  registrarStatuses: ['active'],
  registrarMissingSince: null,
  integrationId: 'int-1',
  ...p,
});

describe('registrarExpiry', () => {
  it('trusts Cloudflare for a domain it holds', () => {
    expect(registrarExpiry(domain())).toEqual({ expiresAt: EXPIRES, lapsed: false });
  });

  it.each(['expired', 'redemption_period', 'pending_delete'])(
    'reports %s as lapsed, also after Cloudflare dropped the registration',
    (status) => {
      const lapsed = { expiresAt: EXPIRES, lapsed: true };
      expect(registrarExpiry(domain({ registrarStatuses: [status] }))).toEqual(lapsed);
      expect(
        registrarExpiry(domain({ registrarStatuses: [status], registrarMissingSince: new Date() })),
      ).toEqual(lapsed);
    },
  );

  it.each([
    ['the domain left the account while active', { registrarMissingSince: new Date() }],
    ['only its DNS zone is on Cloudflare', { registrarExpiresAt: null, registrarStatuses: [] }],
    ['the integration was deleted', { integrationId: null }],
  ])('leaves the expiry to WHOIS when %s', (_name, p) => {
    expect(registrarExpiry(domain(p))).toBeNull();
  });
});
