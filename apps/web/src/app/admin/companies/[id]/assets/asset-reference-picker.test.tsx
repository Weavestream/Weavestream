/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { AssetReferencePicker } from './asset-reference-picker';

const apiFetch = jest.fn();
jest.mock('@/lib/api', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
const onChange = jest.fn();
const props = {
  companyId: 'company',
  targetLayoutId: null,
  value: null,
  multiple: false,
  onChange,
  controlStyle: {},
};
const row = { id: 'firewall', name: 'FW-01', layoutName: 'Firewalls' };
beforeEach(() => {
  jest.clearAllMocks();
});

it('leaves an unconfigured asset field closed', () => {
  render(<AssetReferencePicker {...props} />);
  expect(screen.getByText(/Field has no target layout/)).toBeVisible();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(apiFetch).not.toHaveBeenCalled();
});

it('preserves a configured layout filter, self exclusion and multiple selection', async () => {
  apiFetch.mockResolvedValueOnce({
    ok: true,
    data: { items: [row, { ...row, id: 'self', name: 'Self' }] },
  });
  render(
    <AssetReferencePicker {...props} targetLayoutId="network" currentAssetId="self" multiple />,
  );
  fireEvent.click(screen.getByRole('combobox'));
  const option = await screen.findByRole('option');
  expect(apiFetch.mock.calls[0][0]).toContain('layout=network');
  expect(screen.queryByText('Self')).toBeNull();
  fireEvent.click(option);
  expect(onChange).toHaveBeenCalledWith(['firewall']);
});

it('shows a network failure separately, then searches across layouts by keyboard', async () => {
  apiFetch.mockRejectedValueOnce(new Error());
  render(<AssetReferencePicker {...props} allLayouts />);
  fireEvent.click(screen.getByRole('combobox'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Asset search failed');
  expect(screen.queryByText(/No assets/)).toBeNull();
  const input = screen.getByPlaceholderText('Search assets by name or field');
  apiFetch.mockResolvedValueOnce({ ok: true, data: { items: [row] } });
  fireEvent.change(input, { target: { value: 'FW' } });
  expect(await screen.findByRole('option')).toHaveTextContent('Firewalls');
  expect(apiFetch.mock.calls[1][0]).not.toContain('layout=');
  expect(apiFetch.mock.calls[1][0]).toContain('q=FW');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onChange).toHaveBeenCalledWith('firewall');
  expect(screen.queryByRole('listbox')).toBeNull();
});
