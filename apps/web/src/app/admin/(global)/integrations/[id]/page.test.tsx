/** @jest-environment jsdom */
import '@testing-library/jest-dom';
const serverApiFetch = jest.fn();
jest.mock('next/navigation', () => ({ redirect: jest.fn() }));
jest.mock('../../../../../lib/server-api/auth', () => ({
  requireMe: async () => ({ role: 'SUPER_ADMIN', globalAccess: 'FULL', memberships: [] }),
}));
jest.mock('../../../../../lib/server-api/core', () => ({
  serverApiFetch: (...a: unknown[]) => serverApiFetch(...a),
  throwUnlessFound: (res: { data: unknown }) => res.data,
}));
jest.mock('../../../../../lib/roles', () => ({ hasCapability: () => true }));
jest.mock('../../../../../components/shell/page-header', () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('../../../../../components/ui', () => ({
  ErrorBanner: ({ title, detail }: { title: string; detail?: string }) => (
    <div role="alert">
      {title} {detail}
    </div>
  ),
  Panel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('./integration-tabs', () => ({
  IntegrationTabs: ({ driver }: { driver: { key: string } | null }) => <div>tabs for {driver?.key ?? 'no driver'}</div>,
}));
jest.mock('./cloudflare/security-integration-tabs', () => ({ SecurityIntegrationTabs: () => <div>security tabs</div> }));
jest.mock('./sync-holds-banner', () => ({ SyncHoldsBanner: () => null }));

import { render, screen } from '@testing-library/react';
import IntegrationDetailPage from './page';

const integration = { id: 'int-1', name: 'Example PSA', driver: 'halopsa' };

function respond(drivers: unknown) {
  serverApiFetch.mockImplementation(async (path: string) => {
    if (path === '/admin/integrations/int-1') return { ok: true, status: 200, data: integration };
    if (path === '/admin/integrations/drivers') return drivers;
    return { ok: true, status: 200, data: [] };
  });
}

async function renderPage() {
  render(await IntegrationDetailPage({ params: Promise.resolve({ id: 'int-1' }), searchParams: Promise.resolve({}) }));
}

describe('integration detail page', () => {
  beforeEach(() => serverApiFetch.mockReset());

  it('renders the tabs with the driver descriptor when the driver list loads', async () => {
    respond({ ok: true, status: 200, data: { drivers: [{ key: 'halopsa', label: 'HaloPSA', capabilities: {}, resources: [] }] } });
    await renderPage();
    expect(screen.getByText('tabs for halopsa')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    ['an HTTP error', { ok: false, status: 500 }],
    ['an unreachable API', { ok: false, status: 0, networkError: true }],
  ])('shows an error instead of tabs without a driver when the driver list fails with %s', async (_label, response) => {
    respond(response);
    await renderPage();
    expect(screen.getByRole('alert')).toHaveTextContent('This integration could not be loaded');
    expect(screen.queryByText(/tabs for/)).not.toBeInTheDocument();
    // Nothing further is read on a guess of the integration's kind.
    expect(serverApiFetch.mock.calls.map(([path]) => path)).toEqual(['/admin/integrations/int-1', '/admin/integrations/drivers']);
  });
});
