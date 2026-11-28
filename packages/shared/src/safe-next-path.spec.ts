import { leaveAuthPage, nextQuery, safeNextPath } from './safe-next-path';

const UID = 'dxD8Ueeeemh4NVcpbl6FiTFOv5P09h5lCSWwz3p2l1M';

describe('safeNextPath', () => {
  it('accepts the consent page for an interaction id', () => {
    expect(safeNextPath(`/oauth/consent/${UID}`)).toBe(`/oauth/consent/${UID}`);
  });

  it.each([
    'https://evil.example/oauth/consent/' + UID,
    '//evil.example/oauth/consent/' + UID,
    '/\\evil.example',
    '\\\\evil.example',
    `/oauth/consent/${UID}/../../admin`,
    `/oauth/consent/../${UID}`,
    `/oauth/consent/${UID}?x=1`,
    `/oauth/consent/${UID}#x`,
    '/oauth/consent/short',
    '/admin',
    '/',
    '',
    'javascript:alert(1)',
  ])('rejects %s', (raw) => {
    expect(safeNextPath(raw)).toBeNull();
  });

  it.each(['/admin/go/halo/client/1', '/admin/go/halo/user/42', '/admin/go/halo/client/123456789012'])('accepts the Halo link %s', (raw) => {
    expect(safeNextPath(raw)).toBe(raw);
  });

  it.each([
    'https://evil.example/admin/go/halo/client/1',
    '//evil.example/admin/go/halo/client/1',
    '/\\evil.example/admin/go/halo/client/1',
    '///admin/go/halo/client/1',
    '/admin/go/halo/client/1/../../../../evil',
    '/admin/go/halo/client/..',
    '/admin/go/halo/client/1?next=//evil.example',
    '/admin/go/halo/client/1#x',
    '/admin/go/halo/client/1/',
    '/admin/go/halo/client/1\n',
    '\n/admin/go/halo/client/1',
    '/admin/go/halo/client/%31',
    '/admin/go/halo/client/1%2f..',
    '/admin/go/halo/client/abc',
    '/admin/go/halo/client/-1',
    '/admin/go/halo/client/1234567890123',
    '/admin/go/halo/client/\u0661',
    '/admin/go/halo/client/',
    '/admin/go/halo/site/1',
    '/admin/go/other/client/1',
    '/admin/go//halo/client/1',
    '/ADMIN/go/halo/client/1',
    '/admin/go/halo/client\\1',
    ' /admin/go/halo/client/1',
  ])('rejects the Halo look-alike %j', (raw) => {
    expect(safeNextPath(raw)).toBeNull();
  });

  it('rejects non-strings', () => {
    expect(safeNextPath(undefined)).toBeNull();
    expect(safeNextPath(['/oauth/consent/' + UID])).toBeNull();
  });
});

describe('nextQuery', () => {
  it('encodes a valid path and drops anything else', () => {
    expect(nextQuery(`/oauth/consent/${UID}`)).toBe(`?next=${encodeURIComponent(`/oauth/consent/${UID}`)}`);
    expect(nextQuery('//evil.example')).toBe('');
    expect(nextQuery(null)).toBe('');
  });
});

describe('leaveAuthPage', () => {
  const run = (next: string | null) => {
    const push = jest.fn();
    const load = jest.fn();
    leaveAuthPage(next, push, load);
    return { push: push.mock.calls.flat(), load: load.mock.calls.flat() };
  };

  it('loads a Halo link as a document and pushes the consent page', () => {
    expect(run('/admin/go/halo/client/1')).toEqual({ push: [], load: ['/admin/go/halo/client/1'] });
    expect(run(`/oauth/consent/${UID}`)).toEqual({ push: [`/oauth/consent/${UID}`], load: [] });
  });

  it.each([null, '//evil.example', 'javascript:alert(1)', '/admin/go/halo/client/1?x'])('goes home for %j', (next) => {
    expect(run(next)).toEqual({ push: ['/'], load: [] });
  });
});
