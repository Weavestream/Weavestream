/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { TextEncoder } from 'node:util';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { rackLargestOpening, type RackDetail, type RackPlacement } from '@weavestream/shared';
import { ToastProvider } from '@/components/ui';
import { makePhoto } from '@/components/photos/test-photo';
import { uploadFile } from '@/lib/upload-client';
import { draftFor } from './placement';
import { RackWorkspace } from './rack-workspace';

jest.mock('./rack.module.css', () => ({}));
jest.mock('@/lib/upload-client', () => ({
  ...jest.requireActual('@/lib/upload-client'),
  uploadFile: jest.fn(),
}));
const apiFetch = jest.fn();
const refresh = jest.fn();
const push = jest.fn();
jest.mock('@/lib/api', () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }));
jest.mock('../../assets/asset-reference-picker', () => ({
  AssetReferencePicker: ({ onChange }: { onChange: (id: string) => void }) => (
    <button onClick={() => onChange('00000000-0000-4000-a000-000000000003')}>Choose LTE-02</button>
  ),
}));

const id = (n: number) => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`;
const make = (n: number, label: string, overrides: Partial<RackPlacement> = {}): RackPlacement => ({
  ...draftFor({ label }),
  id: id(n),
  companyId: id(1),
  rackId: id(2),
  archivedAt: null,
  asset: null,
  conflict: false,
  needsReview: false,
  ...overrides,
});
const asset = {
  id: id(3),
  name: 'LTE-02',
  layoutName: 'Modem',
  layoutColor: null,
  archivedAt: null,
};
const shelf = make(10, 'Rear shelf', {
  kind: 'shelf',
  positions: 2,
  face: 'rear',
  bottom: 9,
  height: 1,
});
const ont = make(11, 'ONT-01', { parentId: shelf.id, position: 1 });
const hold = make(12, 'LTE backup', { kind: 'reservation', parentId: shelf.id, position: 2 });
const rows = [
  make(13, 'Patch panel', { face: 'front', height: 1, bottom: 11 }),
  make(14, 'SW-01', { face: 'front', height: 1, bottom: 10 }),
  make(15, 'FW-01', { face: 'front', height: 1, bottom: 9 }),
  shelf,
  ont,
  hold,
  make(16, 'PDU-B', { face: 'rear', height: 1, bottom: 7 }),
  make(17, 'HV-01', { face: 'front', fullDepth: true, height: 2, bottom: 5 }),
  make(18, 'SW-02', { face: 'front', height: 1, bottom: 2 }),
  make(19, 'UPS-01', { face: 'front', fullDepth: true, height: 2, bottom: 0 }),
  make(20, 'PDU-A', { rail: 'left', railOrder: 1 }),
];
const rack: RackDetail = {
  companyId: id(1),
  id: id(2),
  name: 'Comms cabinet',
  site: 'Riverside',
  room: null,
  description: null,
  height: 12,
  u1AtTop: false,
  revision: 5,
  archivedAt: null,
  createdAt: '',
  updatedAt: '',
  placements: rows,
  largestOpening: rackLargestOpening(12, rows),
};
function show(value = rack, highlighted?: string, canWrite = true, racks = [rack]) {
  render(
    <ToastProvider>
      <RackWorkspace rack={value} racks={racks} canWrite={canWrite} highlighted={highlighted} />
    </ToastProvider>,
  );
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const payload = () => JSON.parse(apiFetch.mock.calls.at(-1)![1].body);
beforeAll(() => {
  Object.assign(globalThis, { TextEncoder });
});
beforeEach(() => {
  apiFetch.mockReset();
  jest.mocked(uploadFile).mockReset();
  refresh.mockClear();
  push.mockClear();
});

const photo = makePhoto({
  companyId: rack.companyId,
  attachedToType: 'rack',
  attachedToId: rack.id,
  caption: 'Rear shelf',
});
const gallery = (items = [photo]) => ({ ok: true, data: { items, nextCursor: null } });

it.each([false, true])(
  'opens originals in a new tab without edits for readers or archived racks (archived=%s)',
  async (archived) => {
    apiFetch.mockResolvedValueOnce(gallery());
    show(
      { ...rack, photoCount: 1, archivedAt: archived ? '2026-12-01' : null },
      undefined,
      archived,
    );
    click('Photos (1)');
    const link = await screen.findByRole('link', { name: 'Rear shelf' });
    expect(link).toHaveAttribute('href', photo.downloadUrl);
    expect(link).toHaveAttribute('target', '_blank');
    expect(apiFetch.mock.calls[0][0]).toBe(
      `/companies/${rack.companyId}/photos?attachedToType=rack&attachedToId=${rack.id}`,
    );
    expect(screen.queryByRole('button', { name: /Add photos|Delete this rack/ })).toBeNull();
  },
);

it('loads on demand, retries errors, uploads a caption and removes a photo after confirmation', async () => {
  apiFetch.mockRejectedValueOnce(new Error()).mockResolvedValueOnce(gallery([]));
  show({ ...rack, photoCount: 0 });
  expect(apiFetch).not.toHaveBeenCalled();
  click('Photos (0)');
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('No photos on this rack yet.')).toBeVisible();
  const file = new File(['fixture'], 'rack.jpg', { type: 'image/jpeg' });
  fireEvent.change(screen.getByLabelText('Choose photos'), { target: { files: [file] } });
  change('Caption (optional)', 'Rear shelf');
  apiFetch.mockResolvedValueOnce(gallery());
  jest.mocked(uploadFile).mockResolvedValueOnce(photo);
  click('Upload photo');
  expect(await screen.findByRole('link', { name: 'Rear shelf' })).toBeVisible();
  expect(uploadFile).toHaveBeenCalledWith(
    expect.objectContaining({
      file,
      companyId: rack.companyId,
      attachTo: { type: 'rack', id: rack.id },
      rackCaption: 'Rear shelf',
    }),
  );
  click('Delete this rack image');
  apiFetch.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(gallery([]));
  click('Delete');
  expect(await screen.findByText('No photos on this rack yet.')).toBeVisible();
  expect(apiFetch).toHaveBeenCalledWith(`/companies/${rack.companyId}/photos/${photo.id}`, {
    method: 'DELETE',
  });
  expect(refresh).toHaveBeenCalledTimes(2);
});

it('keeps only the failed photo for retry when a batch has an oversized caption', async () => {
  apiFetch.mockResolvedValueOnce(gallery([])).mockResolvedValueOnce(gallery());
  show({ ...rack, photoCount: 0 });
  click('Photos (0)');
  await screen.findByText('No photos on this rack yet.');
  const files = ['rear.jpg', 'front.jpg'].map(
    (name) => new File(['fixture'], name, { type: 'image/jpeg' }),
  );
  fireEvent.change(screen.getByLabelText('Choose photos'), { target: { files } });
  fireEvent.change(screen.getAllByLabelText('Caption (optional)')[1]!, {
    target: { value: 'é'.repeat(257) },
  });
  jest.mocked(uploadFile).mockResolvedValue(photo);
  click('Upload 2 photos');
  expect(await screen.findByText(/512 UTF-8 bytes/)).toBeVisible();
  expect(uploadFile).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('rear.jpg')).toBeNull();
  change('Caption (optional)', 'Front');
  apiFetch.mockResolvedValueOnce(gallery());
  click('Upload photo');
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  expect(uploadFile).toHaveBeenLastCalledWith(
    expect.objectContaining({ file: files[1], rackCaption: 'Front' }),
  );
});

it('rejects a HEIC photo before it uploads', async () => {
  apiFetch.mockResolvedValueOnce(gallery([]));
  show({ ...rack, photoCount: 0 });
  click('Photos (0)');
  await screen.findByText('No photos on this rack yet.');
  const file = new File(['fixture'], 'IMG_0001.HEIC', { type: '' });
  fireEvent.change(screen.getByLabelText('Choose photos'), { target: { files: [file] } });
  click('Upload photo');
  expect(await screen.findByText(/HEIC and HEIF photos are not supported/)).toBeVisible();
  expect(uploadFile).not.toHaveBeenCalled();
  expect(screen.getByText('IMG_0001.HEIC')).toBeVisible();
});

it('installs into one reserved shelf position, preserving the adjacent device and opposite face', async () => {
  show();
  click(/rear U10/);
  click(/LTE backup/);
  click('Install in reserved position');
  fireEvent.click(screen.getByLabelText('Link existing asset'));
  apiFetch.mockResolvedValueOnce({ ok: true, data: { location: null } });
  click('Choose LTE-02');
  await waitFor(() => expect(button('Install')).toBeEnabled());
  apiFetch.mockResolvedValueOnce({
    ok: true,
    data: {
      ...rack,
      revision: 6,
      placements: rows.map((p) =>
        p === hold ? { ...hold, kind: 'equipment', label: null, assetId: asset.id, asset } : p,
      ),
    },
  });
  click('Install');
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  expect(payload()).toEqual({
    action: 'save',
    revision: 5,
    id: hold.id,
    placement: { ...draftFor(hold), kind: 'equipment', label: null, assetId: asset.id },
  });
  expect(button(/front U10/)).toHaveTextContent('FW-01');
  expect(button(/rear U10/)).toHaveTextContent('ONT-01');
  expect(button(/rear U10/)).toHaveTextContent('LTE-02');
  click(/rear U10/);
  click(/LTE-02/);
  expect(screen.getByRole('link', { name: 'Open asset' })).toHaveAttribute(
    'href',
    `/admin/companies/${id(1)}/assets/${id(3)}`,
  );
});
it('offers only U4–5 for a 2U full-depth server and identifies the rear blocker', () => {
  show();
  click('Find space');
  change('Height (U)', '2');
  expect(screen.getByRole('status')).toHaveTextContent('1 valid start');
  expect(screen.getByText('Blocked by PDU-B · rear')).toBeInTheDocument();
  click('U4–5');
  expect(screen.getByLabelText('Starting U')).toHaveValue(4);
  expect(screen.getByLabelText('Height (U)', { selector: '#placement-height' })).toHaveValue(2);
  expect(screen.getByRole('checkbox', { name: /Full depth/ })).toBeChecked();
});
it('offers another position on a full shelf and applies the new rack revision on the next save', async () => {
  show();
  click(/rear U10/);
  apiFetch.mockResolvedValueOnce({
    ok: true,
    data: {
      ...rack,
      revision: 6,
      placements: rows.map((p) => (p === shelf ? { ...p, positions: 3 } : p)),
    },
  });
  click(/Add to shelf/);
  expect(await screen.findByLabelText('Position')).toHaveValue('3');
  expect(payload().placement.positions).toBe(3);
  change('Label (required)', 'Router');
  apiFetch.mockResolvedValueOnce({ ok: false, status: 409 });
  click('Add to rack');
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save placement');
  expect(payload()).toMatchObject({
    revision: 6,
    placement: { parentId: shelf.id, position: 3, label: 'Router' },
  });
  click('Refresh and keep draft');
  await waitFor(() => expect(button('Add to rack')).toBeEnabled());
  expect(screen.getByLabelText('Label (required)')).toHaveValue('Router');
});
it('shows placement from a backlink and keeps read-only and archived racks noninteractive for writes', () => {
  show({ ...rack, archivedAt: '2026-01-01' }, ont.id);
  expect(screen.getByRole('dialog')).toHaveTextContent('Position 1');
  expect(screen.queryByText('Edit / Move')).toBeNull();
  click('View shelf');
  expect(screen.queryByText(/Add to shelf/)).toBeNull();
  click('Close');
  expect(screen.queryByText('Add 0U item')).toBeNull();
  expect(screen.queryByText('Find space')).toBeNull();
});
it('mirrors the visual order of a full-depth shelf on the opposite face', () => {
  show({ ...rack, placements: [{ ...shelf, fullDepth: true }, ont, hold] }, undefined, false);
  expect(button(/front U10/)).toHaveTextContent(/Reserved.*ONT-01/);
  expect(button(/rear U10/)).toHaveTextContent(/ONT-01.*Reserved/);
  click(/front U10/);
  expect(within(screen.getByRole('dialog')).queryByText(/Add to shelf/)).toBeNull();
});
it('converts a device into a three-position shelf only after confirmation', async () => {
  show();
  click(/front U10/);
  click('Convert to shared shelf');
  change('Shelf positions', '3');
  expect(apiFetch).not.toHaveBeenCalled();
  apiFetch.mockResolvedValueOnce({ ok: true, data: rack });
  click('Confirm conversion');
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(payload()).toEqual({ action: 'convert', id: id(15), revision: 5, positions: 3 });
});
it('checks destination occupancy before moving a shelf, then requests an atomic cross-rack move', async () => {
  const destination = {
    ...rack,
    id: id(50),
    name: 'Closet',
    revision: 10,
    placements: [make(51, 'UPS', { bottom: 9, height: 1, face: 'rear' })],
  };
  show(rack, shelf.id, true, [rack, destination]);
  click('Edit / Move');
  apiFetch.mockResolvedValueOnce({ ok: true, data: destination });
  change('Destination rack', destination.id);
  expect(await screen.findByRole('alert')).toHaveTextContent('Blocked by UPS');
  expect(button('Move')).toBeDisabled();
  change('Starting U', '8');
  apiFetch.mockResolvedValueOnce({ ok: true, data: destination });
  click('Move');
  await waitFor(() => expect(push).toHaveBeenCalled());
  expect(payload()).toMatchObject({
    action: 'save',
    id: shelf.id,
    revision: 5,
    destination: { rackId: id(50), revision: 10 },
    placement: { bottom: 7, positions: 2 },
  });
});

it('retains size and metadata when moving an already-mounted asset from the picker', async () => {
  const equipment = make(59, 'Backup router', {
    asset,
    assetId: asset.id,
    rackId: id(58),
    face: 'front',
    bottom: 0,
    height: 2,
    fullDepth: true,
    notes: 'Top shelf',
    color: '#339977',
  });
  const source = { ...rack, id: id(58), name: 'Server room', revision: 8, placements: [equipment] };
  show();
  click(/Add at front U4/);
  change('What to add', 'link');
  apiFetch
    .mockResolvedValueOnce({
      ok: true,
      data: { location: { rackId: source.id, placementId: equipment.id } },
    })
    .mockResolvedValueOnce({ ok: true, data: source });
  click('Choose LTE-02');
  await waitFor(() => expect(button('Move')).toBeEnabled());
  expect(screen.getByLabelText('Height (U)')).toHaveValue(2);
  expect(screen.getByText(/To · Riverside · Comms cabinet/)).toHaveTextContent('U4–5');
  apiFetch.mockResolvedValueOnce({ ok: true, data: rack });
  click('Move');
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(apiFetch.mock.calls.at(-1)![0]).toBe(
    `/companies/${rack.companyId}/racks/${source.id}/placements`,
  );
  expect(payload()).toMatchObject({
    action: 'save',
    id: equipment.id,
    revision: 8,
    destination: { rackId: rack.id, revision: 5 },
    placement: { ...draftFor(equipment), bottom: 3 },
  });
});

it('treats network failure as unknown for both lookups and saves', async () => {
  show();
  click(/Add at front U4/);
  change('What to add', 'link');
  apiFetch.mockRejectedValueOnce(new Error());
  click('Choose LTE-02');
  expect(await screen.findByRole('alert')).toHaveTextContent('Location unavailable');
  expect(button('Add to rack')).toBeDisabled();
  apiFetch.mockResolvedValueOnce({ ok: true, data: { location: null } });
  click('Retry');
  await waitFor(() => expect(button('Add to rack')).toBeEnabled());
  apiFetch.mockRejectedValueOnce(new Error());
  click('Add to rack');
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm');
  expect(button('Add to rack')).toBeEnabled();
});

it('uses the smallest displayed U for top-down numbering and writes physical bottom offsets', async () => {
  show({ ...rack, u1AtTop: true });
  click(/Add at front U8/);
  change('Height (U)', '2');
  change('Label (required)', 'Storage');
  expect(screen.getByText(/To · Riverside · Comms cabinet/)).toHaveTextContent('U8–9');
  apiFetch.mockResolvedValueOnce({ ok: true, data: rack });
  click('Add to rack');
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(payload()).toMatchObject({ placement: { bottom: 3, height: 2 } });
});

it('keeps the second position stable when removing the first and never offers removal of a nonempty shelf', async () => {
  show(rack, shelf.id);
  expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
  click(/ONT-01/);
  click('Remove');
  apiFetch.mockResolvedValueOnce({
    ok: true,
    data: { ...rack, revision: 6, placements: rows.filter((p) => p !== ont) },
  });
  click('Confirm removal');
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(payload()).toEqual({ action: 'remove', revision: 5, id: ont.id });
  click(/rear U10/);
  expect(button('Add to position 1')).toBeEnabled();
  click(/LTE backup/);
  expect(screen.getByRole('dialog')).toHaveTextContent('Position 2');
});

it('retains inspection and fit search for read-only staff without edit actions', () => {
  show(rack, undefined, false);
  expect(screen.queryByText('Add 0U item')).toBeNull();
  expect(screen.queryByRole('button', { name: /Add at/ })).toBeNull();
  click('Find space');
  change('Height (U)', '2');
  expect(screen.getByRole('status')).toHaveTextContent('1 valid start');
  click('List');
  click(/ONT-01/);
  expect(screen.getByRole('dialog')).toHaveTextContent('Position 1');
  expect(screen.queryByText('Edit / Move')).toBeNull();
  expect(screen.queryByText('Remove')).toBeNull();
});

it('links assets to the portal when shown read-only in the portal', () => {
  const linked = {
    ...rack,
    placements: rows.map((p) => (p.id === ont.id ? { ...ont, assetId: asset.id, asset } : p)),
  };
  render(
    <ToastProvider>
      <RackWorkspace rack={linked} racks={[]} canWrite={false} baseHref="/portal/riverside" />
    </ToastProvider>,
  );
  click('List');
  click(/ONT-01/);
  expect(screen.getByRole('link', { name: 'Open asset' })).toHaveAttribute(
    'href',
    `/portal/riverside/assets/${id(3)}`,
  );
  expect(screen.queryByText('Edit / Move')).toBeNull();
});
