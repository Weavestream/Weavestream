import { MFA_CHALLENGE_REQUIRED_CODE, MFA_ENROLLMENT_REQUIRED_CODE } from '@weavestream/shared';
import { openFromHalo } from './halo-go';

const serverApiFetch = jest.fn();
jest.mock('./server-api/core', () => ({ serverApiFetch: (...args: unknown[]) => serverApiFetch(...args) }));
const getMe = jest.fn();
jest.mock('./server-api/auth', () => ({ getMe: () => getMe() }));
jest.mock('next/navigation', () => ({
  redirect: (path: string) => {
    throw new Error(`REDIRECT ${path}`);
  },
}));

const COMPANY = '11111111-1111-4111-8111-111111111111';
const ASSET = '22222222-2222-4222-8222-222222222222';
const answer = (status: number, data: unknown = null, networkError = false, problem?: unknown) =>
  serverApiFetch.mockResolvedValue({ ok: status < 400, status, data, networkError, problem });

const ADMIN = { role: 'OPERATOR', globalAccess: 'FULL', platformCapabilities: [] };
beforeEach(() => {
  serverApiFetch.mockReset();
  getMe.mockReset();
  getMe.mockResolvedValue(ADMIN);
});

describe('openFromHalo', () => {
  it('goes to the mapped company', async () => {
    answer(200, { companyId: COMPANY, companySlug: 'example-co', assetId: null });
    await expect(openFromHalo('client', '42')).rejects.toThrow(`REDIRECT /admin/companies/${COMPANY}`);
    expect(serverApiFetch).toHaveBeenCalledWith('/integrations/resolve?driver=halopsa&kind=client&externalId=42');
  });

  it('goes to the People asset of a user', async () => {
    answer(200, { companyId: COMPANY, companySlug: 'example-co', assetId: ASSET });
    await expect(openFromHalo('user', '7')).rejects.toThrow(`REDIRECT /admin/companies/${COMPANY}/assets/${ASSET}`);
  });

  it('opens the portal page for a user without the admin shell', async () => {
    getMe.mockResolvedValue({ role: 'CONTRACTOR', globalAccess: null, platformCapabilities: [] });
    answer(200, { companyId: COMPANY, companySlug: 'example-co', assetId: ASSET });
    await expect(openFromHalo('user', '7')).rejects.toThrow(`REDIRECT /portal/example-co/assets/${ASSET}`);
    answer(200, { companyId: COMPANY, companySlug: 'example-co', assetId: null });
    await expect(openFromHalo('client', '42')).rejects.toThrow('REDIRECT /portal/example-co');
  });

  it('sends a signed-out user to login and back', async () => {
    answer(401);
    await expect(openFromHalo('client', '42')).rejects.toThrow('REDIRECT /login?next=%2Fadmin%2Fgo%2Fhalo%2Fclient%2F42');
  });

  it('sends a half-authenticated session to its MFA step and back, never to login', async () => {
    answer(403, null, false, { code: MFA_CHALLENGE_REQUIRED_CODE });
    await expect(openFromHalo('client', '42')).rejects.toThrow('REDIRECT /mfa/challenge?next=%2Fadmin%2Fgo%2Fhalo%2Fclient%2F42');
    answer(403, null, false, { code: MFA_ENROLLMENT_REQUIRED_CODE });
    await expect(openFromHalo('user', '7')).rejects.toThrow('REDIRECT /mfa/setup?next=%2Fadmin%2Fgo%2Fhalo%2Fuser%2F7');
  });

  it('cannot loop: each state leads to one page that finishes it, and a signed-in user is never sent to login', async () => {
    // The session as the API sees it, advanced only by the page the user is sent to.
    let session: 'none' | 'mfa' | 'full' = 'none';
    serverApiFetch.mockImplementation(async () => {
      if (session === 'none') return { ok: false, status: 401, data: null };
      if (session === 'mfa') return { ok: false, status: 403, data: null, problem: { code: MFA_CHALLENGE_REQUIRED_CODE } };
      return { ok: false, status: 403, data: null, problem: { detail: 'Forbidden' } };
    });
    const visited: string[] = [];
    let final: Response | null = null;
    for (let hop = 0; hop < 10 && !final; hop += 1) {
      const result = await openFromHalo('client', '42').catch((e: Error) => e.message);
      if (typeof result !== 'string') { final = result; break; }
      const page = result.replace('REDIRECT ', '').split('?')[0]!;
      visited.push(page);
      session = page === '/login' ? 'mfa' : 'full';
    }
    expect(visited).toEqual(['/login', '/mfa/challenge']);
    expect(final?.status).toBe(404);
  });

  it('gives unknown, refused and malformed ids the same 404', async () => {
    const seen: Array<{ status: number; body: string; headers: string }> = [];
    const record = async (res: Response) =>
      seen.push({ status: res.status, body: await res.text(), headers: JSON.stringify([...res.headers]) });
    answer(404);
    await record(await openFromHalo('client', '999'));
    answer(403, null, false, { detail: 'Forbidden' });
    await record(await openFromHalo('client', '996'));
    answer(400);
    await record(await openFromHalo('client', '998'));
    answer(200, { companyId: '//evil.example', companySlug: 'example-co', assetId: null });
    await record(await openFromHalo('client', '995'));
    answer(200, { companyId: COMPANY, companySlug: '//evil.example', assetId: null });
    await record(await openFromHalo('client', '997'));
    serverApiFetch.mockClear();
    for (const id of ['abc', '1%2f2', '../1', '1?x=1', '1234567890123', '', '1&kind=user']) {
      await record(await openFromHalo('client', id));
    }
    expect(serverApiFetch).not.toHaveBeenCalled();
    expect(seen).toHaveLength(12);
    expect(new Set(seen.map((s) => JSON.stringify(s))).size).toBe(1);
    expect(seen[0]!.status).toBe(404);
  });

  it.each([[503, true], [500, false], [429, false]])('answers busy, not "not found", when the API cannot answer (%s)', async (status, networkError) => {
    answer(status, null, networkError);
    expect((await openFromHalo('client', '42')).status).toBe(503);
  });
});
