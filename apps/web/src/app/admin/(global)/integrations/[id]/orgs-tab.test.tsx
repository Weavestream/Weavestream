/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { OrgsTab } from './orgs-tab';

jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn() }) }));
jest.mock('../../../../../components/ui', () => ({
  Btn: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
  Icon: { plus: null, chevron: () => null },
  Tag: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
const mockMounted = jest.fn();
jest.mock('./match-suggestions', () => {
  const { useEffect } = jest.requireActual<typeof import('react')>('react');
  return { MatchSuggestions: () => { useEffect(() => { mockMounted(); }, []); return <div>match suggestions</div>; } };
});
jest.mock('./create-mapping-dialog', () => ({ CreateMappingDialog: () => <div>mapping dialog</div> }));
jest.mock('./mapping-detail-dialog', () => ({ MappingDetailDialog: () => <div>mapping detail</div> }));

const integration = (hasSecret: boolean, credentialsRequired = true) => ({
  id: 'integration-1', hasSecret, credentialsRequired,
  resources: [{ enabled: true, assetLayoutId: 'layout', fieldMappingCount: 1, resourceLabel: 'Sites' }],
}) as never;

describe('OrgsTab', () => {
  it('shows the empty state and credential gate without enabling mapping creation', () => {
    render(<OrgsTab integration={integration(false)} mappings={[]} driver={null} canMapOrganizations />);
    expect(screen.getByText(/No company mappings yet/i)).toBeInTheDocument();
    expect(screen.getByText(/Add credentials/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add mapping' })).toBeDisabled();
  });

  it('allows mapping without a secret when the definition needs none (Custom API, no authentication)', () => {
    render(<OrgsTab integration={integration(false, false)} mappings={[]} driver={{ capabilities: { listSourceOrgs: true } } as never} canMapOrganizations />);
    expect(screen.getByRole('button', { name: 'Add mapping' })).toBeEnabled();
    expect(screen.queryByText(/Add credentials/i)).not.toBeInTheDocument();
  });

  it('opens the descriptor-driven mapping action when credentials exist', () => {
    render(<OrgsTab integration={integration(true)} mappings={[]} driver={{ capabilities: { listSourceOrgs: true } } as never} canMapOrganizations />);
    fireEvent.click(screen.getByRole('button', { name: 'Add mapping' }));
    expect(screen.getByText('mapping dialog')).toBeInTheDocument();
  });

  it('offers match suggestions only when the driver opted in, and loads them only on request', () => {
    const { unmount } = render(<OrgsTab integration={integration(true)} mappings={[]} driver={{ capabilities: { listSourceOrgs: true } } as never} />);
    expect(screen.queryByRole('button', { name: 'Suggest matches' })).not.toBeInTheDocument();
    unmount();
    render(<OrgsTab integration={integration(true)} mappings={[]} driver={{ label: 'HaloPSA', capabilities: { listSourceOrgs: true, matchSuggestions: true } } as never} canMapOrganizations />);
    expect(screen.queryByText('match suggestions')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Suggest matches' }));
    expect(screen.getByText('match suggestions')).toBeVisible();
  });

  it('offers no match suggestions and no new mapping to a user without full access to every company', () => {
    render(<OrgsTab integration={integration(true)} mappings={[]} driver={{ label: 'HaloPSA', capabilities: { listSourceOrgs: true, matchSuggestions: true } } as never} />);
    expect(screen.queryByRole('button', { name: 'Suggest matches' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add mapping' })).not.toBeInTheDocument();
  });

  it('reads the suggestions once, however often they are hidden and shown', () => {
    mockMounted.mockClear();
    render(<OrgsTab integration={integration(true)} mappings={[]} driver={{ label: 'HaloPSA', capabilities: { listSourceOrgs: true, matchSuggestions: true } } as never} canMapOrganizations />);
    fireEvent.click(screen.getByRole('button', { name: 'Suggest matches' }));
    for (let i = 0; i < 3; i += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'Hide suggestions' }));
      expect(screen.getByText('match suggestions')).not.toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Suggest matches' }));
      expect(screen.getByText('match suggestions')).toBeVisible();
    }
    expect(mockMounted).toHaveBeenCalledTimes(1);
  });
});
