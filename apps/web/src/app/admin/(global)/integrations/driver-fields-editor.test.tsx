/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { DriverFieldsEditor } from './driver-fields-editor';

const apiFetch = jest.fn();
jest.mock('../../../../lib/api', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

const field = {
  key: 'domainsCompanySlug',
  label: 'Sync domains into company',
  kind: 'company' as const,
  required: false,
};

afterEach(() => apiFetch.mockReset());

const archiveField = {
  key: 'autoArchiveExpiredDomains',
  label: 'Automatically archive expired domains',
  kind: 'boolean' as const,
  required: false,
  default: false,
};

it('offers automatic archiving only with a company and defaults to off', () => {
  const onChange = jest.fn();
  const props = { title: 'Configuration', fields: [archiveField], onChange };
  const { rerender } = render(<DriverFieldsEditor {...props} values={{}} />);
  expect(screen.queryByRole('checkbox')).toBeNull();
  const values = { domainsCompanySlug: 'client' };
  rerender(<DriverFieldsEditor {...props} values={values} />);
  const checkbox = screen.getByRole('checkbox', { name: archiveField.label });
  expect(checkbox).not.toBeChecked();
  fireEvent.click(checkbox);
  expect(onChange).toHaveBeenCalledWith({ ...values, autoArchiveExpiredDomains: true });
  rerender(<DriverFieldsEditor {...props} values={{ ...values, autoArchiveExpiredDomains: true }} />);
  expect(checkbox).toBeChecked();
  fireEvent.click(checkbox);
  expect(onChange).toHaveBeenCalledWith({ ...values, autoArchiveExpiredDomains: false });
});

it.each([true, false])('shows a setting the user cannot change (%s) read-only, with the reason on the page', (on) => {
  const reason = 'Only someone with full access to every company can change this setting.';
  render(
    <DriverFieldsEditor
      title="Configuration"
      fields={[{ ...archiveField, description: 'Off by default.', disabledReason: reason }]}
      values={{ domainsCompanySlug: 'client', autoArchiveExpiredDomains: on }}
      onChange={jest.fn()}
    />,
  );
  const checkbox = screen.getByRole<HTMLInputElement>('checkbox');
  expect(checkbox).toBeDisabled();
  expect(checkbox.checked).toBe(on);
  expect(screen.getByText(`${reason} Off by default.`)).toBeInTheDocument();
});

it('shows the saved company by name, looked up from its slug', async () => {
  apiFetch.mockResolvedValue({
    ok: true,
    data: {
      items: [
        { id: 'c-2', name: 'Acme Labs', slug: 'acme-labs', archivedAt: null },
        { id: 'c-1', name: 'Acme Industries', slug: 'acme-industries', archivedAt: null },
      ],
    },
  });
  render(
    <DriverFieldsEditor
      title="Configuration"
      fields={[field]}
      values={{ domainsCompanySlug: 'acme-industries' }}
      onChange={() => undefined}
    />,
  );
  expect(await screen.findByText('Acme Industries')).toBeInTheDocument();
  expect(apiFetch.mock.calls[0][0]).toMatch(/^\/companies\?q=acme-industries/);
});

it('hides the archive setting while no company is chosen, and keeps it for when one is chosen again', async () => {
  apiFetch.mockResolvedValue({
    ok: true,
    data: { items: [{ id: 'c-1', name: 'Acme Industries', slug: 'acme-industries', archivedAt: null }] },
  });
  const saved = { accountId: 'acct', domainsCompanySlug: 'acme-industries', autoArchiveExpiredDomains: true };
  const onChange = jest.fn();
  function Form() {
    const [values, setValues] = useState<Record<string, unknown>>(saved);
    return (
      <DriverFieldsEditor
        title="Configuration"
        fields={[field, { ...archiveField, disabledReason: 'Read-only.' }]}
        values={values}
        onChange={(next) => {
          onChange(next);
          setValues(next);
        }}
      />
    );
  }
  render(<Form />);
  await screen.findByText('Acme Industries');
  fireEvent.click(screen.getByRole('button', { name: 'Clear selected company' }));
  expect(onChange).toHaveBeenLastCalledWith({ ...saved, domainsCompanySlug: undefined });
  expect(screen.queryByRole('checkbox')).toBeNull();

  const search = screen.getByPlaceholderText(/Search for a company/);
  fireEvent.focus(search);
  fireEvent.change(search, { target: { value: 'Acme' } });
  fireEvent.click(await screen.findByText('Acme Industries'));
  expect(onChange).toHaveBeenLastCalledWith(saved);
  expect(screen.getByRole('checkbox')).toBeChecked();
});

it('still shows a saved slug the user cannot list', async () => {
  apiFetch.mockResolvedValue({ ok: true, data: { items: [] } });
  render(
    <DriverFieldsEditor
      title="Configuration"
      fields={[field]}
      values={{ domainsCompanySlug: 'hidden-co' }}
      onChange={() => undefined}
    />,
  );
  expect((await screen.findAllByText(/hidden-co/)).length).toBeGreaterThan(0);
});
