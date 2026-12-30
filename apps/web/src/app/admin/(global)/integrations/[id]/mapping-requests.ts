import { problemMessage, type BulkMappingResultDto } from '@weavestream/shared';
import { apiFetch } from '../../../../../lib/api';
import { UNREACHABLE, failureText } from './org-matching-model';

export type Batch = { orgIds: string[]; body: object };

export type BatchOutcome = {
  /** Organizations the API reports as mapped (or created and mapped). */
  saved: Set<string>;
  /** Every organization not saved, with its reason. */
  missed: BulkMappingResultDto['skipped'];
  /** The reason the run stopped early, when a batch failed. */
  failed: string | null;
  /** Step-up was cancelled: stop quietly, nothing to report. */
  cancelled: boolean;
};

/**
 * Sends the batches in order and stops at the first that fails. What was
 * not saved is listed with its reason; the caller keeps those selected.
 */
export async function sendBatches(integrationId: string, path: string, batches: Batch[]): Promise<BatchOutcome> {
  let failed: string | null = null;
  let cancelled = false;
  const saved = new Set<string>();
  const missed: BulkMappingResultDto['skipped'] = [];
  for (const { orgIds, body } of batches) {
    if (failed !== null || cancelled) {
      if (failed !== null) missed.push(...orgIds.map((externalOrgId) => ({ externalOrgId, reason: failed! })));
      continue;
    }
    // A network failure stops here like a refused batch: what the batches
    // before it saved is still reported.
    const res = await apiFetch<BulkMappingResultDto>(`/admin/integrations/${integrationId}/${path}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }).catch(() => null);
    if (!res) {
      failed = UNREACHABLE;
      missed.push(...orgIds.map((externalOrgId) => ({ externalOrgId, reason: UNREACHABLE })));
    } else if (res.ok && res.data) {
      for (const id of res.data.createdOrgIds) saved.add(id);
      missed.push(...res.data.skipped);
    } else if (res.stepUpCancelled) {
      cancelled = true;
    } else {
      failed = failureText(res, 'Could not save the matches.');
      missed.push(...orgIds.map((externalOrgId) => ({ externalOrgId, reason: failed! })));
    }
  }
  return { saved, missed, failed, cancelled };
}

export const DELETE_MAPPING_CONFIRM =
  'Delete this mapping?\n\nLinked assets will be released — they remain in Weavestream but lose their integration link, and future syncs into this company will skip until the mapping is recreated.';

export type RemoveOutcome = { status: 'deleted' } | { status: 'cancelled' } | { status: 'failed'; message: string };

/**
 * Deletes one mapping after the operator confirms. Linked assets are
 * released, never deleted. Shared by the detail dialog and the matching screen.
 */
export async function removeMapping(integrationId: string, mappingId: string): Promise<RemoveOutcome> {
  if (!window.confirm(DELETE_MAPPING_CONFIRM)) return { status: 'cancelled' };
  const res = await apiFetch(`/admin/integrations/${integrationId}/mappings/${mappingId}`, { method: 'DELETE' }).catch(() => null);
  if (!res) return { status: 'failed', message: UNREACHABLE };
  if (!res.ok && res.status !== 204) {
    return { status: 'failed', message: problemMessage(res.problem) ?? 'Could not delete mapping.' };
  }
  return { status: 'deleted' };
}
