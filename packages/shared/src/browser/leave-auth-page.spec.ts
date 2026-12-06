import { leaveAuthPage } from './leave-auth-page';

const UID = 'dxD8Ueeeemh4NVcpbl6FiTFOv5P09h5lCSWwz3p2l1M';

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
