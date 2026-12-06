'use client';

import { useEffect, useRef, useState } from 'react';
import {
  entraIssuerForTenant,
  isEntraTenantId,
  isMultiTenantIssuer,
  problemMessage,
  validateSsoSettings,
  type SsoSettings,
  type SsoSettingsField,
  type SsoTestResult,
} from '@weavestream/shared';
import { copyToClipboard } from '@weavestream/shared/browser';
import { apiFetch } from '../../../../lib/api';
import {
  Btn,
  CheckboxOption,
  Field,
  Input,
  Panel,
  RadioOption,
  ShowMore,
  Tag,
  useToast,
} from '../../../../components/ui';

const FIELD_LABEL: Record<SsoSettingsField, string> = {
  issuer: 'Issuer URL',
  clientId: 'Client ID',
  clientSecret: 'Client secret',
  allowedTenantId: 'Allowed tenant ID',
  scopes: 'Scopes',
};

const TENANT_LABEL = 'Directory (tenant) ID';

/**
 * How the form asks for the provider. The API stores only an issuer URL, so
 * this is derived from it, never saved: `entra` asks for a tenant ID and
 * builds the issuer; `oidc` takes any issuer URL.
 */
type ProviderKind = 'entra' | 'oidc';

const PROVIDER_OPTIONS: { id: ProviderKind; label: string; hint: string }[] = [
  {
    id: 'entra',
    label: 'Microsoft Entra ID',
    hint: 'Work or school accounts in your Microsoft Entra tenant.',
  },
  {
    id: 'oidc',
    label: 'Other OpenID Connect provider',
    hint: 'Any provider with an OpenID Connect issuer URL, such as Okta, Google or Authentik.',
  },
];

/**
 * The tenant ID when `issuer` is exactly the issuer the Entra option builds
 * (`entraIssuerForTenant`), otherwise null. Government and China clouds
 * do not match, so they open as an OpenID Connect provider.
 */
function entraTenantOf(issuer: string | null): string | null {
  if (!issuer) return null;
  const segment = issuer.split('/')[3] ?? '';
  return isEntraTenantId(segment) && entraIssuerForTenant(segment) === issuer ? segment : null;
}

/** The issuer the Entra option builds from a tenant ID, or '' while the ID is not valid. */
function issuerForTenant(tenant: string): string {
  return isEntraTenantId(tenant.trim()) ? entraIssuerForTenant(tenant) : '';
}

/** The provider a client secret belongs to: its issuer and client ID. */
function providerKey(issuer: string, clientId: string): string {
  return `${clean(issuer) ?? ''}\n${clean(clientId) ?? ''}`;
}

/**
 * Which option a saved configuration opens with. Nothing saved yet: Entra.
 * An Entra issuer whose allowed tenant ID is a different tenant opens as
 * OpenID Connect, so that value stays visible.
 */
function providerKindOf(r: SsoSettings): ProviderKind {
  if (r.source === 'env') return 'oidc';
  if (!r.issuer) return 'entra';
  const tenant = entraTenantOf(r.issuer);
  if (!tenant) return 'oidc';
  return !r.allowedTenantId || r.allowedTenantId.toLowerCase() === tenant.toLowerCase()
    ? 'entra'
    : 'oidc';
}

/**
 * Admin > Settings > Single sign-on. The fields show only while "Enable
 * single sign-on" is ticked; unticking hides them but keeps their values.
 * The client secret is write-only: the API only says whether one is set, so
 * this form shows "Secret set" with Replace and never holds the stored
 * value (removing it is offered while SSO is off). When the environment configures SSO (`source: 'env'`)
 * everything is read-only. Saving goes through the shared `apiFetch`, which
 * raises the step-up prompt the API demands.
 */
export function SsoSettingsForm({ initial }: { initial: SsoSettings }) {
  const toast = useToast();
  const [baseline, setBaseline] = useState(initial);
  const readOnly = initial.source === 'env';

  const [enabled, setEnabled] = useState(initial.enabled);
  const [kind, setKind] = useState<ProviderKind>(() => providerKindOf(initial));
  const [tenant, setTenant] = useState(() => entraTenantOf(initial.issuer) ?? '');
  const [providerName, setProviderName] = useState(initial.providerName);
  const [issuer, setIssuer] = useState(initial.issuer ?? '');
  const [clientId, setClientId] = useState(initial.clientId ?? '');
  const [secretSet, setSecretSet] = useState(initial.clientSecretSet);
  const [replacing, setReplacing] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [secret, setSecret] = useState('');
  // A typed secret was dropped because the issuer or client ID changed.
  const [secretDropped, setSecretDropped] = useState(false);
  const [scopes, setScopes] = useState(initial.scopes);
  const [allowedTenantId, setAllowedTenantId] = useState(initial.allowedTenantId ?? '');
  const [linkByEmail, setLinkByEmail] = useState(initial.linkByEmail);
  const [autoProvision, setAutoProvision] = useState(initial.autoProvision);
  const [trustIdpMfa, setTrustIdpMfa] = useState(initial.trustIdpMfa);
  const [localLoginEnabled, setLocalLoginEnabled] = useState(initial.localLoginEnabled);
  const [problems, setProblems] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<SsoTestResult | null>(null);
  const testRun = useRef(0);

  const b = baseline;
  const entra = kind === 'entra';
  const tenantValid = isEntraTenantId(tenant.trim());
  // With Entra the issuer is built from the tenant ID; there is no issuer field.
  const effectiveIssuer = entra ? issuerForTenant(tenant) : issuer;
  // OpenID Connect only (Entra keeps it equal to the tenant ID). A saved
  // OpenID Connect pin is shown in the open; otherwise the optional field
  // sits behind "Advanced". Decided from the saved values only, so the
  // input does not move while someone types in it.
  const allowedTenantInOpen = providerKindOf(b) === 'oidc' && b.allowedTenantId !== null;
  // While SSO is off its fields are hidden and a save sends only the switch
  // (and a requested secret removal): hidden edits are never saved.
  const dirtyWhileOff = enabled !== b.enabled || clearing;
  const dirty = !enabled
    ? dirtyWhileOff
    : enabled !== b.enabled ||
    providerName.trim() !== b.providerName ||
    clean(effectiveIssuer) !== b.issuer ||
    clean(clientId) !== b.clientId ||
    scopes.trim() !== b.scopes ||
    clean(allowedTenantId) !== b.allowedTenantId ||
    linkByEmail !== b.linkByEmail ||
    autoProvision !== b.autoProvision ||
    trustIdpMfa !== b.trustIdpMfa ||
    localLoginEnabled !== b.localLoginEnabled ||
    secret.length > 0 ||
    clearing;

  // The saved secret belongs to the saved issuer and client id. The server
  // drops it when either changes, so a new one must be entered with them.
  const providerChanged = clean(effectiveIssuer) !== b.issuer || clean(clientId) !== b.clientId;
  const secretPresent = clearing
    ? false
    : secret.length > 0 || (secretSet && !providerChanged);

  // The issuer changed: a test result (or one still running) is about the
  // old issuer, so drop it.
  function dropTestResult() {
    testRun.current += 1;
    setTesting(false);
    setResult(null);
  }

  // A typed client secret belongs to the issuer and client ID on screen when
  // it was typed. An edit to either drops it, so it can never be saved
  // against another provider; the form says so and asks for it again.
  function bindSecret(nextIssuer: string, nextClientId: string) {
    if (secret && providerKey(nextIssuer, nextClientId) !== providerKey(effectiveIssuer, clientId)) {
      setSecret('');
      setSecretDropped(true);
    }
  }

  function changeIssuer(value: string) {
    bindSecret(value, clientId);
    setIssuer(value);
    dropTestResult();
  }

  function changeClientId(value: string) {
    bindSecret(effectiveIssuer, value);
    setClientId(value);
  }

  function changeTenant(value: string) {
    bindSecret(issuerForTenant(value), clientId);
    setTenant(value);
    // The tid pin follows the tenant, so the two can never disagree.
    setAllowedTenantId(value.trim());
    dropTestResult();
  }

  // Another provider type starts its provider fields empty, or with the
  // saved values when the saved setup is of that type. A client secret
  // typed for one provider is dropped, so it can never be saved against
  // another provider's issuer.
  function chooseKind(next: ProviderKind) {
    if (next === kind) return;
    const saved = providerKindOf(b) === next;
    setKind(next);
    setIssuer(saved ? (b.issuer ?? '') : '');
    setTenant(saved ? (entraTenantOf(b.issuer) ?? '') : '');
    setAllowedTenantId(saved ? (b.allowedTenantId ?? '') : '');
    setClientId(saved ? (b.clientId ?? '') : '');
    setSecret('');
    setSecretDropped(false);
    setReplacing(false);
    dropTestResult();
  }

  function fill(r: SsoSettings) {
    setEnabled(r.enabled);
    setKind(providerKindOf(r));
    setTenant(entraTenantOf(r.issuer) ?? '');
    setProviderName(r.providerName);
    setIssuer(r.issuer ?? '');
    setClientId(r.clientId ?? '');
    setSecretSet(r.clientSecretSet);
    setReplacing(false);
    setClearing(false);
    setSecret('');
    setSecretDropped(false);
    setScopes(r.scopes);
    setAllowedTenantId(r.allowedTenantId ?? '');
    setLinkByEmail(r.linkByEmail);
    setAutoProvision(r.autoProvision);
    setTrustIdpMfa(r.trustIdpMfa);
    setLocalLoginEnabled(r.localLoginEnabled);
    setProblems([]);
    setError(null);
    dropTestResult();
  }
  async function save() {
    setError(null);
    if (!enabled) {
      // Only what is on screen: the switch, and a secret removal the admin
      // asked for. Hidden provider edits stay unsaved, so turning SSO off
      // can never change or erase the saved provider (or its secret).
      setProblems([]);
      const payload: Record<string, unknown> = { enabled: false, expectedUpdatedAt: b.updatedAt };
      if (clearing) payload.clearClientSecret = true;
      await submit(payload, true);
      return;
    }
    const messages: string[] = [];
    const t = tenant.trim();
    if (entra) {
      if (!t) {
        messages.push(`${TENANT_LABEL} is required`);
      } else if (!isEntraTenantId(t)) {
        messages.push(`${TENANT_LABEL} must be in the form 00000000-0000-0000-0000-000000000000`);
      } else if (isMultiTenantIssuer(entraIssuerForTenant(t))) {
        messages.push(
          `${TENANT_LABEL} is the Microsoft personal-accounts tenant, which is refused. Use your organization's tenant ID`,
        );
      }
    }
    const found = validateSsoSettings({
      issuer: effectiveIssuer,
      clientId,
      clientSecretPresent: secretPresent,
      allowedTenantId,
      scopes,
    })
      // With Entra both come from the tenant ID, which is checked above.
      .filter((p) => !entra || (p.field !== 'issuer' && p.field !== 'allowedTenantId'));
    messages.push(...found.map((p) => `${FIELD_LABEL[p.field]} ${p.message}`));
    if (!providerName.trim()) messages.push('Provider name is required');
    if (!scopes.trim()) messages.push('Scopes are required');
    setProblems(messages);
    if (messages.length > 0) return;

    const payload: Record<string, unknown> = {
      enabled,
      providerName: providerName.trim(),
      issuer: clean(effectiveIssuer),
      clientId: clean(clientId),
      scopes: scopes.trim(),
      allowedTenantId: clean(allowedTenantId),
      linkByEmail,
      autoProvision,
      trustIdpMfa,
      localLoginEnabled,
      // The revision this form loaded: a save over another admin's change is refused.
      expectedUpdatedAt: b.updatedAt,
    };
    if (secret) payload.clientSecret = secret;
    if (clearing) payload.clearClientSecret = true;
    await submit(payload, false);
  }

  /** `reload`: load every field from the answer, dropping hidden drafts. */
  async function submit(payload: Record<string, unknown>, reload: boolean) {
    setPending(true);
    let res: Awaited<ReturnType<typeof apiFetch<SsoSettings>>>;
    try {
      res = await apiFetch<SsoSettings>('/settings/sso', {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
    } catch {
      // apiFetch re-throws network failures; report them and re-enable Save.
      setError('Could not save single sign-on settings.');
      return;
    } finally {
      setPending(false);
    }
    if (!res.ok || !res.data) {
      setError(problemMessage(res.problem) ?? 'Could not save single sign-on settings.');
      return;
    }
    setBaseline(res.data);
    if (reload) {
      fill(res.data);
    } else {
      setSecretSet(res.data.clientSecretSet);
      setSecret('');
      setReplacing(false);
      setClearing(false);
    }
    toast.push('Single sign-on settings saved.', 'ok');
  }

  async function testConnection() {
    setError(null);
    setTesting(true);
    setResult(null);
    const typed = clean(effectiveIssuer);
    // Test exactly the issuer on screen (another admin may have saved a
    // different one meanwhile). In environment mode the server tests its own.
    const body = !readOnly && typed ? { issuer: typed } : {};
    const run = ++testRun.current;
    let res: Awaited<ReturnType<typeof apiFetch<SsoTestResult>>> | null = null;
    try {
      res = await apiFetch<SsoTestResult>('/settings/sso/test', {
        method: 'POST',
        body: JSON.stringify(body),
      });
    } catch {
      // apiFetch re-throws network failures: reported below as a failed test.
      res = null;
    }
    // The issuer was edited (or another test started) while this one ran:
    // its answer is about something no longer on screen.
    if (run !== testRun.current) return;
    setTesting(false);
    if (!res || !res.ok || !res.data) {
      setError((res && problemMessage(res.problem)) ?? 'Could not run the connection test.');
      return;
    }
    setResult(res.data);
  }

  async function copyCallback() {
    const ok = await copyToClipboard(initial.callbackUrl);
    toast.push(
      ok ? 'Callback URL copied.' : 'Could not copy. Select the URL and copy it manually.',
      ok ? 'ok' : 'danger',
    );
  }

  // The tab can mount from the page's earlier snapshot while navigation
  // loads a fresh one. Take a newer saved revision while nothing is edited,
  // so the first save does not run against an old one and get a conflict.
  useEffect(() => {
    if (dirty || pending || !isNewer(initial.updatedAt, baseline.updatedAt)) return;
    setBaseline(initial);
    fill(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `fill` only calls state setters
  }, [initial, baseline.updatedAt, dirty, pending]);

  function reset() {
    fill(baseline);
  }


  const allowedTenantField = (
    <Field
      label="Allowed tenant ID"
      htmlFor="sso-tenant"
      help="Optional, Microsoft Entra only (for example a government or China cloud tenant): accept sign-ins from this tenant only. Leave it empty for other providers."
    >
      <Input
        id="sso-tenant"
        value={allowedTenantId}
        onChange={(e) => setAllowedTenantId(e.target.value)}
        placeholder="00000000-0000-0000-0000-000000000000"
        maxLength={64}
        disabled={readOnly}
      />
    </Field>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 22, maxWidth: 820 }}>
      {readOnly && (
        <div
          role="status"
          style={{
            padding: 14,
            background: 'var(--panel-2)',
            border: '1px solid var(--line-2)',
            borderRadius: 6,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <strong>Managed by environment variables</strong>
          <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
            Single sign-on is configured in this deployment&apos;s environment, which takes
            priority over this page. To manage it here instead, remove{' '}
            <code>SSO_OIDC_ISSUER</code> and the other <code>SSO_*</code> variables and restart.
            Values are not shown here; these variables are set:
          </span>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5 }}>
            {initial.envKeysSet.map((k) => (
              <li key={k}>
                <code>{k}</code>
              </li>
            ))}
          </ul>
        </div>
      )}

      <CheckboxOption
        label="Enable single sign-on"
        hint="Shows a sign-in button on the login page. Password sign-in keeps working unless you turn it off below."
        checked={enabled}
        onChange={setEnabled}
        // Locked while a save runs: a save made while SSO is off reloads
        // every field from its answer, which would undo a change made meanwhile.
        disabled={readOnly || pending}
      />

      {/* Single sign-on needs a secret while it is on, so removing the saved
          one is offered only while it is off. */}
      {!enabled && !readOnly && secretSet && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          {clearing ? (
            <>
              <Tag tone="danger">The saved client secret will be removed when you save</Tag>
              <Btn kind="ghost" onClick={() => setClearing(false)} disabled={pending}>
                Undo
              </Btn>
            </>
          ) : (
            <>
              <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                A client secret is still saved for this setup.
              </span>
              <Btn kind="ghost" onClick={() => setClearing(true)} disabled={pending}>
                Remove saved secret
              </Btn>
            </>
          )}
        </div>
      )}

      {enabled && (
        <>
          {!readOnly && (
            <fieldset
              aria-label="Identity provider"
              style={{
                margin: 0,
                padding: 0,
                border: 0,
                minWidth: 0,
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
                gap: 10,
              }}
            >
              {PROVIDER_OPTIONS.map((opt) => (
                <RadioOption
                  key={opt.id}
                  name="sso-provider-kind"
                  checked={kind === opt.id}
                  onChange={() => chooseKind(opt.id)}
                  label={opt.label}
                  hint={opt.hint}
                  disabled={pending}
                />
              ))}
            </fieldset>
          )}

          <Field label="Provider name" htmlFor="sso-provider-name" help='Shown on the button: "Sign in with …".'>
            <Input
              id="sso-provider-name"
              value={providerName}
              onChange={(e) => setProviderName(e.target.value)}
              maxLength={60}
              disabled={readOnly}
            />
          </Field>

          {entra ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <Field
                label={TENANT_LABEL}
                htmlFor="sso-entra-tenant"
                help="From the Overview page of your app registration in the Microsoft Entra admin center."
              >
                <Input
                  id="sso-entra-tenant"
                  value={tenant}
                  onChange={(e) => changeTenant(e.target.value)}
                  placeholder="00000000-0000-0000-0000-000000000000"
                  autoComplete="off"
                  maxLength={64}
                  disabled={readOnly}
                />
              </Field>
              {tenantValid && (
                <span style={{ fontSize: 11.5, color: 'var(--muted)', overflowWrap: 'anywhere' }}>
                  Issuer URL: <code>{effectiveIssuer}</code>
                </span>
              )}
            </div>
          ) : (
            <Field
              label="Issuer URL"
              htmlFor="sso-issuer"
              help="Your provider's issuer, exactly as its discovery document states it (the address before /.well-known/openid-configuration). Must use https."
            >
              <Input
                id="sso-issuer"
                value={issuer}
                onChange={(e) => changeIssuer(e.target.value)}
                placeholder="https://idp.example.com"
                maxLength={2048}
                disabled={readOnly}
              />
            </Field>
          )}

          <Field
            label="Client ID"
            htmlFor="sso-client-id"
            help={
              entra
                ? 'Application (client) ID from the same Overview page.'
                : 'The client ID your provider gave this application.'
            }
          >
            <Input
              id="sso-client-id"
              value={clientId}
              onChange={(e) => changeClientId(e.target.value)}
              autoComplete="off"
              maxLength={255}
              disabled={readOnly}
            />
          </Field>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <span style={{ fontSize: 12.5, fontWeight: 600 }}>Client secret</span>
            {/* The saved secret belongs to the saved issuer and client ID; with
                either changed, a new one is needed, so the input shows. */}
            {secretSet && !providerChanged && !replacing && !clearing ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <Tag tone="ok">Secret set</Tag>
                {!readOnly && (
                  <>
                    {/* Locked while a save runs: its answer resets these controls. */}
                    <Btn kind="outline" onClick={() => setReplacing(true)} disabled={pending}>
                      Replace
                    </Btn>
                  </>
                )}
              </div>
            ) : clearing ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <Tag tone="danger">Secret will be removed when you save</Tag>
                <Btn kind="ghost" onClick={() => setClearing(false)} disabled={pending}>
                  Undo
                </Btn>
              </div>
            ) : (
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                <Input
                  id="sso-client-secret"
                  aria-label="Client secret value"
                  type="password"
                  value={secret}
                  onChange={(e) => {
                    setSecret(e.target.value);
                    setSecretDropped(false);
                  }}
                  autoComplete="new-password"
                  maxLength={1024}
                  disabled={readOnly || pending}
                  style={{ flex: '1 1 260px' }}
                />
                {replacing && (
                  <Btn
                    kind="ghost"
                    onClick={() => {
                      setReplacing(false);
                      setSecret('');
                    }}
                  >
                    Cancel
                  </Btn>
                )}
              </div>
            )}
            {!secret && (secretDropped || (secretSet && providerChanged && !clearing)) && (
              <Tag tone="warn" style={{ alignSelf: 'flex-start' }}>
                {entra ? 'The directory (tenant) ID' : 'The issuer URL'} or client ID changed. Enter the
                client secret for this setup.
              </Tag>
            )}
            <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
              Write-only: the saved secret is encrypted and is never shown again.{' '}
              {entra
                ? 'Create it under Certificates & secrets in the app registration and note its expiry date.'
                : 'Create it at your provider and note its expiry date, if it has one.'}
            </span>
          </div>

          <Field label="Scopes" htmlFor="sso-scopes" help="Space separated. The default is right for almost every setup.">
            <Input
              id="sso-scopes"
              value={scopes}
              onChange={(e) => setScopes(e.target.value)}
              maxLength={500}
              disabled={readOnly}
            />
          </Field>

          {!entra &&
            (allowedTenantInOpen ? (
              allowedTenantField
            ) : (
              !readOnly && (
                <ShowMore moreLabel="Advanced settings" lessLabel="Hide advanced settings">
                  {allowedTenantField}
                </ShowMore>
              )
            ))}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <CheckboxOption
              label="Link accounts by email"
              hint={
                'The first time someone signs in with SSO, connect them to the existing active user with the same email. ' +
                (entra
                  ? 'Needs the optional xms_edov claim, which tells Weavestream that the email domain is verified.'
                  : 'Only turn this on if your provider verifies email addresses and sends email_verified.')
              }
              checked={linkByEmail}
              onChange={setLinkByEmail}
              disabled={readOnly}
            />
            <CheckboxOption
              label="Create accounts automatically"
              hint="Someone with no matching user gets a new account with no access until an admin grants it. Off: they see 'no account'."
              checked={autoProvision}
              onChange={setAutoProvision}
              disabled={readOnly}
            />
            <CheckboxOption
              label="Trust the provider's multi-factor sign-in"
              hint="If the provider reports that the person used MFA, skip Weavestream's own two-factor code for that session. Needs the provider to send the amr claim; otherwise Weavestream still asks for its own code."
              checked={trustIdpMfa}
              onChange={setTrustIdpMfa}
              disabled={readOnly}
            />
            <CheckboxOption
              label="Allow password sign-in"
              hint="Turn this off to require SSO for everyone except super admins, who keep password sign-in as a break-glass way in. You can only turn it off after a super admin has signed in with SSO and linked their account."
              checked={localLoginEnabled}
              onChange={setLocalLoginEnabled}
              disabled={readOnly}
            />
            {!localLoginEnabled && !readOnly && (
              <Tag tone="warn" style={{ alignSelf: 'flex-start' }}>
                Everyone except super admins will have to use single sign-on. Keep a super admin&apos;s
                password and two-factor code safe in case the provider is unavailable.
              </Tag>
            )}
          </div>

          <Panel>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <Field
                label="Callback URL"
                htmlFor="sso-callback"
                help="Register this exactly as a Web redirect URI at your provider. Weavestream cannot check that it is registered."
              >
                <div style={{ display: 'flex', gap: 10 }}>
                  <Input
                    id="sso-callback"
                    value={initial.callbackUrl}
                    readOnly
                    onFocus={(e) => e.currentTarget.select()}
                    style={{ flex: 1 }}
                  />
                  <Btn kind="outline" onClick={copyCallback}>
                    Copy
                  </Btn>
                </div>
              </Field>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <Btn kind="outline" onClick={testConnection} loading={testing} disabled={!effectiveIssuer.trim()}>
                  Test connection
                </Btn>
                <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                  Checks the issuer&apos;s discovery document and signing keys. It does not sign anyone in.
                </span>
              </div>
              {result && (
                <div role="status" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <Tag tone={result.ok ? 'ok' : 'danger'} style={{ alignSelf: 'flex-start' }}>
                    {result.ok ? 'Connection OK' : 'Connection failed'}
                  </Tag>
                  <span style={{ fontSize: 12.5 }}>{result.message}</span>
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5 }}>
                    <li>Discovery document: {result.discoveryReachable ? 'reachable' : 'not reachable'}</li>
                    {result.issuerMatches !== null && (
                      <li>Issuer matches: {result.issuerMatches ? 'yes' : 'no'}</li>
                    )}
                    {result.authorizationEndpoint && <li>Authorization endpoint: {result.authorizationEndpoint}</li>}
                    {result.tokenEndpoint && <li>Token endpoint: {result.tokenEndpoint}</li>}
                    {result.jwksUri && <li>Signing keys: {result.jwksReachable ? 'reachable' : 'not reachable'}</li>}
                  </ul>
                </div>
              )}
            </div>
          </Panel>

          <details>
            <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 13 }}>Setup checklist</summary>
            {entra ? (
              <ol style={{ fontSize: 12.5, lineHeight: 1.6, paddingLeft: 20 }}>
                <li>
                  In the Microsoft Entra admin center, register a new application with{' '}
                  <strong>Accounts in this organizational directory only (Single tenant)</strong>.
                </li>
                <li>Add the Callback URL above as a Web redirect URI.</li>
                <li>Create a client secret under Certificates &amp; secrets.</li>
                <li>
                  Under Token configuration, add the optional ID-token claims <code>auth_time</code>,{' '}
                  <code>email</code> and <code>xms_edov</code> (and <code>amr</code> to trust the
                  provider&apos;s MFA).
                </li>
                <li>Paste the tenant ID, client ID and secret here, save, then use Test connection.</li>
                <li>Sign in with SSO, then link your own account from your Profile (Security tab).</li>
              </ol>
            ) : (
              <ol style={{ fontSize: 12.5, lineHeight: 1.6, paddingLeft: 20 }}>
                <li>At your provider, create a web application (confidential client) that uses the authorization code flow.</li>
                <li>
                  Limit the application to your own organization. For Google Workspace, set the
                  audience to <strong>Internal</strong>.
                </li>
                <li>Add the Callback URL above as a redirect URI.</li>
                <li>
                  Make sure its ID tokens include <code>email</code> and <code>email_verified</code>{' '}
                  (Google sends both).
                </li>
                <li>
                  Only if you trust the provider&apos;s MFA: its ID tokens must also include{' '}
                  <code>amr</code> and <code>auth_time</code> (needed for step-up). Google does not
                  send them to Weavestream, so leave that option off.
                </li>
                <li>Paste the issuer URL, client ID and client secret here, save, then use Test connection.</li>
                <li>Sign in with SSO, then link your own account from your Profile (Security tab).</li>
              </ol>
            )}
          </details>
        </>
      )}

      {problems.length > 0 && (
        <ul role="alert" style={{ margin: 0, paddingLeft: 18, color: 'var(--danger)', fontSize: 12.5 }}>
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {error && (
        <Tag tone="danger" style={{ alignSelf: 'flex-start' }}>
          {error}
        </Tag>
      )}

      {/* Hidden with the fields while SSO is off, but kept while there is a
          change to save: unticking a saved setup must still be savable. */}
      {!readOnly && (enabled || dirty) && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 10,
            borderTop: '1px solid var(--line)',
            paddingTop: 16,
            flexWrap: 'wrap',
          }}
        >
          <Btn kind="ghost" onClick={reset} disabled={!dirty || pending}>
            Reset
          </Btn>
          <Btn kind="primary" onClick={save} loading={pending} disabled={!dirty}>
            Save single sign-on settings
          </Btn>
        </div>
      )}
    </div>
  );
}

function clean(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Whether saved revision `a` is later than `b` (null: never saved). */
function isNewer(a: string | null, b: string | null): boolean {
  if (!a) return false;
  if (!b) return true;
  return Date.parse(a) > Date.parse(b);
}
