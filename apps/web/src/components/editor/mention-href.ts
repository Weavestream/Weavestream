export type MentionLinkOpts = {
  isAdmin: boolean;
  portalSlugForCompany?: (companyId: string) => string | null;
};

export function mentionHref(
  attrs: {
    id: string;
    kind: 'asset' | 'article' | 'password';
    companyId: string;
    slug?: string | null;
  },
  opts: MentionLinkOpts,
): string {
  if (opts.isAdmin) {
    if (attrs.kind === 'asset') {
      return `/admin/companies/${attrs.companyId}/assets/${attrs.id}`;
    }
    if (attrs.kind === 'password') {
      return `/admin/companies/${attrs.companyId}/passwords/${attrs.id}`;
    }
    return `/admin/companies/${attrs.companyId}/articles/${attrs.id}`;
  }
  const companySlug = opts.portalSlugForCompany?.(attrs.companyId) ?? null;
  if (!companySlug) return '#';
  if (attrs.kind === 'asset') return `/portal/${companySlug}/assets/${attrs.id}`;
  if (attrs.kind === 'password') return `/portal/${companySlug}/passwords/${attrs.id}`;
  if (attrs.slug) return `/portal/${companySlug}/articles/${encodeURIComponent(attrs.slug)}`;
  return `/portal/${companySlug}/articles/by-id/${attrs.id}`;
}
