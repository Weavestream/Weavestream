import type { CompanyMatchSuggestionDto, IntegrationCompanyMappingDto } from '@weavestream/shared';
import {
  buildMatchedRows,
  buildUnmatchedRows,
  chipCounts,
  chunks,
  compareSuggestions,
  failureText,
  filterMatched,
  filterUnmatched,
  isExact,
  pageSlice,
  scoreText,
} from './org-matching-model';

const COMPANY = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const suggestion = (org: string, name: string, n: number, over: Partial<CompanyMatchSuggestionDto> = {}): CompanyMatchSuggestionDto => ({
  externalOrgId: org,
  externalOrgName: name,
  companyId: COMPANY(n),
  companyName: `Company ${n}`,
  tier: 'name',
  reason: 'Name matches',
  ambiguous: false,
  ...over,
});
const NONE = new Set<string>();

describe('scoreText and isExact', () => {
  it('formats a 0..1 score as a rounded percentage', () => {
    expect(scoreText(0.956)).toBe('96% match');
  });

  it('treats only an unambiguous name match as exact', () => {
    expect(isExact(suggestion('1', 'A', 1))).toBe(true);
    expect(isExact(suggestion('1', 'A', 1, { ambiguous: true }))).toBe(false);
    expect(isExact(suggestion('1', 'A', 1, { tier: 'domain' }))).toBe(false);
    expect(isExact(suggestion('1', 'A', 1, { tier: 'fuzzy', score: 0.99 }))).toBe(false);
  });
});

describe('compareSuggestions', () => {
  it('puts a clean match before an ambiguous one, whatever the tier', () => {
    const clean = suggestion('1', 'A', 2, { tier: 'fuzzy', score: 0.8 });
    const tie = suggestion('1', 'A', 1, { ambiguous: true });
    expect([tie, clean].sort(compareSuggestions)[0]).toBe(clean);
  });

  it('prefers the stronger tier: name, then domain, then fuzzy', () => {
    const name = suggestion('1', 'A', 3);
    const domain = suggestion('1', 'A', 2, { tier: 'domain' });
    const fuzzy = suggestion('1', 'A', 1, { tier: 'fuzzy', score: 0.99 });
    expect([fuzzy, domain, name].sort(compareSuggestions)).toEqual([name, domain, fuzzy]);
  });

  it('prefers the higher score within the fuzzy tier', () => {
    const low = suggestion('1', 'A', 1, { tier: 'fuzzy', score: 0.8 });
    const high = suggestion('1', 'A', 2, { tier: 'fuzzy', score: 0.95 });
    expect([low, high].sort(compareSuggestions)[0]).toBe(high);
  });

  it('breaks remaining ties by company name then id, so the order never depends on the API', () => {
    const b = suggestion('1', 'A', 2);
    const a = { ...suggestion('1', 'A', 1), companyName: 'Acme' };
    expect([b, a].sort(compareSuggestions)[0]).toBe(a);
  });
});

describe('buildUnmatchedRows', () => {
  it('shows one row per organization with its best suggestion and flags several candidates as ambiguous', () => {
    const rows = buildUnmatchedRows(
      [suggestion('2', 'Two', 3, { ambiguous: true }), suggestion('2', 'Two', 2, { ambiguous: true })],
      [],
      NONE,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.best?.companyId).toBe(COMPANY(2));
    expect(rows[0]!.candidateCount).toBe(2);
    expect(rows[0]!.ambiguous).toBe(true);
  });

  it('lists the unmatched organizations with no suggestion', () => {
    const rows = buildUnmatchedRows([], [{ externalOrgId: '8', name: 'Eight' }], NONE);
    expect(rows).toEqual([expect.objectContaining({ externalId: '8', name: 'Eight', best: null, ambiguous: false, candidateCount: 0 })]);
  });

  it('drops organizations that are already mapped, from either list', () => {
    const rows = buildUnmatchedRows(
      [suggestion('1', 'One', 1)],
      [{ externalOrgId: '9', name: 'Nine' }, { externalOrgId: '8', name: 'Eight' }],
      new Set(['1', '9']),
    );
    expect(rows.map((r) => r.externalId)).toEqual(['8']);
  });

  it('does not list an organization twice when it appears in both lists', () => {
    const rows = buildUnmatchedRows([suggestion('5', 'Five', 5)], [{ externalOrgId: '5', name: 'Five' }, { externalOrgId: '5', name: 'Five' }], NONE);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.best).not.toBeNull();
  });

  it('sorts A to Z by upstream name, numbers in natural order, case-insensitive', () => {
    const rows = buildUnmatchedRows(
      [suggestion('6', 'Zulu Ltd', 6), suggestion('5', 'site 10 Ltd', 5), suggestion('3', 'Site 2 Ltd', 3)],
      [{ externalOrgId: '9', name: 'Site 10' }, { externalOrgId: '7', name: 'site 2' }, { externalOrgId: '8', name: 'Alpha' }],
      NONE,
    );
    expect(rows.map((r) => r.name)).toEqual(['Alpha', 'site 2', 'Site 2 Ltd', 'Site 10', 'site 10 Ltd', 'Zulu Ltd']);
  });
});

describe('buildMatchedRows', () => {
  it('sorts mapped organizations by name, falling back to the id when the name is missing', () => {
    const mapping = (id: string, externalOrgId: string, externalOrgName: string | null) =>
      ({ id, externalOrgId, externalOrgName, companyId: COMPANY(1), enabled: true }) as unknown as IntegrationCompanyMappingDto;
    const rows = buildMatchedRows([mapping('m1', 'z', 'Zed'), mapping('m2', 'a', null), mapping('m3', 'b', 'Bravo')]);
    expect(rows.map((r) => r.name)).toEqual(['a', 'Bravo', 'Zed']);
    expect(rows[0]!.id).toBe('m2');
  });
});

describe('chipCounts', () => {
  it('counts all, suggested and no-suggestion organizations', () => {
    const rows = buildUnmatchedRows([suggestion('1', 'One', 1)], [{ externalOrgId: '2', name: 'Two' }, { externalOrgId: '3', name: 'Three' }], NONE);
    expect(chipCounts(rows)).toEqual({ all: 3, suggested: 1, none: 2 });
  });
});

describe('filterUnmatched and filterMatched', () => {
  const rows = buildUnmatchedRows(
    [suggestion('1', 'Example One', 1)],
    [{ externalOrgId: '8', name: 'Example Eight' }],
    NONE,
  );

  it('applies the chip and keeps the search', () => {
    expect(filterUnmatched(rows, 'suggested', '').map((r) => r.externalId)).toEqual(['1']);
    expect(filterUnmatched(rows, 'none', '').map((r) => r.externalId)).toEqual(['8']);
    expect(filterUnmatched(rows, 'none', 'example one')).toEqual([]);
  });

  it('searches the upstream name and the upstream id, case-insensitively', () => {
    expect(filterUnmatched(rows, 'all', 'EXAMPLE').map((r) => r.externalId)).toEqual(['8', '1']);
    expect(filterUnmatched(rows, 'all', '  eight ').map((r) => r.externalId)).toEqual(['8']);
    expect(filterUnmatched(rows, 'all', '8').map((r) => r.externalId)).toEqual(['8']);
  });

  it('searches mapped organizations by name and id', () => {
    const matched = buildMatchedRows([{ id: 'm', externalOrgId: 'org-77', externalOrgName: 'Marlow', companyId: COMPANY(1) } as unknown as IntegrationCompanyMappingDto]);
    expect(filterMatched(matched, 'org-77')).toHaveLength(1);
    expect(filterMatched(matched, 'mar')).toHaveLength(1);
    expect(filterMatched(matched, 'nothing')).toHaveLength(0);
  });
});

describe('paging', () => {
  it('returns the requested slice and the page count', () => {
    const items = Array.from({ length: 60 }, (_, i) => i);
    expect(pageSlice(items, 2, 25)).toEqual({ items: items.slice(25, 50), page: 2, pages: 3 });
    expect(pageSlice(items, 3, 25).items).toEqual(items.slice(50));
  });

  it('clamps a page past the end back to the last page, and a page below one to the first', () => {
    const items = Array.from({ length: 10 }, (_, i) => i);
    expect(pageSlice(items, 9, 25)).toEqual({ items, page: 1, pages: 1 });
    expect(pageSlice(items, 0, 25).page).toBe(1);
  });

  it('reports one page for an empty list', () => {
    expect(pageSlice([], 1, 25)).toEqual({ items: [], page: 1, pages: 1 });
  });
});

describe('chunks', () => {
  it('splits into batches of the given size, keeping the remainder last', () => {
    expect(chunks([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunks([], 2)).toEqual([]);
  });
});

describe('failureText', () => {
  it('says so when Weavestream itself is throttling', () => {
    expect(failureText({ status: 429, problem: { detail: 'ThrottlerException: Too Many Requests' } }, 'x')).toBe(
      'Too many requests. Wait a minute, then try again.',
    );
  });

  it('passes the operator text through, and falls back when there is none', () => {
    expect(failureText({ status: 403, problem: { detail: 'Not permitted.' } }, 'x')).toBe('Not permitted.');
    expect(failureText({ status: 500 }, 'Could not save the matches.')).toBe('Could not save the matches.');
  });
});
