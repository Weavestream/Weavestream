/**
 * Settings tab ids, kept out of the client component so the server page can
 * resolve `?tab=` too.
 */
export const SETTINGS_TAB_IDS = [
  'general',
  'passwords',
  'articles',
  'email',
  'ai',
  'sso',
  'integrations',
  'api',
] as const;

export type TabId = (typeof SETTINGS_TAB_IDS)[number];

/**
 * Resolve a `?tab=` value. `security` is the old name of the API & MCP tab;
 * links and docs that still say "Settings → Security" keep working. A tab the
 * viewer cannot see (single sign-on, SUPER_ADMIN only) falls back to General.
 */
export function resolveSettingsTab(
  raw: string | undefined,
  visible: { sso: boolean },
): TabId {
  if (raw === 'security') return 'api';
  if (raw === 'sso' && !visible.sso) return 'general';
  return (SETTINGS_TAB_IDS as readonly string[]).includes(raw ?? '') ? (raw as TabId) : 'general';
}
