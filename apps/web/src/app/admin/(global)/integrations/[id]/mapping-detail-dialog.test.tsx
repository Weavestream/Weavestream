/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MappingDetailDialog } from './mapping-detail-dialog';

const apiFetch = jest.fn();
const toast = { push: jest.fn() };
const changedAction = jest.fn();

jest.mock('../../../../../lib/api', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
jest.mock('../../../../../lib/timezone-context', () => ({ FormattedDateTime: ({ value }: { value: string }) => <span>{value}</span> }));
jest.mock('../../../../../components/ui', () => ({
  Btn: ({ children, loading: _loading, icon: _icon, kind: _kind, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & Record<string, unknown>) => <button {...props}>{children}</button>,
  CheckboxOption: ({ label, checked, onChange }: { label: string; checked: boolean; onChange: (next: boolean) => void }) => (
    <label><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />{label}</label>
  ),
  Dialog: ({ title, children, footer }: { title: string; children: React.ReactNode; footer: React.ReactNode }) => <section aria-label={title}>{children}{footer}</section>,
  Field: ({ label, children }: { label: string; children: React.ReactNode }) => <label>{label}{children}</label>,
  Icon: { trash: null },
  Select: (props: React.SelectHTMLAttributes<HTMLSelectElement>) => <select {...props} />,
  Tag: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  useToast: () => toast,
}));

const integration = { id: 'integration-1' } as never;
const mapping = {
  id: 'mapping-1', companyId: 'company-1', companyName: 'Company One', externalOrgId: 'org-1',
  externalOrgName: 'Acme', enabled: true, updatedAt: '2026-07-14T00:00:00.000Z', filter: {},
} as never;

describe('MappingDetailDialog', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    toast.push.mockReset();
    changedAction.mockReset();
  });

  it('saves through the existing route and reports success through useToast', async () => {
    apiFetch.mockResolvedValue({ ok: true, data: {} });
    render(<MappingDetailDialog integration={integration} mapping={mapping} closeAction={jest.fn()} changedAction={changedAction} />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'off' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/admin/integrations/integration-1/mappings/mapping-1', {
      method: 'PATCH', body: JSON.stringify({ enabled: false }),
    }));
    expect(toast.push).toHaveBeenCalledWith('Mapping saved.', 'ok');
    expect(changedAction).toHaveBeenCalled();
  });

  it('reports mapping save failures through useToast', async () => {
    apiFetch.mockResolvedValue({ ok: false, problem: { detail: 'Could not update' } });
    render(<MappingDetailDialog integration={integration} mapping={mapping} closeAction={jest.fn()} changedAction={changedAction} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(toast.push).toHaveBeenCalledWith('Could not update', 'danger'));
    expect(changedAction).not.toHaveBeenCalled();
  });

  const fillable = { ...(mapping as object), profileFillEnabled: false } as never;

  it('offers the profile fill only for a driver that can read one, and saves the choice', async () => {
    apiFetch.mockResolvedValue({ ok: true, data: {} });
    const { unmount } = render(<MappingDetailDialog integration={integration} mapping={fillable} driver={{ label: 'Other', capabilities: {} } as never} closeAction={jest.fn()} changedAction={changedAction} />);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    unmount();

    render(<MappingDetailDialog integration={integration} mapping={fillable} driver={{ label: 'HaloPSA', capabilities: { companyProfile: true } } as never} canManageCompanies closeAction={jest.fn()} changedAction={changedAction} />);
    const box = screen.getByRole('checkbox', { name: 'Fill company details from HaloPSA' });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/admin/integrations/integration-1/mappings/mapping-1', {
      method: 'PATCH', body: JSON.stringify({ enabled: true, profileFillEnabled: true }),
    }));
  });

  it('does not send the fill setting when only another setting changed', async () => {
    apiFetch.mockResolvedValue({ ok: true, data: {} });
    render(<MappingDetailDialog integration={integration} mapping={fillable} driver={{ label: 'HaloPSA', capabilities: { companyProfile: true } } as never} canManageCompanies closeAction={jest.fn()} changedAction={changedAction} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/admin/integrations/integration-1/mappings/mapping-1', {
      method: 'PATCH', body: JSON.stringify({ enabled: true }),
    }));
  });

  it('shows a network failure and frees the buttons', async () => {
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'));
    render(<MappingDetailDialog integration={integration} mapping={fillable} closeAction={jest.fn()} changedAction={changedAction} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText(/Could not reach Weavestream/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  });

  it('hides the profile fill from someone who may not manage companies, and never sends it', async () => {
    apiFetch.mockResolvedValue({ ok: true, data: {} });
    render(<MappingDetailDialog integration={integration} mapping={fillable} driver={{ label: 'HaloPSA', capabilities: { companyProfile: true } } as never} closeAction={jest.fn()} changedAction={changedAction} />);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/admin/integrations/integration-1/mappings/mapping-1', {
      method: 'PATCH', body: JSON.stringify({ enabled: true }),
    }));
  });
});

describe('MappingDetailDialog client filters (UniFi)', () => {
  const unifi = { key: 'unifi', label: 'UniFi', capabilities: {} } as never;
  const withClients = {
    id: 'integration-1',
    resources: [{ id: 'r-clients', resourceKey: 'clients', enabled: true }],
  } as never;
  const withoutClients = {
    id: 'integration-1',
    resources: [{ id: 'r-devices', resourceKey: 'devices', enabled: true }],
  } as never;
  const filtered = {
    ...(mapping as object),
    filter: { productLines: ['network'], managedOnly: true, clientConnectionTypes: ['wired'], excludeGuestClients: true },
  } as never;

  beforeEach(() => {
    apiFetch.mockReset();
    apiFetch.mockResolvedValue({ ok: true, data: {} });
    toast.push.mockReset();
    changedAction.mockReset();
  });

  it('shows the Client filters section only for UniFi with a Clients resource', () => {
    const { unmount } = render(<MappingDetailDialog integration={withClients} mapping={mapping} driver={unifi} closeAction={jest.fn()} changedAction={changedAction} />);
    expect(screen.getByText('Client filters')).toBeInTheDocument();
    unmount();

    const { unmount: unmountNoClients } = render(<MappingDetailDialog integration={withoutClients} mapping={mapping} driver={unifi} closeAction={jest.fn()} changedAction={changedAction} />);
    expect(screen.queryByText('Client filters')).not.toBeInTheDocument();
    unmountNoClients();

    render(<MappingDetailDialog integration={withClients} mapping={mapping} driver={{ key: 'halopsa', label: 'HaloPSA', capabilities: {} } as never} closeAction={jest.fn()} changedAction={changedAction} />);
    expect(screen.queryByText('Client filters')).not.toBeInTheDocument();
  });

  it('reflects the saved choices in the boxes', () => {
    render(<MappingDetailDialog integration={withClients} mapping={filtered} driver={unifi} closeAction={jest.fn()} changedAction={changedAction} />);
    expect(screen.getByRole('checkbox', { name: 'Wired clients' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Wireless clients' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Skip guest network clients' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Only clients with a name' })).not.toBeChecked();
  });

  it('writes the client keys and keeps productLines and managedOnly', async () => {
    render(<MappingDetailDialog integration={withClients} mapping={filtered} driver={unifi} closeAction={jest.fn()} changedAction={changedAction} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Wireless clients' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Only clients with a name' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(apiFetch).toHaveBeenCalled());
    const [, init] = apiFetch.mock.calls[0] as [string, { body: string }];
    expect(JSON.parse(init.body)).toEqual({
      enabled: true,
      filter: {
        productLines: ['network'],
        managedOnly: true,
        clientConnectionTypes: ['wired', 'wireless'],
        excludeGuestClients: true,
        requireClientName: true,
      },
    });
  });

  it('drops the client keys it no longer needs and keeps the rest of the blob', async () => {
    render(<MappingDetailDialog integration={withClients} mapping={filtered} driver={unifi} closeAction={jest.fn()} changedAction={changedAction} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Wired clients' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Skip guest network clients' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(apiFetch).toHaveBeenCalled());
    const [, init] = apiFetch.mock.calls[0] as [string, { body: string }];
    expect(JSON.parse(init.body).filter).toEqual({ productLines: ['network'], managedOnly: true });
  });
});
