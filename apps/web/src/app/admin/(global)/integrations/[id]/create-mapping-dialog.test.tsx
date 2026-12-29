/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CreateMappingDialog } from './create-mapping-dialog';

const apiFetch = jest.fn();
const toast = { push: jest.fn() };
const onCreated = jest.fn();

jest.mock('../../../../../lib/api', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
jest.mock('../../../../../components/ui', () => ({
  Btn: ({ children, loading: _loading, kind: _kind, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & Record<string, unknown>) => <button {...props}>{children}</button>,
  CompanyPicker: ({ onChange }: { onChange: (value: { id: string; name: string }) => void }) => <button onClick={() => onChange({ id: 'company-1', name: 'Company One' })}>Choose company</button>,
  Dialog: ({ title, children, footer }: { title: string; children: React.ReactNode; footer: React.ReactNode }) => <section aria-label={title}>{children}{footer}</section>,
  Field: ({ label, children }: { label: string; children: React.ReactNode }) => <label>{label}{children}</label>,
  Select: (props: React.SelectHTMLAttributes<HTMLSelectElement>) => <select {...props} />,
  Tag: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  useToast: () => toast,
}));

const driver = { capabilities: { listSourceOrgs: true } } as never;

// Routed by path: the dialog reads the org list and the suggestions, then posts.
let suggestionsResponse: unknown;
let postResponse: unknown;

describe('CreateMappingDialog', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    toast.push.mockReset();
    onCreated.mockReset();
    suggestionsResponse = { ok: false, status: 403, problem: { detail: 'Forbidden' } };
    postResponse = undefined;
    apiFetch.mockImplementation(async (path: string) => {
      if (path.endsWith('/source-orgs')) {
        return { ok: true, data: { orgs: [{ externalId: 'org-1', name: 'Acme' }, { externalId: 'org-2', name: 'Other' }] } };
      }
      if (path.endsWith('/mapping-suggestions')) return suggestionsResponse;
      return postResponse;
    });
  });

  async function selectMapping() {
    await screen.findByRole('option', { name: 'Acme' });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'org-1' } });
    fireEvent.click(screen.getByText('Choose company'));
  }

  it('creates through the existing route and reports success through useToast', async () => {
    postResponse = { ok: true, data: { id: 'mapping-1' } };
    render(<CreateMappingDialog integrationId="integration-1" driver={driver} hasGlobalLayout existingExternalOrgIds={[]} onClose={jest.fn()} onCreated={onCreated} />);
    await selectMapping();
    fireEvent.click(screen.getByRole('button', { name: 'Create mapping' }));

    await waitFor(() => expect(apiFetch).toHaveBeenLastCalledWith('/admin/integrations/integration-1/mappings', {
      method: 'POST',
      body: JSON.stringify({ companyId: 'company-1', externalOrgId: 'org-1', externalOrgName: 'Acme', enabled: true, filter: {} }),
    }));
    expect(toast.push).toHaveBeenCalledWith('Mapping created.', 'ok');
    expect(onCreated).toHaveBeenCalled();
  });

  it('reports mapping creation failures through useToast', async () => {
    postResponse = { ok: false, problem: { detail: 'Already mapped' } };
    render(<CreateMappingDialog integrationId="integration-1" driver={driver} hasGlobalLayout existingExternalOrgIds={[]} onClose={jest.fn()} onCreated={onCreated} />);
    await selectMapping();
    fireEvent.click(screen.getByRole('button', { name: 'Create mapping' }));

    await waitFor(() => expect(toast.push).toHaveBeenCalledWith('Already mapped', 'danger'));
    expect(onCreated).not.toHaveBeenCalled();
  });

  async function chooseOrg(value: string) {
    await screen.findByRole('option', { name: 'Acme' });
    fireEvent.change(screen.getByRole('combobox'), { target: { value } });
  }

  const fuzzy = (over: Record<string, unknown>) => ({
    externalOrgId: 'org-1', externalOrgName: 'Acme', tier: 'fuzzy', reason: 'Similar name', ambiguous: false, ...over,
  });

  it('shows the suggested company and its score for the selected organization, read-only', async () => {
    suggestionsResponse = {
      ok: true,
      data: {
        suggestions: [fuzzy({ companyId: 'c-9', companyName: 'Acme Systems', score: 0.93 })],
        unmatched: [],
        domainTier: true,
      },
    };
    render(<CreateMappingDialog integrationId="integration-1" driver={driver} hasGlobalLayout existingExternalOrgIds={[]} onClose={jest.fn()} onCreated={onCreated} />);
    await chooseOrg('org-1');

    expect(await screen.findByText(/Suggested: Acme Systems \(93% match\)/)).toBeInTheDocument();
    // Nothing is applied: no company is chosen and no mapping is posted.
    expect(apiFetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([]);
    expect(screen.getByRole('button', { name: 'Create mapping' })).toBeDisabled();
  });

  it('says "Multiple close matches" when several companies are close', async () => {
    suggestionsResponse = {
      ok: true,
      data: {
        suggestions: [
          fuzzy({ companyId: 'c-1', companyName: 'Brightpath East', score: 0.9, ambiguous: true }),
          fuzzy({ companyId: 'c-2', companyName: 'Brightpath West', score: 0.9, ambiguous: true }),
        ],
        unmatched: [],
        domainTier: true,
      },
    };
    render(<CreateMappingDialog integrationId="integration-1" driver={driver} hasGlobalLayout existingExternalOrgIds={[]} onClose={jest.fn()} onCreated={onCreated} />);
    await chooseOrg('org-1');

    expect(await screen.findByText(/Multiple close matches: Brightpath East, Brightpath West/)).toBeInTheDocument();
  });

  it('shows nothing, and no error, when the actor may not see every company (403)', async () => {
    render(<CreateMappingDialog integrationId="integration-1" driver={driver} hasGlobalLayout existingExternalOrgIds={[]} onClose={jest.fn()} onCreated={onCreated} />);
    await chooseOrg('org-1');

    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/admin/integrations/integration-1/mapping-suggestions'));
    expect(screen.queryByText(/Suggested:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Multiple close matches/)).not.toBeInTheDocument();
    expect(toast.push).not.toHaveBeenCalled();
    expect(screen.getByRole('combobox')).toHaveValue('org-1');
  });

  it('lists upstream organizations A to Z, case-insensitive with natural numbers (HaloPSA driver)', async () => {
    apiFetch.mockImplementation(async (path: string) => {
      if (path.endsWith('/source-orgs')) {
        return {
          ok: true,
          data: {
            orgs: [
              { externalId: 'h-10', name: 'site 10' },
              { externalId: 'h-b', name: 'Beta' },
              { externalId: 'h-2', name: 'Site 2' },
              { externalId: 'h-a', name: 'acme' },
            ],
          },
        };
      }
      return suggestionsResponse;
    });
    const haloDriver = { label: 'HaloPSA', capabilities: { listSourceOrgs: true } } as never;
    render(<CreateMappingDialog integrationId="integration-1" driver={haloDriver} hasGlobalLayout existingExternalOrgIds={[]} onClose={jest.fn()} onCreated={onCreated} />);

    await screen.findByRole('option', { name: 'acme' });
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Select an organization…',
      'acme',
      'Beta',
      'Site 2',
      'site 10',
    ]);
  });
});
