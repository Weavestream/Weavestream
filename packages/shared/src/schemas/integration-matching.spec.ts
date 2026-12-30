import {
  COMPANY_NAME_TIE_DELTA,
  bulkCreateMappingsSchema,
  companyNameSimilarity,
  createCompaniesFromSourceSchema,
  domainOf,
  integrationResolveQuerySchema,
  jaroWinkler,
  normalizeCompanyName,
  suggestMatches,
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

describe('jaroWinkler', () => {
  // Published reference values (Winkler 1990 and the usual test pairs).
  it.each([
    ['MARTHA', 'MARHTA', 0.961],
    ['DWAYNE', 'DUANE', 0.84],
    ['DIXON', 'DICKSONX', 0.813],
  ])('%s / %s is about %s', (a, b, expected) => {
    expect(jaroWinkler(a, b)).toBeCloseTo(expected, 2);
  });

  it('is 1 for equal strings and 0 when nothing matches', () => {
    expect(jaroWinkler('acme', 'acme')).toBe(1);
    expect(jaroWinkler('abc', 'xyz')).toBe(0);
  });
});

describe('companyNameSimilarity', () => {
  it('scores names that fold to the same text as 1', () => {
    expect(companyNameSimilarity('Acme Ltd', 'ACME Limited')).toBe(1);
    expect(companyNameSimilarity('The Smith Group', 'Smith Group Ltd')).toBe(1);
  });

  it('scores a one-letter difference high but below 1', () => {
    const score = companyNameSimilarity('Smith Group', 'Smith Groups');
    expect(score).toBeGreaterThanOrEqual(0.75);
    expect(score).toBeLessThan(1);
  });

  it('scores unrelated names below the threshold', () => {
    expect(companyNameSimilarity('Northwind Traders', 'Blue Harbour Holdings')).toBeLessThan(0.75);
  });

  it('scores a name with nothing left after folding as 0', () => {
    expect(companyNameSimilarity('***', 'Acme')).toBe(0);
  });
});

describe('suggestMatches', () => {
  const candidates = [
    { id: 'a', name: 'ACME Limited' },
    { id: 'b', name: 'Northwind Traders' },
  ];

  it('returns the best candidate with its score', () => {
    expect(suggestMatches('Acme Ltd', candidates)).toEqual({ status: 'match', candidate: { id: 'a', name: 'ACME Limited' }, score: 1 });
  });

  it('returns none when nothing reaches the threshold', () => {
    expect(suggestMatches('Blue Harbour Holdings', candidates)).toEqual({ status: 'none' });
    expect(suggestMatches('Acme Ltd', [])).toEqual({ status: 'none' });
  });

  it('returns a tie when the top two are within the tie delta', () => {
    const result = suggestMatches('Brightpath Systems', [
      { id: 'east', name: 'Brightpath Systems East' },
      { id: 'west', name: 'Brightpath Systems West' },
    ]);
    expect(result.status).toBe('tie');
    if (result.status !== 'tie') throw new Error('expected a tie');
    expect(result.candidates.map((c) => c.id)).toEqual(['east', 'west']);
  });

  it('does not tie a clearly weaker second candidate', () => {
    const second = companyNameSimilarity('Acme Trading', 'Acme Trading Europe');
    expect(second).toBeLessThan(1 - COMPANY_NAME_TIE_DELTA);
    expect(suggestMatches('Acme Trading', [
      { id: 'a', name: 'Acme Trading Co' },
      { id: 'b', name: 'Acme Trading Europe' },
    ])).toMatchObject({ status: 'match', candidate: { id: 'a' }, score: 1 });
  });

  it('applies the threshold: a candidate at exactly minScore matches, just above does not', () => {
    const score = companyNameSimilarity('Brightpath Systems', 'Brightpath Systems Europe');
    expect(suggestMatches('Brightpath Systems', [{ id: 'e', name: 'Brightpath Systems Europe' }], { minScore: score })).toMatchObject({ status: 'match' });
    expect(suggestMatches('Brightpath Systems', [{ id: 'e', name: 'Brightpath Systems Europe' }], { minScore: score + 0.001 })).toEqual({ status: 'none' });
  });

  it('honours a custom tie delta', () => {
    const cands = [
      { id: 'east', name: 'Brightpath Systems East' },
      { id: 'west', name: 'Brightpath Systems West' },
    ];
    expect(suggestMatches('Brightpath Systems', cands, { tieDelta: 0 }).status).toBe('tie');
    expect(suggestMatches('Brightpath Systems', cands, { tieDelta: 0, minScore: 1 })).toEqual({ status: 'none' });
  });
});
