/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { TextEncoder } from 'node:util';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { RackDetail } from '@weavestream/shared';
import { ToastProvider } from '@/components/ui';
import { RackActions } from './rack-actions';
import { RackList } from './rack-list';
import { draftFor } from './[rackId]/placement';

const apiFetch = jest.fn();
const push = jest.fn();
const refresh = jest.fn();
jest.mock('@/lib/api', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh }) }));
const date = new Date().toISOString();
const rack: RackDetail = {
  id: 'rack',
  companyId: 'company',
  name: 'Comms cabinet',
  site: 'Riverside',
  room: 'Office',
  description: null,
  revision: 4,
  height: 12,
  u1AtTop: false,
  archivedAt: null,
  createdAt: date,
  updatedAt: date,
  largestOpening: 12,
  placements: [],
};
beforeAll(() => Object.assign(globalThis, { TextEncoder }));
beforeEach(() => {
  jest.clearAllMocks();
});
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
function show(detail?: RackDetail, canWrite = true) {
  render(
    <ToastProvider>
      <RackActions companyId="company" rack={detail} racks={[rack]} canWrite={canWrite} />
    </ToastProvider>,
  );
}
function submit(name: string) {
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name }));
}

it('creates a named custom-height rack, keeping the form after network failure', async () => {
  show();
  click('New rack');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Core cabinet' } });
  fireEvent.change(screen.getByLabelText('Height (U)'), { target: { value: '17' } });
  fireEvent.click(screen.getByLabelText('U1 at top'));
  apiFetch.mockRejectedValueOnce(new Error());
  submit('Create rack');
  expect(await screen.findByRole('alert')).toHaveTextContent('Unable to reach');
  expect(screen.getByLabelText('Name')).toHaveValue('Core cabinet');
  apiFetch.mockResolvedValueOnce({ ok: true, data: rack });
  submit('Create rack');
  await waitFor(() => expect(push).toHaveBeenCalledWith('/admin/companies/company/racks/rack'));
  expect(apiFetch.mock.calls[1][0]).toBe('/companies/company/racks');
  expect(JSON.parse(apiFetch.mock.calls[1][1].body)).toEqual({
    name: 'Core cabinet',
    height: 17,
    site: null,
    room: null,
    description: null,
    u1AtTop: true,
  });
});

it('hides all mutations from a reader', () => {
  show(rack, false);
  expect(screen.queryByRole('button')).toBeNull();
});

it('avoids an unchanged write and sends the original revision when editing', async () => {
  show(rack);
  click('Edit rack');
  expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Room'), { target: { value: 'Basement' } });
  apiFetch.mockResolvedValueOnce({ ok: false, status: 409 });
  submit('Save changes');
  expect(await screen.findByRole('button', { name: 'Refresh rack' })).toBeEnabled();
  expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toMatchObject({
    room: 'Basement',
    revision: 4,
  });
});

it('requires fresh confirmation when restore conflicts change without a revision change', async () => {
  const link = (id: string, bottom: number, name: string, conflict: boolean) => ({
    ...draftFor({ bottom, face: 'front', height: 1, assetId: id + '-asset' }),
    id,
    rackId: rack.id,
    companyId: rack.companyId,
    archivedAt: date,
    conflict,
    needsReview: false,
    asset: {
      id: id + '-asset',
      name,
      archivedAt: null,
      layoutName: 'Servers',
      layoutColor: null,
    },
  });
  const view = (first: boolean, second: boolean) => {
    const detail = {
      ...rack,
      archivedAt: date,
      placements: [link('link', 0, 'HV-01', first), link('other', 1, 'HV-02', second)],
    };
    return (
      <ToastProvider>
        <RackActions companyId="company" rack={detail} racks={[rack]} canWrite />
      </ToastProvider>
    );
  };
  const ui = render(view(true, false));
  click('Restore rack');
  const dialog = within(screen.getByRole('dialog'));
  const restore = dialog.getByRole('button', { name: 'Restore rack' });
  expect(restore).toBeDisabled();
  expect(dialog.getByText(/HV-01/)).toBeVisible();
  expect(dialog.queryByText(/HV-02/)).toBeNull();
  fireEvent.click(dialog.getByRole('checkbox'));
  apiFetch.mockResolvedValueOnce({ ok: false, status: 409 });
  submit('Restore rack');
  fireEvent.click(await dialog.findByRole('button', { name: 'Refresh rack' }));
  expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toEqual({ revision: 4, detachIds: ['link'] });
  expect(dialog.getByRole('checkbox')).not.toBeChecked();
  ui.rerender(view(true, true));
  expect(dialog.getByText(/HV-02/)).toBeVisible();
  expect(restore).toBeDisabled();
  fireEvent.click(dialog.getByRole('checkbox'));
  expect(restore).toBeEnabled();

  ui.rerender(view(false, true));
  expect(dialog.getByRole('checkbox')).not.toBeChecked();
  expect(restore).toBeDisabled();
  fireEvent.click(dialog.getByRole('checkbox'));
  apiFetch.mockResolvedValueOnce({ ok: true, data: rack });
  submit('Restore rack');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(JSON.parse(apiFetch.mock.calls[1][1].body)).toEqual({ revision: 4, detachIds: ['other'] });
});

it('filters by archive state, site and name and links to the selected rack', () => {
  render(
    <RackList
      racks={[rack, { ...rack, id: 'two', name: 'Corner', site: 'West', archivedAt: date }]}
      timeZone="UTC"
    />,
  );
  expect(screen.getByRole('link', { name: 'Comms cabinet' })).toHaveAttribute(
    'href',
    '/admin/companies/company/racks/rack',
  );
  expect(screen.queryByText('Corner')).toBeNull();
  fireEvent.change(screen.getByLabelText('Archive state'), { target: { value: 'all' } });
  fireEvent.change(screen.getByLabelText('Site'), { target: { value: 'West' } });
  expect(screen.queryByText('Comms cabinet')).toBeNull();
  expect(screen.getByText('Corner')).toBeVisible();
  fireEvent.change(screen.getByLabelText('Find rack by name'), { target: { value: 'rack' } });
  expect(screen.getByText('No racks match these filters.')).toBeVisible();
});

it('links rack rows to the portal when given a portal base path', () => {
  render(<RackList racks={[rack]} timeZone="UTC" baseHref="/portal/riverside" />);
  expect(screen.getByRole('link', { name: 'Comms cabinet' })).toHaveAttribute(
    'href',
    '/portal/riverside/racks/rack',
  );
});
