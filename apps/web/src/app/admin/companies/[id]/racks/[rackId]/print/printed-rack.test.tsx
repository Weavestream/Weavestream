import { renderToStaticMarkup } from 'react-dom/server';
import type { RackDetail, RackPlacement } from '@weavestream/shared';
import { draftFor } from '../placement';
import { PrintedRack } from './printed-rack';
import PrintRackPage from './page';

jest.mock('./print.module.css', () => ({}));
const getRack = jest.fn();
const unavailable = new Error('Rack unavailable');
jest.mock('@/lib/server-api/auth', () => ({ requireMe: async () => ({ timezone: 'UTC' }) }));
jest.mock('@/lib/server-api/companies', () => ({
  getCompanyDetail: async () => ({ ok: true, data: { id: 'company', name: 'Demo' } }),
}));
jest.mock('@/lib/server-api/racks', () => ({ getRack: (...args: unknown[]) => getRack(...args) }));
jest.mock('@/lib/server-api/core', () => ({
  throwUnlessFound: (res: { ok: boolean; data?: unknown }) => {
    if (!res.ok) throw unavailable;
    return res.data;
  },
}));

function placement(id: string, overrides: Partial<RackPlacement>): RackPlacement {
  return {
    ...draftFor({ label: id }),
    id,
    companyId: 'company',
    rackId: 'rack',
    needsReview: false,
    archivedAt: null,
    asset: null,
    conflict: false,
    notes: 'Staff notes',
    ...overrides,
  };
}
const rack: RackDetail = {
  id: 'rack',
  name: 'Comms cabinet',
  companyId: 'company',
  site: 'Riverside',
  room: 'Office',
  height: 48,
  u1AtTop: true,
  revision: 2,
  createdAt: '',
  updatedAt: '',
  archivedAt: null,
  description: 'Private description',
  largestOpening: 20,
  placements: [
    placement('Shelf', { kind: 'shelf', face: 'rear', bottom: 38, height: 1, positions: 3 }),
    placement('ONT-01', { parentId: 'Shelf', position: 1 }),
    placement('LTE backup', { parentId: 'Shelf', position: 3, kind: 'reservation' }),
    placement('PDU', { rail: 'left', railOrder: 1 }),
    placement('HV-01', { face: 'front', fullDepth: true, bottom: 5, height: 2 }),
  ],
};

it('repeats the heading, keeps the physical order, spans page breaks and lists shelf gaps and rails', () => {
  const html = renderToStaticMarkup(<PrintedRack rack={rack} company="Demo" date="Dec 20" />);
  expect(html.match(/>Demo \/ Riverside \/ Office</g)).toHaveLength(3);
  expect(html.match(/Dec 20/g)).toHaveLength(3);
  expect(html.match(/HV-01</g)).toHaveLength(4);
  expect(html).toContain('U42–43');
  expect(html).toMatch(
    /U10 · Rear · Position 1.*ONT-01.*Position 2.*Free.*Position 3.*Reserved · LTE backup/,
  );
  expect(html).toContain('0U · Left rail · 1');
  expect(html).not.toMatch(/Staff notes|Private description/);
});

it('keeps long device labels in the key and paginates dense keys', () => {
  const items = Array.from({ length: 20 }, (_, n) =>
    placement('PDU' + n, { rail: 'left', railOrder: n + 1, label: 'X'.repeat(500) + n }),
  );
  const html = renderToStaticMarkup(
    <PrintedRack rack={{ ...rack, placements: items }} company="Demo" date="Dec 20" />,
  );
  expect(html.match(/Equipment and shelf key/g)!.length).toBeGreaterThan(1);
  expect(html).toContain('X'.repeat(500) + '19');
});

it.each([403, 404, 500])(
  'refuses a direct print URL when the rack lookup returns %i',
  async (status) => {
    getRack.mockResolvedValueOnce({ ok: false, status });
    await expect(
      PrintRackPage({ params: Promise.resolve({ id: 'company', rackId: 'rack' }) }),
    ).rejects.toBe(unavailable);
    expect(getRack).toHaveBeenCalledWith('company', 'rack');
  },
);
