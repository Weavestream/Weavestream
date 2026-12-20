export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseDesktopRecordLink(href: string) {
  if (!href.startsWith('/admin/companies/')) return null;
  const path = href.split(/[?#]/, 1)[0]!;
  const segments = path.split('/').filter(Boolean);
  if (segments.length !== 5) return null;
  const [, , companyId, section, id] = segments;
  if (!companyId || !id || !UUID_RE.test(companyId) || !UUID_RE.test(id)) return null;
  if (section !== 'articles' && section !== 'assets' && section !== 'passwords') return null;
  const kind = section === 'articles' ? 'article' : section === 'assets' ? 'asset' : 'password';
  return { companyId, section, id, kind } as const;
}
