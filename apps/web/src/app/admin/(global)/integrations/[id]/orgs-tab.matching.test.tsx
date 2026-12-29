/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ToastProvider } from '../../../../../components/ui';
import { apiFetch } from '../../../../../lib/api';
import { OrgsTab } from './orgs-tab';

// Real OrgsTab and real OrgMatching: this proves the screen is not re-read when its parent re-renders.
jest.mock('../../../../../lib/api', () => ({ apiFetch: jest.fn() }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn() }) }));
jest.mock('../../../../../lib/timezone-context', () => ({ FormattedDateTime: ({ value }: { value: string }) => <span>{value}</span> }));

const fetchMock = apiFetch as jest.MockedFunction<typeof apiFetch>;
const reads = () => fetchMock.mock.calls.filter(([path]) => String(path).endsWith('/mapping-suggestions')).length;

const integration = () => ({
  id: 'integration-1',
  hasSecret: true,
  credentialsRequired: true,
  resources: [{ enabled: true, assetLayoutId: 'layout', fieldMappingCount: 1, resourceLabel: 'Sites' }],
}) as never;
const driver = { label: 'HaloPSA', capabilities: { listSourceOrgs: true, matchSuggestions: true } } as never;

describe('OrgsTab with the matching screen (real components)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      data: { suggestions: [], unmatched: [{ externalOrgId: '8', name: 'Example Eight' }], domainTier: true },
    } as never);
  });

  it('reads the suggestions once, and does not re-read when the parent re-renders', async () => {
    const { rerender } = render(<ToastProvider><OrgsTab integration={integration()} mappings={[]} driver={driver} canMapOrganizations /></ToastProvider>);
    expect(await screen.findByText('Example Eight')).toBeInTheDocument();
    expect(reads()).toBe(1);

    // New object identities with the same content, as a parent re-render produces.
    rerender(<ToastProvider><OrgsTab integration={integration()} mappings={[]} driver={driver} canMapOrganizations /></ToastProvider>);
    rerender(<ToastProvider><OrgsTab integration={integration()} mappings={[]} driver={{ ...(driver as object) } as never} canMapOrganizations /></ToastProvider>);
    expect(reads()).toBe(1);
  });

  it('re-reads only when Refresh is pressed (the counter is live, so the test above is not vacuous)', async () => {
    render(<ToastProvider><OrgsTab integration={integration()} mappings={[]} driver={driver} canMapOrganizations /></ToastProvider>);
    await screen.findByText('Example Eight');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(reads()).toBe(2));
  });
});
