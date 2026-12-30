import { BadRequestException, ConflictException, ForbiddenException, HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DriverAuthError, DriverRateLimitError, DriverResourceUnavailableError } from './drivers/integration-driver.js';
import { IntegrationCompanyMatchingService, buildSuggestions } from './company-matching.service.js';
import { MappingNotExclusiveError } from './company-mapping.service.js';

const company = (id: string, name: string, website: string | null = null, hosts: string[] = []) => ({ id, name, website, monitoredDomains: hosts.map((hostname) => ({ hostname })) });
const org = (externalId: string, name: string, aliases?: string[]) => ({ externalId, name, ...(aliases ? { aliases } : {}) });
const pick = (r: ReturnType<typeof buildSuggestions>) => r.suggestions.map((s) => [s.externalOrgId, s.companyId, s.tier, s.ambiguous]);

describe('buildSuggestions', () => {
  it('matches normalised names', () => {
    expect(pick(buildSuggestions([org('1', 'The Example Group Ltd')], [company('a', 'EXAMPLE GROUP LIMITED')], null))).toEqual([['1', 'a', 'name', false]]);
  });

  it('uses a top-level name only when it belongs to one organization', () => {
    const companies = [company('a', 'Example Holdings')];
    expect(pick(buildSuggestions([org('1', 'North', ['Example Holdings'])], companies, null))).toEqual([['1', 'a', 'name', true]]);
    // A grouping shared by several clients identifies none of them.
    const shared = buildSuggestions([org('1', 'North', ['Example Holdings']), org('2', 'South', ['Example Holdings'])], companies, null);
    expect(shared.suggestions).toEqual([]);
    expect(shared.unmatched.map((u) => u.externalOrgId)).toEqual(['1', '2']);
  });

  it('marks two companies for one organization, and two organizations for one company, as needing review', () => {
    expect(pick(buildSuggestions([org('1', 'Example')], [company('a', 'Example Ltd'), company('b', 'Example PLC')], null)).map((r) => r[3])).toEqual([true, true]);
    expect(pick(buildSuggestions([org('1', 'Example Ltd'), org('2', 'Example PLC')], [company('a', 'Example')], null)).map((r) => r[3])).toEqual([true, true]);
  });

  it('matches email domains against website and monitored domains, never shared mailbox providers', () => {
    const companies = [company('a', 'Alpha', 'https://www.example.com'), company('b', 'Beta', null, ['example.org', 'gmail.com'])];
    const domains = new Map([['1', ['example.com']], ['2', ['example.org']], ['3', ['gmail.com']]]);
    const r = buildSuggestions([org('1', 'One'), org('2', 'Two'), org('3', 'Three')], companies, domains);
    expect(pick(r)).toEqual([['1', 'a', 'domain', false], ['2', 'b', 'domain', false]]);
    expect(r.unmatched).toEqual([{ externalOrgId: '3', name: 'Three' }]);
    expect(buildSuggestions([org('1', 'One')], companies, null)).toMatchObject({ suggestions: [], domainTier: false });
  });

  it('marks a company that already holds another organization of this integration as needing review', () => {
    const r = buildSuggestions([org('2', 'Example Ltd')], [company('a', 'Example')], null, new Set(['a']));
    expect(pick(r)).toEqual([['2', 'a', 'name', true]]);
    expect(r.suggestions[0]!.reason).toContain('already mapped');
  });

  it('never matches empty folded names', () => {
    expect(buildSuggestions([org('1', '***')], [company('a', '***')], null).suggestions).toEqual([]);
  });

  it('suggests a close name as a fuzzy match with its score, not picked for the operator', () => {
    const r = buildSuggestions([org('1', 'Brightpath Systems')], [company('a', 'Brightpath Systems Europe')], null);
    expect(r.suggestions).toEqual([expect.objectContaining({ externalOrgId: '1', companyId: 'a', tier: 'fuzzy', ambiguous: false, reason: 'Similar name' })]);
    expect(r.suggestions[0]!.score).toBeGreaterThanOrEqual(0.75);
    expect(r.unmatched).toEqual([]);
  });

  it('lists a fuzzy tie as ambiguous, one suggestion per close company', () => {
    const r = buildSuggestions([org('1', 'Brightpath Systems')], [company('east', 'Brightpath Systems East'), company('west', 'Brightpath Systems West')], null);
    expect(pick(r)).toEqual([['1', 'east', 'fuzzy', true], ['1', 'west', 'fuzzy', true]]);
  });

  it('leaves an organization with no close name unmatched', () => {
    const r = buildSuggestions([org('1', 'Northwind Traders')], [company('a', 'Blue Harbour Holdings')], null);
    expect(r.suggestions).toEqual([]);
    expect(r.unmatched).toEqual([{ externalOrgId: '1', name: 'Northwind Traders' }]);
  });

  it('keeps an exact name match over a close one, with no fuzzy suggestion beside it', () => {
    const r = buildSuggestions([org('1', 'Acme')], [company('a', 'Acme'), company('b', 'Acme Systems')], null);
    expect(pick(r)).toEqual([['1', 'a', 'name', false]]);
  });

  it('flags a fuzzy match whose company is already mapped to another organization', () => {
    const r = buildSuggestions([org('1', 'Brightpath Systems')], [company('a', 'Brightpath Systems Europe')], null, new Set(['a']));
    expect(pick(r)).toEqual([['1', 'a', 'fuzzy', true]]);
    expect(r.suggestions[0]!.reason).toContain('already mapped');
  });
});

describe('IntegrationCompanyMatchingService', () => {
  const ALL = [company('a', 'Example'), company('b', 'Secret')];
  function setup(opts: { memberOf?: string[]; mapped?: string[]; createFails?: boolean | 'exclusive'; domains?: Map<string, string[]> | null | 'fails'; version?: () => number; mappingConflict?: boolean; failFor?: string; optIn?: boolean; listFails?: () => Error | null; profileFor?: (id: string) => unknown; profile?: Record<string, string> | 'fails'; companies?: ReturnType<typeof company>[]; orgs?: ReturnType<typeof org>[] } = {}) {
    const created: any[] = [];
    const mappingRows: any[] = [];
    const reads = { orgs: 0, domains: 0 };
    const companyFindMany = jest.fn(async ({ where }: any) => {
      if (where.integrationMappings) return (opts.mapped ?? []).length ? [{ id: 'a' }] : [];
      return (opts.companies ?? ALL).filter((c) => !where.id || where.id.in.includes(c.id));
    });
    const prisma: any = {
      integration: { findUnique: async () => ({ id: 'int', driver: 'halopsa' }) },
      integrationCompanyMapping: { findMany: async () => (opts.mapped ?? []).map((externalOrgId) => ({ externalOrgId })), updateMany: jest.fn(), create: jest.fn(async ({ data }: any) => {
        if (data.externalOrgId === opts.failFor) throw new Error('db host 10.0.0.1 went away');
        if (opts.mappingConflict) throw new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: '5.22.0' });
        mappingRows.push(data); return { id: 'm1', ...data };
      }) },
      membership: { findMany: async () => (opts.memberOf ?? []).map((companyId) => ({ companyId })), count: async () => 0 },
      company: { findMany: companyFindMany, findUnique: async () => null, create: jest.fn(async ({ data }: any) => { created.push(data); return { id: data.id ?? `new-${created.length}`, name: data.name, slug: data.slug }; }) },
    };
    // Rolls back what the callback created, like the database.
    prisma.$transaction = async (cb: any) => {
      const marks = [created.length, mappingRows.length];
      try { return await cb(prisma); } catch (e) { created.length = marks[0]!; mappingRows.length = marks[1]!; throw e; }
    };
    const driver: any = {
      key: 'halopsa', descriptor: { capabilities: { listSourceOrgs: true, ...(opts.optIn === false ? {} : { matchSuggestions: true }) } },
      listSourceOrgs: async () => { reads.orgs += 1; const failure = opts.listFails?.(); if (failure) throw failure; await new Promise((r) => setTimeout(r, 5)); return opts.orgs ?? [org('1', 'Example'), org('2', 'Secret'), org('3', 'Brand New Co')]; },
      ...(opts.domains !== undefined ? { listSourceOrgDomains: async () => { reads.domains += 1; if (opts.domains === 'fails') throw new Error('x'); return opts.domains; } } : {}),
      ...(opts.profileFor ? { fetchCompanyProfile: async (_c: unknown, id: string) => opts.profileFor!(id) } : {}),
      ...(opts.profile ? { fetchCompanyProfile: async () => { if (opts.profile === 'fails') throw new Error('x'); return opts.profile; } } : {}),
    };
    const mappings = { create: jest.fn(async () => { if (opts.createFails === 'exclusive') throw new MappingNotExclusiveError(); if (opts.createFails) throw new ConflictException(); return { id: 'm1' }; }) };
    const audit = { log: jest.fn(), logWithClient: jest.fn() };
    const service = new IntegrationCompanyMatchingService(
      prisma, { loadDriverContext: async (id: string) => ({ config: {}, secret: {}, integrationId: id, credentialVersion: opts.version?.() ?? 1 }) } as never,
      { kindOf: () => 'pull', get: () => driver } as never, mappings as never, { supports: () => !!opts.profile || !!opts.profileFor } as never, audit as never,
      { values: {} } as never,
    );
    return { service, mappings, created, mappingRows, reads, prisma, audit };
  }
  const admin = { id: 'u', role: 'SUPER_ADMIN', globalAccess: null } as never;
  const limited = { id: 'u', role: 'OPERATOR', globalAccess: 'NONE' } as never;
  const meta = { ip: '0.0.0.0', userAgent: 'test' };

  it('refuses an actor limited to some companies before reading the source', async () => {
    const { service, reads, mappings, created } = setup({ memberOf: ['a'] });
    await expect(service.suggest(limited, 'int')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.bulkCreate(limited, 'int', { mappings: [{ externalOrgId: '1', companyId: 'a' }] }, meta)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.createFromSource(limited, 'int', { externalOrgIds: ['3'], confirm: true }, meta)).rejects.toBeInstanceOf(ForbiddenException);
    expect(reads.orgs).toBe(0);
    expect(mappings.create).not.toHaveBeenCalled();
    expect(created).toEqual([]);
  });

  it('suggests every company to an actor with full access to them all', async () => {
    expect((await setup().service.suggest(admin, 'int')).suggestions.map((s) => s.companyId)).toEqual(['a', 'b']);
    const full = { id: 'u', role: 'OPERATOR', globalAccess: 'FULL' } as never;
    expect((await setup().service.suggest(full, 'int')).suggestions.map((s) => s.companyId)).toEqual(['a', 'b']);
  });

  it('suggests by name for a driver that lists orgs but reports no email domains', async () => {
    const r = await setup({ orgs: [org('1', 'Example Ltd'), org('2', 'Nowhere Co')] }).service.suggest(admin, 'int');
    expect(pick(r)).toEqual([['1', 'a', 'name', false]]);
    expect(r.domainTier).toBe(false);
  });

  it('leaves out organizations that are already mapped', async () => {
    expect((await setup({ mapped: ['1'] }).service.suggest(admin, 'int')).suggestions.map((s) => s.externalOrgId)).toEqual(['2']);
  });

  it('bulk accept refuses unknown companies, unknown organizations and mapped ones', async () => {
    const { service, mappings } = setup({ mapped: ['3'] });
    const r = await service.bulkCreate(admin, 'int', { mappings: [
      { externalOrgId: '1', companyId: 'a' }, { externalOrgId: '2', companyId: 'gone' }, { externalOrgId: '99', companyId: 'a' }, { externalOrgId: '3', companyId: 'a' },
    ] }, meta);
    expect(r.created).toBe(1);
    expect(r.skipped.map((s) => s.externalOrgId)).toEqual(['2', '99', '3']);
    expect(mappings.create).toHaveBeenCalledTimes(1);
    expect(new Set(r.skipped.map((s) => s.reason)).size).toBe(1);
  });

  it('refuses an exact match whose company was mapped to another organization meanwhile, and keeps a reviewed one', async () => {
    const { service, mappings } = setup({ mapped: ['3'] });
    const r = await service.bulkCreate(admin, 'int', { mappings: [
      { externalOrgId: '1', companyId: 'a', exclusive: true }, { externalOrgId: '2', companyId: 'a' },
    ] }, meta);
    expect(r.createdOrgIds).toEqual(['2']);
    expect(r.skipped).toEqual([{ externalOrgId: '1', reason: expect.stringContaining('Not an exact match') }]);
    expect(mappings.create).toHaveBeenCalledTimes(1);
  });

  it('says why when another request mapped the company first (checked under the lock)', async () => {
    const r = await setup({ createFails: 'exclusive' }).service.bulkCreate(admin, 'int', { mappings: [{ externalOrgId: '1', companyId: 'a', exclusive: true }] }, meta);
    expect(r.skipped).toEqual([{ externalOrgId: '1', reason: expect.stringContaining('Not an exact match') }]);
  });

  it('refuses an operator who may only read every company', async () => {
    const readonly = { id: 'u', role: 'OPERATOR', globalAccess: 'READONLY' } as never;
    await expect(setup().service.suggest(readonly, 'int')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('decides an exact match again from today\'s names, and saves only what still is one', async () => {
    const { service } = setup();
    // "Secret" does not match company "Example" (say it was renamed since the
    // suggestions were shown): refused as exact, though the ids still exist.
    const r = await service.bulkCreate(admin, 'int', { mappings: [
      { externalOrgId: '1', companyId: 'a', exclusive: true }, { externalOrgId: '2', companyId: 'a', exclusive: true },
    ] }, meta);
    expect(r.createdOrgIds).toEqual(['1']);
    expect(r.skipped).toEqual([{ externalOrgId: '2', reason: expect.stringContaining('Not an exact match') }]);
  });

  it('still reports the saved mappings when the summary audit row fails', async () => {
    const s = setup();
    s.audit.log.mockRejectedValueOnce(new Error('audit down'));
    await expect(s.service.bulkCreate(admin, 'int', { mappings: [{ externalOrgId: '1', companyId: 'a' }] }, meta)).resolves.toMatchObject({ created: 1, createdOrgIds: ['1'] });
  });

  it('reports a mapping someone else created meanwhile as skipped', async () => {
    const r = await setup({ createFails: true }).service.bulkCreate(admin, 'int', { mappings: [{ externalOrgId: '1', companyId: 'a' }] }, meta);
    expect(r).toEqual({ created: 0, createdOrgIds: [], skipped: [{ externalOrgId: '1', reason: expect.any(String) }] });
  });

  it('creates a company only for listed, unmapped organizations, audited, with the profile recorded as source-written', async () => {
    const { service, created, mappingRows, audit } = setup({ mapped: ['1'], profile: { phone: '+442079460000', website: 'example.com' } });
    const r = await service.createFromSource(admin, 'int', { externalOrgIds: ['3', '1', '99'], confirm: true }, meta);
    expect(r.created).toBe(1);
    expect(r.skipped.map((s) => s.externalOrgId)).toEqual(['1', '99']);
    expect(created).toEqual([expect.objectContaining({ name: 'Brand New Co', slug: 'brand-new', phone: '+442079460000', website: 'https://example.com' })]);
    expect(mappingRows).toEqual([expect.objectContaining({ companyId: created[0].id, externalOrgId: '3', externalOrgName: 'Brand New Co' })]);
    expect(Object.keys(mappingRows[0].profileFillChecksums)).toEqual(['phone', 'website']);
    // The fill itself stays off until the operator turns it on.
    expect(mappingRows[0]).not.toHaveProperty('profileFillEnabled');
    expect(audit.logWithClient.mock.calls.map((c) => c[1].action)).toEqual(['company.create', 'integration.company.created_from_source', 'integration.company_mapping.create']);
  });

  it('reports what happened to each organization when one of them fails', async () => {
    const { service, created } = setup({ failFor: '2', companies: [] });
    const r = await service.createFromSource(admin, 'int', { externalOrgIds: ['1', '2', '3'], confirm: true }, meta);
    expect(r).toEqual({ created: 2, createdOrgIds: ['1', '3'], skipped: [{ externalOrgId: '2', reason: expect.stringContaining('could not be created') }] });
    expect(JSON.stringify(r)).not.toContain('10.0.0.1');
    expect(created).toHaveLength(2);
  });

  it('keeps what it created when the source starts rate limiting, and says what was not tried', async () => {
    const { service } = setup({ companies: [], profileFor: (id) => { if (id === '2') throw new DriverRateLimitError('slow down'); return null; } });
    const r = await service.createFromSource(admin, 'int', { externalOrgIds: ['1', '2', '3'], confirm: true }, meta);
    expect(r.createdOrgIds).toEqual(['1']);
    expect(r.skipped.map((s) => s.externalOrgId)).toEqual(['2', '3']);
    for (const s of r.skipped) expect(s.reason).toContain('rate limiting');
  });

  it('reads the source once for a whole series of requests, and the domains only for creating companies', async () => {
    const { service, reads } = setup({ domains: new Map(), companies: [] });
    for (const id of ['1', '2']) await service.createFromSource(admin, 'int', { externalOrgIds: [id], confirm: true }, meta);
    await service.bulkCreate(admin, 'int', { mappings: [{ externalOrgId: '3', companyId: 'a' }] }, meta);
    expect(reads).toEqual({ orgs: 1, domains: 1 });
  });

  it('refuses a driver that did not opt in to match suggestions, before reading the source', async () => {
    const { service, reads, created } = setup({ optIn: false });
    await expect(service.suggest(admin, 'int')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.bulkCreate(admin, 'int', { mappings: [{ externalOrgId: '1', companyId: 'a' }] }, meta)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.createFromSource(admin, 'int', { externalOrgIds: ['3'], confirm: true }, meta)).rejects.toBeInstanceOf(BadRequestException);
    expect(reads.orgs).toBe(0);
    expect(created).toEqual([]);
  });

  it.each([
    ['rate limit', () => new DriverRateLimitError('slow down'), 429, 'rate limiting'],
    ['refused credentials', () => new DriverAuthError('Halo did not accept the Client ID and Secret.'), 400, 'did not accept'],
    ['missing permission', () => new DriverResourceUnavailableError('The API agent needs the Customers read role.'), 400, 'Customers read role'],
  ])('says the real cause when the source list fails: %s', async (_label, error, status, text) => {
    const failure = await setup({ listFails: error }).service.suggest(admin, 'int').then(() => null, (e: unknown) => e as HttpException);
    expect(failure).toBeInstanceOf(HttpException);
    expect(failure!.getStatus()).toBe(status);
    expect(failure!.message).toContain(text);
  });

  it('does not hide an unexpected failure behind a source message', async () => {
    const broken = new Error('db host 10.0.0.1');
    await expect(setup({ listFails: () => broken }).service.suggest(admin, 'int')).rejects.toBe(broken);
  });

  it('creates no company for an organization a Weavestream company matches today, nor two of one name', async () => {
    const { service, created } = setup({ orgs: [org('1', 'Example'), org('3', 'Brand New Co'), org('4', 'Brand New Co Ltd')] });
    const r = await service.createFromSource(admin, 'int', { externalOrgIds: ['1', '3', '4'], confirm: true }, meta);
    expect(r.createdOrgIds).toEqual(['3']);
    expect(r.skipped).toEqual([
      { externalOrgId: '1', reason: expect.stringContaining('now matches') },
      { externalOrgId: '4', reason: expect.stringContaining('now matches') },
    ]);
    expect(created.map((c) => c.name)).toEqual(['Brand New Co']);
  });

  it('judges "no matching company" by the rules of the suggestions: shared top-level names, and known domains', async () => {
    const shared = [org('5', 'North Site', ['Group']), org('6', 'South Site', ['Group'])];
    const one = setup({ orgs: shared, companies: [company('g', 'Group')] });
    // Only one of the two is picked: the top-level name stays shared, so no match.
    await expect(one.service.createFromSource(admin, 'int', { externalOrgIds: ['5'], confirm: true }, meta)).resolves.toMatchObject({ createdOrgIds: ['5'] });

    const byDomain = setup({ orgs: [org('7', 'Seventh')], companies: [company('d', 'Other Name', 'https://seventh.example')], domains: new Map([['7', ['seventh.example']]]) });
    // No suggestion read on this process: the create reads the domains itself.
    const r = await byDomain.service.createFromSource(admin, 'int', { externalOrgIds: ['7'], confirm: true }, meta);
    expect(r).toMatchObject({ created: 0, skipped: [{ externalOrgId: '7', reason: expect.stringContaining('now matches') }] });
  });

  it('still creates the company by name when the profile cannot be read', async () => {
    const { service, created } = setup({ profile: 'fails' });
    await expect(service.createFromSource(admin, 'int', { externalOrgIds: ['3'], confirm: true }, meta)).resolves.toMatchObject({ created: 1 });
    expect(created[0]).not.toHaveProperty('phone');
  });

  it('leaves no company behind when the organization was mapped meanwhile', async () => {
    const { service, created } = setup({ mappingConflict: true });
    const r = await service.createFromSource(admin, 'int', { externalOrgIds: ['3'], confirm: true }, meta);
    expect(r).toMatchObject({ created: 0, skipped: [{ externalOrgId: '3' }] });
    expect(created).toEqual([]);
  });

  describe('source reads for suggestions', () => {
    it('one read at a time per integration, reused for a short while, for every actor', async () => {
      const { service, reads } = setup({ memberOf: ['a'], domains: new Map() });
      const [all] = await Promise.all([service.suggest(admin, 'int'), service.suggest(admin, 'int')]);
      await service.suggest(admin, 'int');
      expect(reads).toEqual({ orgs: 1, domains: 1 });
      expect(all.suggestions.map((s) => s.companyId)).toEqual(['a', 'b']);
      // A warm cache opens nothing to an actor who may not see it.
      await expect(service.suggest(limited, 'int')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('reads again after the cache expires, for another integration, and after a credential change', async () => {
      let version = 1;
      const { service, reads } = setup({ version: () => version });
      await service.suggest(admin, 'int');
      await service.suggest(admin, 'int-2');
      expect(reads.orgs).toBe(2);
      version = 2;
      await service.suggest(admin, 'int');
      expect(reads.orgs).toBe(3);
      const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
      await service.suggest(admin, 'int');
      now.mockRestore();
      expect(reads.orgs).toBe(4);
    });

    it('still answers by name when the domain read hits its cap or fails', async () => {
      for (const domains of [null, 'fails'] as const) {
        const r = await setup({ domains }).service.suggest(admin, 'int');
        expect(r).toMatchObject({ domainTier: false });
        expect(r.suggestions.map((s) => s.companyId)).toEqual(['a', 'b']);
      }
    });

    it('does not cache a failed read', async () => {
      const { service, prisma, reads } = setup();
      const { drivers } = service as unknown as { drivers: { get: () => { listSourceOrgs: () => Promise<unknown> } } };
      const driver = drivers.get();
      const ok = driver.listSourceOrgs;
      driver.listSourceOrgs = async () => { throw new Error('down'); };
      await expect(service.suggest(admin, 'int')).rejects.toThrow('down');
      driver.listSourceOrgs = ok;
      await expect(service.suggest(admin, 'int')).resolves.toMatchObject({ domainTier: false });
      expect(reads.orgs).toBe(1);
      expect(prisma).toBeDefined();
    });
  });
});
