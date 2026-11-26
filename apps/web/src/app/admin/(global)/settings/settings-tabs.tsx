'use client';

import { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import type {
  AiSettings,
  EmailSettings,
  IntegrationPriorityDto,
  PasswordAccessPolicy,
  SsoSettings,
} from '@weavestream/shared';
import type { Settings } from '../../../../lib/server-api/settings';
import {
  ArticleSettingsForm,
  GeneralSettingsForm,
  PasswordSettingsForm,
} from './settings-form';
import { EmailSettingsForm } from './email-settings-form';
import { AiSettingsForm } from './ai-settings-form';
import { SsoSettingsForm } from './sso-settings-form';
import { ApiKeysSwitch, McpClientPolicyChoice, McpRemoteSwitch } from './api-keys-switch';
import { IntegrationPriorityList } from './integration-priority-list';
import { PasswordAccessPolicySection } from './password-access-policy-section';
import type { TabId } from './tab-ids';

const TABS: Array<{ id: TabId; label: string; help: string }> = [
  {
    id: 'general',
    label: 'General',
    help: 'Workspace branding and tenant terminology.',
  },
  {
    id: 'passwords',
    label: 'Passwords',
    help: 'Password access policy and password generator defaults.',
  },
  {
    id: 'articles',
    label: 'Articles',
    help: 'Article editor behaviour, including autosave.',
  },
  {
    id: 'email',
    label: 'Email',
    help: 'SMTP configuration and test emails.',
  },
  {
    id: 'ai',
    label: 'AI',
    help: 'LLM provider for Ask anything: OpenAI, Anthropic, or an OpenAI-compatible server (Ollama, LMStudio, …).',
  },
  {
    id: 'sso',
    label: 'Single sign-on',
    help: 'Let people sign in with Microsoft Entra ID or another OpenID Connect provider.',
  },
  {
    id: 'integrations',
    label: 'Integrations',
    help: 'Which integration wins when several fill one asset. Google and Microsoft apps are set up on their integration.',
  },
  {
    id: 'api',
    label: 'API & MCP',
    help: 'Programmatic access: API keys, and remote AI connections from AI apps.',
  },
];

export function SettingsTabs({
  initialTab,
  settings,
  emailSettings,
  aiSettings,
  ssoSettings,
  integrationPriority = null,
  passwordAccessPolicy = null,
  currentUserEmail,
}: {
  initialTab: TabId;
  settings: Settings;
  emailSettings: EmailSettings;
  aiSettings: AiSettings;
  /** Null when the viewer is not a SUPER_ADMIN: the tab is hidden. */
  ssoSettings: SsoSettings | null;
  integrationPriority?: IntegrationPriorityDto | null;
  passwordAccessPolicy?: PasswordAccessPolicy | null;
  currentUserEmail: string;
}) {
  const router = useRouter();
  const sp = useSearchParams();
  const [tab, setTab] = useState<TabId>(initialTab);

  function navigate(next: TabId) {
    setTab(next);
    const params = new URLSearchParams(sp.toString());
    params.set('tab', next);
    router.replace(`/admin/settings?${params.toString()}`);
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
        overflow: 'hidden',
      }}
    >
      <div
        role="tablist"
        aria-label="Settings sections"
        style={{
          display: 'flex',
          flexShrink: 0,
          gap: 2,
          padding: '6px 6px 0',
          // Draw the baseline inside the strip and keep tabs in it. A border plus
          // `top: 1` on the tabs overflowed the overflow-x scroll box by 1px,
          // which forced a permanent vertical scrollbar.
          boxShadow: 'inset 0 -1px 0 var(--line)',
          background: 'var(--panel-2)',
          overflowX: 'auto',
        }}
      >
        {TABS.filter((t) => t.id !== 'sso' || ssoSettings).map((t) => {
          const active = t.id === tab;
          return (
            <button
              key={t.id}
              role="tab"
              aria-selected={active}
              onClick={() => navigate(t.id)}
              style={{
                padding: '10px 14px',
                fontSize: 13,
                fontWeight: 500,
                color: active ? 'var(--text)' : 'var(--muted)',
                background: active ? 'var(--panel)' : 'transparent',
                border: '1px solid',
                borderColor: active ? 'var(--line)' : 'transparent',
                borderBottom: active ? '1px solid var(--panel)' : 'none',
                borderRadius: '6px 6px 0 0',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
              title={t.help}
            >
              {t.label}
            </button>
          );
        })}
      </div>
      <div
        key={tab}
        role="tabpanel"
        aria-label={TABS.find((t) => t.id === tab)?.label}
        tabIndex={0}
        style={{
          padding: tab === 'ai' ? 0 : 18,
          display: tab === 'ai' ? 'flex' : undefined,
          flexDirection: 'column',
          flex: 1,
          minHeight: 0,
          overflowY: tab === 'ai' ? 'hidden' : 'auto',
        }}
      >
        {tab === 'general' && <GeneralSettingsForm initial={settings} />}
        {tab === 'passwords' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 32 }}>
            <PasswordAccessPolicySection initial={passwordAccessPolicy} />
            <PasswordSettingsForm initial={settings} />
          </div>
        )}
        {tab === 'articles' && <ArticleSettingsForm initial={settings} />}
        {tab === 'email' && (
          <EmailSettingsForm
            initial={emailSettings}
            defaultRecipient={currentUserEmail}
          />
        )}
        {tab === 'ai' && <AiSettingsForm initial={aiSettings} />}
        {tab === 'sso' && ssoSettings && <SsoSettingsForm initial={ssoSettings} />}
        {tab === 'integrations' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 32 }}>
            {integrationPriority && <IntegrationPriorityList initial={integrationPriority.order} />}
          </div>
        )}
        {tab === 'api' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 32 }}>
            <ApiKeysSwitch enabled={settings.apiKeysEnabled} />
            <McpRemoteSwitch enabled={settings.mcpRemoteEnabled} />
            <McpClientPolicyChoice policy={settings.mcpClientPolicy} />
          </div>
        )}
      </div>
    </div>
  );
}
