import type { RackLocation } from '@weavestream/shared';
import { Icon, Panel, PanelItemLink } from '@/components/ui';

export function PhysicalLocationPanel({
  baseHref,
  location,
}: {
  /** Company base path, admin or portal. */
  baseHref: string;
  location: RackLocation | null | undefined;
}) {
  if (location === null) return null;

  return (
    <Panel
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Icon.server size={12} style={{ color: 'var(--accent)' }} />
          Physical location
        </span>
      }
    >
      {location ? (
        <PanelItemLink
          href={`${baseHref}/racks/${location.rackId}?placement=${location.placementId}`}
          title={[location.site, location.room, location.rackName].filter(Boolean).join(' → ')}
          icon={Icon.server}
          className="ws-card-clickable"
          style={{ padding: '6px 4px', borderRadius: 4 }}
        >
          {[
            location.unit,
            location.rail
              ? `${location.rail === 'left' ? 'Left' : 'Right'} rail · ${location.railOrder}`
              : location.face === 'front' ? 'Front' : 'Rear',
            location.fullDepth && 'Full depth',
            location.position && `Position ${location.position}`,
          ].filter(Boolean).join(' · ')}
        </PanelItemLink>
      ) : (
        <div style={{ padding: '18px 4px', fontSize: 12, color: 'var(--danger)', textAlign: 'center' }}>
          Rack location unavailable.
        </div>
      )}
    </Panel>
  );
}
