import { parseDesktopRecordLink } from './desktop-record-link.js';

describe('parseDesktopRecordLink', () => {
  const companyId = '11111111-1111-1111-1111-111111111111';
  const id = 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA';
  const base = `/admin/companies/${companyId}`;

  it.each([
    ['articles', 'article'],
    ['assets', 'asset'],
    ['passwords', 'password'],
  ])('identifies %s without including the query or fragment in the id', (section, kind) => {
    const path = `${base}/${section}/${id}`;
    for (const suffix of ['', '/', '?rev=2', '#part', '?rev=2#part']) {
      expect(parseDesktopRecordLink(path + suffix)).toEqual({ companyId, id, section, kind });
    }
  });

  it.each([
    `https://example.org${base}/assets/${id}`,
    `/portal/example/assets/${id}`,
    `/admin/companies/invalid/articles/${id}`,
    `${base}/assets/invalid`,
    `${base}/users/${id}`,
    `${base}/assets`,
    `${base}/passwords/${id}/edit`,
  ])('ignores unsupported links such as %s', (href) => {
    expect(parseDesktopRecordLink(href)).toBeNull();
  });
});
