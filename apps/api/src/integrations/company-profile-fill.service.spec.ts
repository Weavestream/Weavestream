import { DriverAuthError } from './drivers/integration-driver.js';
import { IntegrationCompanyProfileService, decideProfileColumn, profileChecksum, profileFillWarning, profileValue } from './company-profile-fill.service.js';

const sum = profileChecksum;

describe('decideProfileColumn (preserve_manual)', () => {
  it.each([
    ['fills a blank', null, 'new', undefined, 'write'],
    ['leaves a cleared field empty', null, 'new', sum('old'), 'keep'],
    ['leaves a cleared field empty (same value)', '', 'old', sum('old'), 'keep'],
    ['follows the source while nobody edited it', 'old', 'new', sum('old'), 'write'],
    ['keeps a hand edit', 'typed', 'new', sum('old'), 'keep'],
    ['keeps a value from before the fill', 'typed', 'new', undefined, 'keep'],
    ['treats an equal value from before the fill as hand-owned', 'same', 'same', undefined, 'keep'],
    ['treats a hand edit that equals the source as hand-owned', 'same', 'same', sum('old'), 'keep'],
    ['leaves an unchanged value alone', 'same', 'same', sum('same'), 'skip'],
    ['an empty source never clears', 'typed', null, sum('typed'), 'skip'],
  ])('%s', (_n, current, source, baseline, want) => {
    expect(decideProfileColumn(current, source, baseline)).toBe(want);
  });
});

describe('profileValue', () => {
  it('drops values the company form would refuse and normalises the website', () => {
    expect(profileValue('phone', 'call me')).toBeNull();
    expect(profileValue('website', 'example.com')).toBe('https://example.com');
    expect(profileValue('website', 'javascript:alert(1)')).toBeNull();
    expect(profileValue('city', '  ')).toBeNull();
  });

  it('never keeps a value that looks like a credential', () => {
    expect(profileValue('website', 'https://example.com/?access_token=ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBeNull();
    expect(profileValue('city', 'Example Town')).toBe('Example Town');
  });
});

function setup(over: { company?: Record<string, unknown>; checksums?: Record<string, string>; enabled?: boolean; fill?: boolean; archived?: boolean; raced?: boolean; optedOutMeanwhile?: boolean; actorAllowed?: boolean; facts?: Record<string, string> | null } = {}) {
  const company: Record<string, any> = { id: 'co', archivedAt: null, updatedAt: new Date(1), phone: null, website: null, addressLine1: null, addressLine2: null, city: null, region: null, postalCode: null, country: null, ...over.company };
  const mapping: Record<string, any> = { profileFillChecksums: over.checksums ?? {} };
  const tx = {
    company: { findUnique: async () => ({ ...company }), updateMany: jest.fn(async ({ data }: any) => { if (over.raced) return { count: 0 }; Object.assign(company, data); return { count: 1 }; }) },
    integrationCompanyMapping: {
      findFirst: async () => ({ ...mapping }),
      // An opt-out that commits while the source is read: the row no longer matches.
      updateMany: jest.fn(async ({ data }: any) => { if (over.optedOutMeanwhile) return { count: 0 }; Object.assign(mapping, data); return { count: 1 }; }),
    },
  };
  const prisma = {
    integrationCompanyMapping: { findUnique: async () => ({ id: 'm', companyId: 'co', externalOrgId: '101', integrationId: 'int', enabled: over.enabled ?? true, profileFillEnabled: over.fill ?? true, integration: { driver: 'halopsa' }, company: { archivedAt: over.archived ? new Date() : null } }) },
    // Rolls back like the database: a throw restores what the callback changed.
    $transaction: async (cb: (t: unknown) => unknown) => {
      const saved = { company: { ...company }, mapping: { ...mapping } };
      try {
        return await cb(tx);
      } catch (e) {
        Object.assign(company, saved.company);
        Object.assign(mapping, saved.mapping);
        throw e;
      }
    },
  };
  const fetchCompanyProfile = jest.fn(async () => (over.facts === undefined ? { phone: '+442079460000', city: 'Example Town' } : over.facts));
  const drivers = { has: () => true, kindOf: () => 'pull', get: () => ({ descriptor: { capabilities: { companyProfile: true } }, fetchCompanyProfile }) };
  const audit = {
    logWithClient: jest.fn(),
    assertIntegrationActor: jest.fn(async () => { if (over.actorAllowed === false) throw new Error('not allowed'); }),
  };
  const service = new IntegrationCompanyProfileService(prisma as never, { loadDriverContext: async () => ({ config: {}, secret: {} }) } as never, drivers as never, audit as never, { values: {} } as never);
  return { service, company, mapping, tx, audit, fetchCompanyProfile };
}

describe('IntegrationCompanyProfileService', () => {
  it('does nothing, and reads nothing from the source, unless the mapping opted in', async () => {
    for (const s of [setup({ fill: false }), setup({ enabled: false }), setup({ archived: true })]) {
      await expect(s.service.syncMapping('m', 'actor')).resolves.toEqual({ written: [], keptManual: [] });
      expect(s.fetchCompanyProfile).not.toHaveBeenCalled();
      expect(s.tx.company.updateMany).not.toHaveBeenCalled();
    }
  });

  it('fills blanks, keeps hand edits, and audits exactly what changed', async () => {
    const s = setup({ company: { city: 'Typed Town' } });
    await expect(s.service.syncMapping('m', 'actor')).resolves.toEqual({ written: ['phone'], keptManual: ['city'] });
    expect(s.company).toMatchObject({ phone: '+442079460000', city: 'Typed Town' });
    expect(s.audit.logWithClient).toHaveBeenCalledTimes(1);
    expect(s.audit.logWithClient.mock.calls[0]![1]).toMatchObject({ action: 'integration.company.profile_fill', actorId: 'actor', companyId: 'co', before: { phone: null }, after: { phone: '+442079460000' } });
    expect(s.audit.logWithClient.mock.calls[0]![1].before).not.toHaveProperty('city');
  });

  it('never overwrites a later hand edit, over several syncs', async () => {
    const s = setup();
    await s.service.syncMapping('m', 'actor');
    s.company['phone'] = '+442079469999';
    s.fetchCompanyProfile.mockResolvedValue({ phone: '+442079461111', city: 'New Town' });
    await expect(s.service.syncMapping('m', 'actor')).resolves.toEqual({ written: ['city'], keptManual: ['phone'] });
    await expect(s.service.syncMapping('m', 'actor')).resolves.toEqual({ written: [], keptManual: ['phone'] });
    expect(s.company).toMatchObject({ phone: '+442079469999', city: 'New Town' });
  });

  it('leaves a field empty after a person cleared it, over several syncs and a changed source', async () => {
    const s = setup();
    await s.service.syncMapping('m', 'actor');
    for (const cleared of [null, '']) {
      s.company['phone'] = cleared;
      s.fetchCompanyProfile.mockResolvedValue({ phone: '+442079461111', city: 'Example Town' });
      for (let i = 0; i < 2; i += 1) await expect(s.service.syncMapping('m', 'actor')).resolves.toEqual({ written: [], keptManual: ['phone'] });
      expect(s.company['phone']).toBe(cleared);
    }
  });

  it('never overwrites a value that was there before the fill, even one equal to the source at first', async () => {
    const s = setup({ company: { phone: '+442079460000' } });
    await expect(s.service.syncMapping('m', 'actor')).resolves.toEqual({ written: ['city'], keptManual: ['phone'] });
    expect(Object.keys(s.mapping['profileFillChecksums'])).toEqual(['city']);
    s.fetchCompanyProfile.mockResolvedValue({ phone: '+442079461111', city: 'Example Town' });
    await expect(s.service.syncMapping('m', 'actor')).resolves.toEqual({ written: [], keptManual: ['phone'] });
    expect(s.company['phone']).toBe('+442079460000');
  });

  it('loses to a concurrent edit: no write, no audit, no new baseline', async () => {
    const s = setup({ raced: true });
    await expect(s.service.syncMapping('m', 'actor')).resolves.toMatchObject({ written: [] });
    expect(s.tx.company.updateMany.mock.calls[0]![0].where).toMatchObject({ id: 'co', updatedAt: new Date(1), archivedAt: null });
    expect(s.audit.logWithClient).not.toHaveBeenCalled();
    expect(s.mapping['profileFillChecksums']).toEqual({});
  });

  it('reads and writes nothing for an actor the sync runner would refuse', async () => {
    for (const [s, actor] of [[setup({ actorAllowed: false }), 'actor'], [setup(), null]] as const) {
      await expect(s.service.syncMapping('m', actor)).resolves.toEqual({ written: [], keptManual: [] });
      expect(s.fetchCompanyProfile).not.toHaveBeenCalled();
      expect(s.tx.company.updateMany).not.toHaveBeenCalled();
    }
  });

  it('writes nothing when the fill is turned off while the source is read', async () => {
    const s = setup({ optedOutMeanwhile: true });
    await expect(s.service.syncMapping('m', 'actor')).resolves.toMatchObject({ written: [] });
    expect(s.tx.company.updateMany).not.toHaveBeenCalled();
    expect(s.audit.logWithClient).not.toHaveBeenCalled();
  });

  it('writes nothing when the source has no profile', async () => {
    const s = setup({ facts: null });
    await s.service.syncMapping('m', 'actor');
    expect(s.tx.company.updateMany).not.toHaveBeenCalled();
  });

  it('warnings carry fixed driver text only', () => {
    expect(profileFillWarning(new Error('db host 10.0.0.1'))).not.toContain('10.0.0.1');
    expect(profileFillWarning(new DriverAuthError('Fixed text.'))).toContain('Fixed text.');
  });
});
