import {
  bulkCreateMappingsSchema,
  createCompaniesFromSourceSchema,
  domainOf,
  integrationResolveQuerySchema,
  normalizeCompanyName,
} from './integration-matching.js';

describe('normalizeCompanyName', () => {
  it.each([
    ['Example Group Ltd', 'example group'],
    ['EXAMPLE GROUP LIMITED', 'example group'],
    ['The Example Group plc', 'example group'],
    ['Example-Group, Ltd.', 'example group'],
    ['Smith & Sons Ltd', 'smith and sons'],
    ['Smith and Sons Limited', 'smith and sons'],
    ['Café Example LLP', 'cafe example'],
    ['The', 'the'],
    ['Ltd', 'ltd'],
    ['  ', ''],
  ])('%s -> %s', (raw, folded) => {
    expect(normalizeCompanyName(raw)).toBe(folded);
  });

  it('keeps distinct names distinct', () => {
    expect(normalizeCompanyName('Example North Ltd')).not.toBe(normalizeCompanyName('Example South Ltd'));
  });
});

describe('domainOf', () => {
  it.each([
    ['person@Example.COM', 'example.com'],
    ['https://www.example.co.uk/contact', 'example.co.uk'],
    ['example.org', 'example.org'],
    ['http://example.net:8080', 'example.net'],
    ['https://acme.example/contact?to=ops@other.example', 'acme.example'],
    ['acme.example/contact?to=ops@other.example', 'acme.example'],
    ['https://user@acme.example:8443/', 'acme.example'],
    ['not a domain', null],
    ['person@localhost', null],
    ['', null],
  ])('%s -> %s', (raw, host) => {
    expect(domainOf(raw)).toBe(host);
  });
});

describe('integrationResolveQuerySchema', () => {
  it('accepts a numeric Halo id', () => {
    expect(integrationResolveQuerySchema.parse({ driver: 'halopsa', kind: 'client', externalId: '123' })).toEqual({
      driver: 'halopsa', kind: 'client', externalId: '123',
    });
  });

  it.each(['', '12a', '../1', '1 OR 1=1', '1'.repeat(13), '-1'])('rejects id %p', (externalId) => {
    expect(integrationResolveQuerySchema.safeParse({ driver: 'halopsa', kind: 'client', externalId }).success).toBe(false);
  });

  it('rejects unknown drivers and extra keys', () => {
    expect(integrationResolveQuerySchema.safeParse({ driver: 'level', kind: 'client', externalId: '1' }).success).toBe(false);
    expect(integrationResolveQuerySchema.safeParse({ driver: 'halopsa', kind: 'client', externalId: '1', companyId: 'x' }).success).toBe(false);
  });
});

describe('bulk schemas', () => {
  it('refuses duplicate organizations', () => {
    const companyId = '00000000-0000-4000-8000-000000000001';
    expect(bulkCreateMappingsSchema.safeParse({ mappings: [{ externalOrgId: '1', companyId }, { externalOrgId: '1', companyId }] }).success).toBe(false);
  });

  it('creating companies needs explicit confirmation', () => {
    expect(createCompaniesFromSourceSchema.safeParse({ externalOrgIds: ['1'] }).success).toBe(false);
    expect(createCompaniesFromSourceSchema.safeParse({ externalOrgIds: ['1'], confirm: false }).success).toBe(false);
    expect(createCompaniesFromSourceSchema.safeParse({ externalOrgIds: ['1'], confirm: true }).success).toBe(true);
  });
});
