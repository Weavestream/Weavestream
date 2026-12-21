import type { RackDetail, RackLocation, RackSummary } from '@weavestream/shared';
import { serverApiFetch } from './core';

export function listRacks(companyId: string) {
  return serverApiFetch<RackSummary[]>(`/companies/${companyId}/racks`);
}

export function getRack(companyId: string, rackId: string) {
  return serverApiFetch<RackDetail>(`/companies/${companyId}/racks/${rackId}`);
}

export function getRackLocation(companyId: string, assetId: string) {
  return serverApiFetch<{ location: RackLocation | null }>(
    `/companies/${companyId}/assets/${assetId}/rack-location`,
  );
}
