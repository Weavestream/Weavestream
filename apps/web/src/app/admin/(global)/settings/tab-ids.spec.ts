import { resolveSettingsTab } from './tab-ids';

const ALL = { sso: true };

describe('resolveSettingsTab', () => {
  it('opens the API & MCP tab for the old "security" link', () => {
    expect(resolveSettingsTab('security', ALL)).toBe('api');
  });

  it('keeps every known tab', () => {
    for (const id of ['general', 'passwords', 'articles', 'email', 'ai', 'sso', 'integrations', 'api']) {
      expect(resolveSettingsTab(id, ALL)).toBe(id);
    }
  });

  it('falls back to General for a missing or unknown tab', () => {
    expect(resolveSettingsTab(undefined, ALL)).toBe('general');
    expect(resolveSettingsTab('nope', ALL)).toBe('general');
  });

  it('falls back to General for the single sign-on tab when the viewer cannot see it', () => {
    expect(resolveSettingsTab('sso', { sso: false })).toBe('general');
    expect(resolveSettingsTab('email', { sso: false })).toBe('email');
  });
});
