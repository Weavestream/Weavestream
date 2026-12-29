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
jest.mock('./org-matching', () => {
  const { useEffect } = jest.requireActual<typeof import('react')>('react');
  return { OrgMatching: () => { useEffect(() => { mockMounted(); }, []); return <div>matching screen</div>; } };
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

  it('shows the matching screen only for a driver that suggests matches and a user who may map organizations', () => {
    const { unmount } = render(<OrgsTab integration={integration(true)} mappings={[]} driver={{ capabilities: { listSourceOrgs: true } } as never} canMapOrganizations />);
    expect(screen.queryByText('matching screen')).not.toBeInTheDocument();
    unmount();
    render(<OrgsTab integration={integration(true)} mappings={[]} driver={{ label: 'HaloPSA', capabilities: { listSourceOrgs: true, matchSuggestions: true } } as never} canMapOrganizations />);
    expect(screen.getByText('matching screen')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Suggest matches' })).not.toBeInTheDocument();
  });

  it('shows neither the matching screen nor a new mapping to a user without full access to every company', () => {
    render(<OrgsTab integration={integration(true)} mappings={[]} driver={{ label: 'HaloPSA', capabilities: { listSourceOrgs: true, matchSuggestions: true } } as never} />);
    expect(screen.queryByText('matching screen')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add mapping' })).not.toBeInTheDocument();
  });
});
