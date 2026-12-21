import { renderToStaticMarkup } from 'react-dom/server';
import type { RackLocation } from '@weavestream/shared';
import { PhysicalLocationPanel } from './physical-location-panel';

const shelf: RackLocation = {
  rackId: 'cabinet',
  rackName: 'Comms',
  site: 'Riverside',
  room: null,
  revision: 3,
  placementId: 'second',
  face: 'rear',
  fullDepth: false,
  unit: 'U10',
  position: 2,
  rail: null,
  railOrder: null,
};

function render(location: RackLocation | null | undefined) {
  return renderToStaticMarkup(<PhysicalLocationPanel baseHref="/admin/companies/site" location={location} />);
}

it('links to the exact shelf position using the asset sidebar typography and icon', () => {
  const html = render(shelf);
  expect(html).toContain('Physical location');
  expect(html).toContain('<svg width="12" height="12"');
  expect(html).toMatch(/<a [^>]*><span aria-hidden="true"[^>]*><svg width="13" height="13"/);
  expect(html).toContain('font-size:12.5px');
  expect(html).toContain('font-size:10.5px');
  expect(html).toContain('Riverside → Comms');
  expect(html).toContain('U10 · Rear · Position 2');
  expect(html).toContain('href="/admin/companies/site/racks/cabinet?placement=second"');
});

it('distinguishes a rail from a mounted device', () => {
  const html = render({ ...shelf, rail: 'left', railOrder: 3, unit: '0U', face: null, position: null });
  expect(html).toContain('0U · Left rail · 3');
  expect(html).not.toMatch(/Front|Rear|Position/);
});

it('omits the card for unplaced assets and surfaces lookup failures', () => {
  expect(render(null)).toBe('');
  expect(render(undefined)).toContain('Rack location unavailable.');
  expect(render(undefined)).not.toContain('href=');
});

it('links to the portal rack view when given a portal base path', () => {
  const html = renderToStaticMarkup(
    <PhysicalLocationPanel baseHref="/portal/riverside" location={shelf} />,
  );
  expect(html).toContain('href="/portal/riverside/racks/cabinet?placement=second"');
});
