const serverApiFetch = jest.fn();
jest.mock('../../../lib/server-api/core', () => ({
  serverApiFetch: (...a: unknown[]) => serverApiFetch(...a),
}));
jest.mock('../../../components/shell/auth-shell', () => ({
  AuthShell: () => null,
}));
jest.mock('./setup-form', () => ({ __esModule: true, default: () => null }));

import type { ReactElement } from 'react';
import SetupForm from './setup-form';
import SetupPage from './page';

// Fictional sentinel, deliberately not realistic. Do not "fix" it.
const TOKEN = 'SENTINEL-SETUP-TOKEN/NOT REAL';

async function render(): Promise<ReactElement<{ title: string; children: ReactElement }>> {
  return (await SetupPage({ params: Promise.resolve({ token: TOKEN }) })) as ReactElement<{
    title: string;
    children: ReactElement;
  }>;
}

describe('setup page token lookup', () => {
  afterEach(() => jest.restoreAllMocks());
  beforeEach(() => serverApiFetch.mockReset());

  it('looks the token up through serverApiFetch, which forwards the visitor address, not a bare fetch', async () => {
    const bareFetch = jest.spyOn(globalThis, 'fetch');
    serverApiFetch.mockResolvedValue({
      ok: true,
      status: 200,
      data: { valid: true, email: 'u@example.com', name: 'U', expiresAt: '2026-12-01T00:00:00Z' },
    });
    const out = await render();
    expect(serverApiFetch).toHaveBeenCalledWith(`/auth/invite/${encodeURIComponent(TOKEN)}`);
    expect(bareFetch).not.toHaveBeenCalled();
    expect(out.props.children.type).toBe(SetupForm);
  });

  it.each([
    ['an invalid link (valid: false)', { ok: true, status: 200, data: { valid: false } }],
    ['an HTTP error', { ok: false, status: 429, data: null }],
    ['an unreachable API', { ok: false, status: 503, data: null, networkError: true }],
  ])('shows the expired page for %s', async (_label, response) => {
    serverApiFetch.mockResolvedValue(response);
    const out = await render();
    expect(out.props.title).toBe('Setup link expired');
  });
});
