import { rackPlacementSchema } from '@weavestream/shared';
import { redactSensitiveText } from '../integrations/sensitive-material.js';

export function detachedLabel(label: string | null, assetName: string, notes?: string | null): string {
  const parsed = rackPlacementSchema.shape.label.safeParse(label ?? assetName);
  const candidate = parsed.data;
  if (
    !candidate ||
    /\[(?:redacted|withheld)\]/i.test(candidate) ||
    redactSensitiveText(candidate).redacted ||
    (notes && (redactSensitiveText(candidate + notes).redacted ||
      redactSensitiveText(candidate + ' ' + notes).redacted))
  ) {
    return 'Unlinked equipment';
  }
  return candidate;
}
