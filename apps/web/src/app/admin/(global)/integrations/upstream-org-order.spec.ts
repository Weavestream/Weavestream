import { compareUpstreamOrgs, sortUpstreamOrgs } from './upstream-org-order';

const org = (externalId: string, name: string) => ({ externalId, name });

describe('compareUpstreamOrgs', () => {
  it('orders names A to Z regardless of case', () => {
    const sorted = sortUpstreamOrgs([org('3', 'acme'), org('1', 'Zeta'), org('2', 'Beta')]);
    expect(sorted.map((o) => o.name)).toEqual(['acme', 'Beta', 'Zeta']);
  });

  it('uses natural number order so "Site 10" comes after "Site 2"', () => {
    const sorted = sortUpstreamOrgs([org('10', 'Site 10'), org('2', 'Site 2'), org('1', 'Site 1')]);
    expect(sorted.map((o) => o.name)).toEqual(['Site 1', 'Site 2', 'Site 10']);
  });

  it('breaks name ties by externalId', () => {
    const sorted = sortUpstreamOrgs([org('b', 'Same'), org('a', 'Same')]);
    expect(sorted.map((o) => o.externalId)).toEqual(['a', 'b']);
  });

  it('is a comparator usable on its own', () => {
    expect(compareUpstreamOrgs(org('1', 'a'), org('2', 'B'))).toBeLessThan(0);
    expect(compareUpstreamOrgs(org('1', 'B'), org('2', 'a'))).toBeGreaterThan(0);
  });
});

describe('sortUpstreamOrgs', () => {
  it('returns a new array and leaves the input order untouched', () => {
    const input = [org('2', 'Beta'), org('1', 'Alpha')];
    const sorted = sortUpstreamOrgs(input);
    expect(sorted).not.toBe(input);
    expect(input.map((o) => o.name)).toEqual(['Beta', 'Alpha']);
  });
});
