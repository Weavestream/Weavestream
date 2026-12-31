import { findUniFiMappingOverlap, formatSiteOrgId, parseUniFiOrgId } from './unifi.org-id.js';

const HOST = '9C05D6AC0FF7000000000805D60E000000000872D0910000000066234FA1:2119181625';

describe('UniFi source org ids', () => {
  it('joins a console id and a site id with a pipe', () => {
    expect(formatSiteOrgId(HOST, 'site-1')).toBe(`${HOST}|site-1`);
  });

  it('reads a site mapping back into its console and site', () => {
    expect(parseUniFiOrgId(`${HOST}|site-1`)).toEqual({ hostId: HOST, siteId: 'site-1' });
  });

  it('reads an id with no pipe as a whole-console (legacy) mapping', () => {
    expect(parseUniFiOrgId(HOST)).toEqual({ hostId: HOST, siteId: null });
  });

  it('treats a trailing pipe with no site as a whole console', () => {
    expect(parseUniFiOrgId(`${HOST}|`)).toEqual({ hostId: HOST, siteId: null });
  });

  it('round-trips', () => {
    expect(parseUniFiOrgId(formatSiteOrgId(HOST, 'a-b'))).toEqual({ hostId: HOST, siteId: 'a-b' });
  });

  it.each(['', '   ', '|site-1', '|'])('refuses %p: it names no console', (raw) => {
    expect(parseUniFiOrgId(raw)).toBeNull();
  });

  it('refuses to format an id when either part is empty or holds a pipe', () => {
    expect(() => formatSiteOrgId('', 'site-1')).toThrow();
    expect(() => formatSiteOrgId(HOST, '')).toThrow();
    expect(() => formatSiteOrgId('a|b', 'site-1')).toThrow();
    expect(() => formatSiteOrgId(HOST, 'a|b')).toThrow();
  });
});

describe('UniFi mapping overlap', () => {
  const OTHER = 'OTHER-HOST:1';

  it('refuses a site of a console that is already mapped as a whole', () => {
    expect(findUniFiMappingOverlap([HOST, OTHER], `${HOST}|s1`)).toBe(HOST);
  });

  it('refuses a whole console when one of its sites is already mapped', () => {
    expect(findUniFiMappingOverlap([`${HOST}|s1`, `${HOST}|s2`], HOST)).toBe(`${HOST}|s1`);
  });

  it('reads an id with an empty site part as a whole console', () => {
    expect(findUniFiMappingOverlap([`${HOST}|`], `${HOST}|s1`)).toBe(`${HOST}|`);
  });

  it('lets several sites of one console be mapped', () => {
    expect(findUniFiMappingOverlap([`${HOST}|s1`], `${HOST}|s2`)).toBeNull();
  });

  it('ignores mappings of other consoles', () => {
    expect(findUniFiMappingOverlap([OTHER, `${OTHER}|s1`], `${HOST}|s1`)).toBeNull();
    expect(findUniFiMappingOverlap([OTHER, `${OTHER}|s1`], HOST)).toBeNull();
  });

  it('ignores an id it cannot read', () => {
    expect(findUniFiMappingOverlap(['', '|x', HOST], 'not a host|')).toBeNull();
  });
});
