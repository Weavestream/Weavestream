import { apiFetch } from '../../lib/api';
import type { MentionSearchItem } from '../relations/types';

export type MentionSuggestionItem = Pick<
  MentionSearchItem,
  'kind' | 'id' | 'title' | 'companyId' | 'companyName' | 'slug'
>;

export async function queryMentions(
  q: string,
  companyId: string,
  signal?: AbortSignal,
): Promise<MentionSuggestionItem[] | null> {
  if (!q.trim() || !companyId) return [];
  const params = new URLSearchParams({ q, companyId });
  try {
    const res = await apiFetch<{ items: MentionSuggestionItem[] }>(`/search/mentions?${params}`, {
      signal,
    });
    if (!res.ok || !Array.isArray(res.data?.items)) return null;
    return res.data.items.filter((item) => item.companyId === companyId);
  } catch {
    return null;
  }
}
