'use client';

import type { PlatformCapability } from '@weavestream/shared';
import { MANAGER_PRESET, PlatformCapabilityValues } from '@weavestream/shared';
import { Checkbox, CheckboxOption, Field, Tag } from '../../../../components/ui';
import { capabilityLabel } from '../../../../lib/roles';

/**
 * The "Platform capabilities" picker for an OPERATOR, shared by the
 * create-user and edit-user dialogs. The Manager preset is a
 * `CheckboxOption` card (checked when the selection equals the preset
 * exactly); each capability is a bare `Checkbox`.
 */
export function PlatformCapabilitiesField({
  value,
  onChange,
  help,
}: {
  value: PlatformCapability[];
  onChange: (next: PlatformCapability[]) => void;
  help: string;
}) {
  const presetSelected =
    value.length === MANAGER_PRESET.length &&
    MANAGER_PRESET.every((c) => value.includes(c));

  function toggle(c: PlatformCapability, on: boolean) {
    onChange(on ? [...value.filter((x) => x !== c), c] : value.filter((x) => x !== c));
  }

  return (
    <Field label="Platform capabilities" help={help}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <CheckboxOption
          dense
          checked={presetSelected}
          onChange={(on) => onChange(on ? [...MANAGER_PRESET] : [])}
          label={
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              Manager preset
              <Tag tone="outline">{MANAGER_PRESET.length} capabilities</Tag>
            </span>
          }
        />
        {PlatformCapabilityValues.map((c) => (
          <Checkbox
            key={c}
            label={capabilityLabel(c)}
            checked={value.includes(c)}
            onChange={(on) => toggle(c, on)}
          />
        ))}
      </div>
    </Field>
  );
}
