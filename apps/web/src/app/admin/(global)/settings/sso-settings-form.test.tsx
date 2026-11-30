/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { SsoSettings } from '@weavestream/shared';
import { ToastProvider } from '../../../../components/ui';
import { SsoSettingsForm } from './sso-settings-form';

const apiFetch = jest.fn();
jest.mock('../../../../lib/api', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
const copyToClipboard = jest.fn(async (_text: string) => true);
jest.mock('@weavestream/shared/browser', () => ({
  copyToClipboard: (text: string) => copyToClipboard(text),
}));

const TENANT = '11111111-2222-3333-4444-555555555555';
const CALLBACK = 'https://wiki.example.test/api/v1/auth/sso/callback';
// Fictional placeholder, not a credential.
const NEW_SECRET = 'placeholder-new-secret';

const BASE: SsoSettings = {
  source: 'database',
  envKeysSet: [],
  enabled: false,
  providerName: 'Single sign-on',
  issuer: null,
  clientId: null,
  clientSecretSet: false,
  scopes: 'openid profile email',
  allowedTenantId: null,
  linkByEmail: false,
  autoProvision: false,
  trustIdpMfa: false,
  localLoginEnabled: true,
  callbackUrl: CALLBACK,
  updatedAt: null,
};

const CONFIGURED: SsoSettings = {
  ...BASE,
  enabled: true,
  providerName: 'Contoso',
  issuer: `https://login.microsoftonline.com/${TENANT}/v2.0`,
  clientId: 'client-id',
  clientSecretSet: true,
};

const ENTRA_ISSUER = CONFIGURED.issuer!;

// A saved setup at a provider other than Entra.
const OIDC: SsoSettings = {
  ...CONFIGURED,
  providerName: 'Okta',
  issuer: 'https://idp.example.test',
};

const ENABLED: Partial<SsoSettings> = { enabled: true };

function renderForm(overrides: Partial<SsoSettings> = {}) {
  render(
    <ToastProvider>
      <SsoSettingsForm initial={{ ...BASE, ...overrides }} />
    </ToastProvider>,
  );
}

async function click(name: string | RegExp) {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

function type(label: string | RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

const lastBody = () => JSON.parse(apiFetch.mock.calls.at(-1)![1].body);

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, options: { body: string }) => {
    if (path === '/settings/sso/test') {
      return {
        ok: true,
        data: {
          ok: true,
          issuer: 'x',
          callbackUrl: CALLBACK,
          discoveryReachable: true,
          issuerMatches: true,
          authorizationEndpoint: 'https://idp.example.test/authorize',
          tokenEndpoint: 'https://idp.example.test/token',
          jwksUri: 'https://idp.example.test/keys',
          jwksReachable: true,
          message: 'Connected. The provider answered and its issuer matches.',
        },
      };
    }
    const p = JSON.parse(options.body);
    return {
      ok: true,
      data: { ...CONFIGURED, ...p, clientSecretSet: !p.clearClientSecret, clientSecret: undefined },
    };
  });
});

describe('environment-managed (read-only) mode', () => {
  const env: Partial<SsoSettings> = {
    source: 'env',
    envKeysSet: ['SSO_OIDC_ISSUER', 'SSO_OIDC_CLIENT_SECRET'],
    enabled: true,
    issuer: CONFIGURED.issuer,
    clientId: 'client-id',
    clientSecretSet: true,
  };

  it('shows the banner listing the variable NAMES that are set', () => {
    renderForm(env);
    expect(screen.getByText('Managed by environment variables')).toBeInTheDocument();
    expect(screen.getAllByText('SSO_OIDC_ISSUER').length).toBeGreaterThan(0);
    expect(screen.getByText('SSO_OIDC_CLIENT_SECRET')).toBeInTheDocument();
    // Names only: no env VALUE (issuer URL, client id) is rendered as text.
    expect(screen.queryByText(new RegExp(TENANT))).not.toBeInTheDocument();
  });

  it('disables every input, offers no save, and offers no secret Replace/Clear', () => {
    renderForm(env);
    expect(screen.getByLabelText('Issuer URL')).toBeDisabled();
    expect(screen.getByLabelText('Client ID')).toBeDisabled();
    expect(screen.getByLabelText('Provider name')).toBeDisabled();
    expect(screen.getByLabelText(/Enable single sign-on/)).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save single sign-on settings' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Replace' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();
    expect(screen.getByText('Secret set')).toBeInTheDocument();
  });

  it('still lets you test the saved connection, sending no issuer override', async () => {
    renderForm(env);
    await click('Test connection');
    expect(apiFetch.mock.calls[0]![0]).toBe('/settings/sso/test');
    expect(lastBody()).toEqual({});
  });

  it('is not shown in database mode', () => {
    renderForm();
    expect(screen.queryByText('Managed by environment variables')).not.toBeInTheDocument();
  });
});

describe('client secret is write-only', () => {
  it('shows "Secret set" with Replace, and no value anywhere', () => {
    renderForm(CONFIGURED);
    expect(screen.getByText('Secret set')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Replace' })).toBeInTheDocument();
    // SSO that is on always needs a secret: removing it is offered only while off.
    expect(screen.queryByRole('button', { name: 'Remove saved secret' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Client secret value')).not.toBeInTheDocument();
  });

  it('omits the secret from the request when it is not touched (keep)', async () => {
    renderForm(CONFIGURED);
    type('Provider name', 'Fabrikam');
    await click('Save single sign-on settings');
    expect(lastBody()).not.toHaveProperty('clientSecret');
    expect(lastBody()).not.toHaveProperty('clearClientSecret');
  });

  it('sends a replacement secret, then clears the input and goes back to "Secret set"', async () => {
    renderForm(CONFIGURED);
    await click('Replace');
    type('Client secret value', NEW_SECRET);
    await click('Save single sign-on settings');
    expect(lastBody().clientSecret).toBe(NEW_SECRET);
    expect(screen.queryByDisplayValue(NEW_SECRET)).not.toBeInTheDocument();
    expect(screen.getByText('Secret set')).toBeInTheDocument();
  });

  it('removes the saved secret while SSO is off, and Undo cancels it', async () => {
    renderForm({ ...CONFIGURED, enabled: false });
    expect(screen.getByText('A client secret is still saved for this setup.')).toBeInTheDocument();
    await click('Remove saved secret');
    expect(screen.getByText('The saved client secret will be removed when you save')).toBeInTheDocument();
    await click('Undo');
    expect(screen.queryByRole('button', { name: 'Save single sign-on settings' })).not.toBeInTheDocument();
    await click('Remove saved secret');
    await click('Save single sign-on settings');
    expect(lastBody()).toEqual({ enabled: false, clearClientSecret: true, expectedUpdatedAt: null });
  });

  it('uses a password input for entering the secret', () => {
    renderForm(ENABLED);
    expect(screen.getByLabelText('Client secret value')).toHaveAttribute('type', 'password');
  });
});

describe('callback URL', () => {
  it('is shown read-only and copyable', async () => {
    renderForm(ENABLED);
    const input = screen.getByLabelText('Callback URL');
    expect(input).toHaveValue(CALLBACK);
    expect(input).toHaveAttribute('readonly');
    await click('Copy');
    expect(copyToClipboard).toHaveBeenCalledWith(CALLBACK);
    expect(await screen.findByText('Callback URL copied.')).toBeInTheDocument();
  });

  it('says so when the copy fails', async () => {
    copyToClipboard.mockResolvedValueOnce(false);
    renderForm(ENABLED);
    await click('Copy');
    expect(await screen.findByText(/Could not copy/)).toBeInTheDocument();
  });
});

describe('test connection', () => {
  it('shows the result: endpoints, issuer match and the plain-language message', async () => {
    renderForm(CONFIGURED);
    await click('Test connection');
    expect(screen.getByText('Connection OK')).toBeInTheDocument();
    expect(screen.getByText(/Connected\. The provider answered/)).toBeInTheDocument();
    expect(screen.getByText(/Issuer matches: yes/)).toBeInTheDocument();
    expect(screen.getByText(/Authorization endpoint: https:\/\/idp\.example\.test\/authorize/)).toBeInTheDocument();
  });

  it('always tests the issuer on screen', async () => {
    renderForm(OIDC);
    await click('Test connection');
    expect(lastBody()).toEqual({ issuer: OIDC.issuer });
    type('Issuer URL', 'https://login.example.test/other/v2.0');
    await click('Test connection');
    expect(lastBody()).toEqual({ issuer: 'https://login.example.test/other/v2.0' });
  });

  it('clears a result when the issuer changes, and ignores a late answer for the old one', async () => {
    renderForm(OIDC);
    await click('Test connection');
    expect(screen.getByText(/Connected/)).toBeInTheDocument();
    type('Issuer URL', 'https://login.example.test/other/v2.0');
    expect(screen.queryByText(/Connected/)).not.toBeInTheDocument();

    let answer: (v: unknown) => void = () => undefined;
    apiFetch.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    type('Issuer URL', 'https://login.example.test/third/v2.0');
    await act(async () => {
      answer({ ok: true, data: { ok: true, message: 'Connected. stale', callbackUrl: CALLBACK } });
    });
    expect(screen.queryByText(/stale/)).not.toBeInTheDocument();
  });

  it('shows a failed result as a failure', async () => {
    apiFetch.mockResolvedValueOnce({
      ok: true,
      data: {
        ok: false,
        issuer: 'x',
        callbackUrl: CALLBACK,
        discoveryReachable: false,
        issuerMatches: null,
        authorizationEndpoint: null,
        tokenEndpoint: null,
        jwksUri: null,
        jwksReachable: null,
        message: 'That address is not allowed: private, loopback and link-local network addresses are refused.',
      },
    });
    renderForm(CONFIGURED);
    await click('Test connection');
    expect(screen.getByText('Connection failed')).toBeInTheDocument();
    expect(screen.getByText(/not allowed/)).toBeInTheDocument();
  });

  it('is disabled while there is no issuer', () => {
    renderForm(ENABLED);
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeDisabled();
  });

  it('tests the issuer built from the Entra tenant ID', async () => {
    renderForm(ENABLED);
    type('Directory (tenant) ID', TENANT);
    await click('Test connection');
    expect(lastBody()).toEqual({ issuer: ENTRA_ISSUER });
  });

  it('clears a result when Reset puts the saved issuer back', async () => {
    renderForm(OIDC);
    type('Issuer URL', 'https://login.example.test/other/v2.0');
    await click('Test connection');
    expect(screen.getByText(/Connected/)).toBeInTheDocument();
    await click('Reset');
    expect(screen.queryByText(/Connected/)).not.toBeInTheDocument();
  });

  it('reports a network failure and lets you test again', async () => {
    apiFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    renderForm(CONFIGURED);
    await click('Test connection');
    expect(screen.getByText('Could not run the connection test.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeEnabled();
  });
});

describe('save', () => {
  it('locks the secret controls while a save runs, so its answer cannot drop a new entry', async () => {
    renderForm(CONFIGURED);
    type('Provider name', 'Fabrikam');
    let answer: (v: unknown) => void = () => undefined;
    apiFetch.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    fireEvent.click(screen.getByRole('button', { name: 'Save single sign-on settings' }));
    expect(screen.getByRole('button', { name: 'Replace' })).toBeDisabled();
    await act(async () => {
      answer({ ok: true, data: { ...CONFIGURED, providerName: 'Fabrikam' } });
    });
    expect(screen.getByRole('button', { name: 'Replace' })).toBeEnabled();
  });

  it('reports a network failure and lets you save again', async () => {
    renderForm(CONFIGURED);
    type('Provider name', 'Fabrikam');
    apiFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await click('Save single sign-on settings');
    expect(screen.getByText('Could not save single sign-on settings.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save single sign-on settings' })).toBeEnabled();
  });
});

describe('validation messages (the same shared rules as the server)', () => {
  it('lists every missing field when enabling an empty form, and sends nothing', async () => {
    renderForm();
    fireEvent.click(screen.getByLabelText(/Enable single sign-on/));
    await click('Save single sign-on settings');
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Directory (tenant) ID is required');
    expect(alert).not.toHaveTextContent('Issuer URL');
    expect(alert).toHaveTextContent('Client ID is required');
    expect(alert).toHaveTextContent('Client secret is required');
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['http://idp.example.test', /must use https/],
    ['https://login.microsoftonline.com/common/v2.0', /multi-tenant/],
    ['https://login.microsoftonline.com/consumers/v2.0', /multi-tenant/],
  ])('refuses the issuer %s', async (issuer, message) => {
    renderForm();
    fireEvent.click(screen.getByLabelText(/Enable single sign-on/));
    fireEvent.click(screen.getByLabelText(/Other OpenID Connect provider/));
    type('Issuer URL', issuer);
    type('Client ID', 'c');
    await click('Replace').catch(() => undefined);
    type('Client secret value', NEW_SECRET);
    await click('Save single sign-on settings');
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('refuses a malformed tenant ID', async () => {
    renderForm(CONFIGURED);
    type('Directory (tenant) ID', 'contoso');
    await click('Save single sign-on settings');
    expect(screen.getByRole('alert')).toHaveTextContent('Directory (tenant) ID must be in the form');
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('refuses the Microsoft personal-accounts tenant', async () => {
    renderForm(CONFIGURED);
    type('Directory (tenant) ID', '9188040d-6c67-4c5b-b112-36a304b66dad');
    await click('Save single sign-on settings');
    expect(screen.getByRole('alert')).toHaveTextContent('personal-accounts tenant');
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('refuses a malformed allowed tenant ID', async () => {
    renderForm({ ...OIDC, allowedTenantId: TENANT });
    type('Allowed tenant ID', 'contoso');
    await click('Save single sign-on settings');
    expect(screen.getByRole('alert')).toHaveTextContent('Allowed tenant ID must be a tenant id');
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('shows the server message (e.g. the lock-out guard 409) when saving is refused', async () => {
    apiFetch.mockResolvedValueOnce({
      ok: false,
      problem: { detail: 'Local login cannot be turned off yet: no active super admin has linked their account.' },
    });
    renderForm(CONFIGURED);
    fireEvent.click(screen.getByLabelText(/Allow password sign-in/));
    await click('Save single sign-on settings');
    expect(screen.getByText(/Local login cannot be turned off yet/)).toBeInTheDocument();
  });
});

describe('fields hidden until single sign-on is enabled', () => {
  it('shows only the enable switch while SSO is off', () => {
    renderForm();
    expect(screen.getByLabelText(/Enable single sign-on/)).not.toBeChecked();
    expect(screen.queryByLabelText('Provider name')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Callback URL')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Allow password sign-in/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save single sign-on settings' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reset' })).not.toBeInTheDocument();
  });

  it('hides the save buttons again when SSO is ticked and unticked with no change', () => {
    renderForm();
    fireEvent.click(screen.getByLabelText(/Enable single sign-on/));
    expect(screen.getByRole('button', { name: 'Save single sign-on settings' })).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/Enable single sign-on/));
    expect(screen.queryByRole('button', { name: 'Save single sign-on settings' })).not.toBeInTheDocument();
  });

  it('keeps typed values when SSO is switched off and on again', () => {
    renderForm();
    fireEvent.click(screen.getByLabelText(/Enable single sign-on/));
    type('Provider name', 'Contoso');
    fireEvent.click(screen.getByLabelText(/Enable single sign-on/));
    expect(screen.queryByLabelText('Provider name')).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/Enable single sign-on/));
    expect(screen.getByLabelText('Provider name')).toHaveValue('Contoso');
  });

  it('does not offer to save hidden edits while SSO stays off', () => {
    renderForm();
    fireEvent.click(screen.getByLabelText(/Enable single sign-on/));
    type('Directory (tenant) ID', 'contoso');
    fireEvent.click(screen.getByLabelText(/Enable single sign-on/));
    expect(screen.queryByRole('button', { name: 'Save single sign-on settings' })).not.toBeInTheDocument();
  });

  it('turning SSO off saves only the switch, so hidden edits cannot erase the saved provider', async () => {
    renderForm(CONFIGURED);
    // A provider switch empties the provider fields; then SSO is turned off.
    fireEvent.click(screen.getByLabelText(/Other OpenID Connect provider/));
    type('Provider name', 'Fabrikam');
    fireEvent.click(screen.getByLabelText(/Enable single sign-on/));
    await click('Save single sign-on settings');
    expect(lastBody()).toEqual({ enabled: false, expectedUpdatedAt: null });
    // The hidden drafts are dropped: turning it on shows the saved setup.
    fireEvent.click(screen.getByLabelText(/Enable single sign-on/));
    expect(screen.getByRole('radio', { name: /^Microsoft Entra ID/ })).toBeChecked();
    expect(screen.getByLabelText('Directory (tenant) ID')).toHaveValue(TENANT);
    expect(screen.getByLabelText('Provider name')).toHaveValue('Contoso');
  });

  it('locks the enable switch while turning SSO off is saved, so its answer cannot undo a change', async () => {
    renderForm(CONFIGURED);
    fireEvent.click(screen.getByLabelText(/Enable single sign-on/));
    let answer: (v: unknown) => void = () => undefined;
    apiFetch.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    fireEvent.click(screen.getByRole('button', { name: 'Save single sign-on settings' }));
    expect(screen.getByLabelText(/Enable single sign-on/)).toBeDisabled();
    await act(async () => {
      answer({ ok: true, data: { ...CONFIGURED, enabled: false } });
    });
    expect(screen.getByLabelText(/Enable single sign-on/)).toBeEnabled();
    expect(screen.getByLabelText(/Enable single sign-on/)).not.toBeChecked();
  });
});

describe('provider type', () => {
  it('starts an empty setup as Microsoft Entra ID, with no issuer field', () => {
    renderForm(ENABLED);
    expect(screen.getByRole('radio', { name: /^Microsoft Entra ID/ })).toBeChecked();
    expect(screen.getByLabelText('Directory (tenant) ID')).toBeInTheDocument();
    expect(screen.queryByLabelText('Issuer URL')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Allowed tenant ID')).not.toBeInTheDocument();
  });

  it('builds the issuer and the allowed tenant from the tenant ID', async () => {
    renderForm(ENABLED);
    type('Directory (tenant) ID', TENANT);
    expect(screen.getByText(ENTRA_ISSUER)).toBeInTheDocument();
    type('Client ID', 'c');
    type('Client secret value', NEW_SECRET);
    await click('Save single sign-on settings');
    expect(lastBody()).toMatchObject({ issuer: ENTRA_ISSUER, allowedTenantId: TENANT, clientId: 'c' });
  });

  it('opens a saved Entra setup with its tenant ID filled in, and is not dirty', () => {
    renderForm(CONFIGURED);
    expect(screen.getByRole('radio', { name: /^Microsoft Entra ID/ })).toBeChecked();
    expect(screen.getByLabelText('Directory (tenant) ID')).toHaveValue(TENANT);
    expect(screen.getByRole('button', { name: 'Save single sign-on settings' })).toBeDisabled();
  });

  it('opens any other saved issuer as an OpenID Connect provider', () => {
    renderForm(OIDC);
    expect(screen.getByLabelText(/Other OpenID Connect provider/)).toBeChecked();
    expect(screen.getByLabelText('Issuer URL')).toHaveValue(OIDC.issuer);
    expect(screen.queryByLabelText('Directory (tenant) ID')).not.toBeInTheDocument();
  });

  it('opens an Entra issuer pinned to another tenant as OpenID Connect, so the pin stays visible', () => {
    renderForm({ ...CONFIGURED, allowedTenantId: '99999999-2222-3333-4444-555555555555' });
    expect(screen.getByLabelText(/Other OpenID Connect provider/)).toBeChecked();
    expect(screen.getByLabelText('Allowed tenant ID')).toHaveValue('99999999-2222-3333-4444-555555555555');
  });

  it('starts the other type empty, and switching back restores the saved values', () => {
    renderForm(CONFIGURED);
    fireEvent.click(screen.getByLabelText(/Other OpenID Connect provider/));
    expect(screen.getByLabelText('Issuer URL')).toHaveValue('');
    expect(screen.queryByLabelText('Allowed tenant ID')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: /^Microsoft Entra ID/ }));
    expect(screen.getByLabelText('Directory (tenant) ID')).toHaveValue(TENANT);
    expect(screen.getByRole('button', { name: 'Save single sign-on settings' })).toBeDisabled();
  });

  it('drops the client ID and a typed secret when the provider type changes', () => {
    renderForm(ENABLED);
    type('Directory (tenant) ID', TENANT);
    type('Client ID', 'entra-app');
    type('Client secret value', NEW_SECRET);
    fireEvent.click(screen.getByLabelText(/Other OpenID Connect provider/));
    expect(screen.getByLabelText('Client ID')).toHaveValue('');
    expect(screen.getByLabelText('Client secret value')).toHaveValue('');
    fireEvent.click(screen.getByRole('radio', { name: /^Microsoft Entra ID/ }));
    expect(screen.getByLabelText('Client secret value')).toHaveValue('');
  });

  it('offers an allowed tenant ID for other providers under Advanced settings', async () => {
    renderForm(OIDC);
    expect(screen.queryByLabelText('Allowed tenant ID')).not.toBeInTheDocument();
    await click('Advanced settings');
    type('Allowed tenant ID', TENANT);
    expect(screen.getByLabelText('Allowed tenant ID')).toHaveValue(TENANT);
    await click('Save single sign-on settings');
    expect(lastBody()).toMatchObject({ issuer: OIDC.issuer, allowedTenantId: TENANT });
  });

  it('asks for auth_time and amr only for trusted MFA in the other-provider checklist', () => {
    renderForm(OIDC);
    expect(screen.getByText('auth_time').closest('li')).toHaveTextContent(
      /^Only if you trust the provider's MFA: .*amr and auth_time.*Google does not send them/,
    );
    expect(screen.getByText('email_verified').closest('li')).not.toHaveTextContent('auth_time');
    expect(screen.getByText('Internal').closest('li')).toHaveTextContent(/Google Workspace/);
  });

  it('is not offered in environment-managed mode', () => {
    renderForm({ ...CONFIGURED, source: 'env', envKeysSet: ['SSO_OIDC_ISSUER'] });
    expect(screen.queryByRole('radio', { name: /^Microsoft Entra ID/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Issuer URL')).toHaveValue(ENTRA_ISSUER);
  });
});

describe('account switches and local-login warning', () => {
  it('warns when password sign-in is switched off', () => {
    renderForm(CONFIGURED);
    expect(screen.queryByText(/Everyone except super admins/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/Allow password sign-in/));
    expect(screen.getByText(/Everyone except super admins/)).toBeInTheDocument();
  });

  it('saves the switches as sent', async () => {
    renderForm(CONFIGURED);
    fireEvent.click(screen.getByLabelText(/Link accounts by email/));
    fireEvent.click(screen.getByLabelText(/Create accounts automatically/));
    fireEvent.click(screen.getByLabelText(/Trust the provider/));
    await click('Save single sign-on settings');
    expect(lastBody()).toMatchObject({ linkByEmail: true, autoProvision: true, trustIdpMfa: true });
  });

  it('sends the revision it loaded, so a save over another change is refused', async () => {
    renderForm({ ...CONFIGURED, updatedAt: '2026-11-01T10:00:00.000Z' });
    fireEvent.click(screen.getByLabelText(/Link accounts by email/));
    await click('Save single sign-on settings');
    expect(lastBody()).toMatchObject({ expectedUpdatedAt: '2026-11-01T10:00:00.000Z' });
  });

  it('asks for a new secret when the client id changes', async () => {
    renderForm(CONFIGURED);
    type(/Client ID/, 'other-client');
    await click('Save single sign-on settings');
    expect(screen.getByText(/Client secret is required/)).toBeInTheDocument();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('shows the secret input, not "Secret set", when the client id changes', () => {
    renderForm(CONFIGURED);
    type(/Client ID/, 'other-client');
    expect(screen.queryByText('Secret set')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Client secret value')).toHaveValue('');
    expect(screen.getByText(/or client ID changed/)).toBeInTheDocument();
    // Back to the saved value: the saved secret applies again.
    type(/Client ID/, 'client-id');
    expect(screen.getByText('Secret set')).toBeInTheDocument();
  });

  describe('a newer saved revision arriving after mount', () => {
    const OLD = { ...CONFIGURED, updatedAt: '2026-11-01T10:00:00.000Z' };
    const NEWER = { ...CONFIGURED, providerName: 'Northwind', updatedAt: '2026-11-01T10:05:00.000Z' };
    const view = (initial: SsoSettings) => (
      <ToastProvider>
        <SsoSettingsForm initial={initial} />
      </ToastProvider>
    );

    it('is taken while nothing is edited, so the first save carries the fresh revision', async () => {
      const { rerender } = render(view(OLD));
      rerender(view(NEWER));
      expect(screen.getByLabelText('Provider name')).toHaveValue('Northwind');
      apiFetch.mockResolvedValue({ ok: true, data: NEWER });
      type('Provider name', 'Fabrikam');
      await click('Save single sign-on settings');
      expect(lastBody()).toMatchObject({ expectedUpdatedAt: NEWER.updatedAt });
    });

    it('does not overwrite edits in progress', () => {
      const { rerender } = render(view(OLD));
      type('Provider name', 'Fabrikam');
      rerender(view(NEWER));
      expect(screen.getByLabelText('Provider name')).toHaveValue('Fabrikam');
    });

    it('ignores an older snapshot', () => {
      const { rerender } = render(view(NEWER));
      rerender(view(OLD));
      expect(screen.getByLabelText('Provider name')).toHaveValue('Northwind');
    });
  });
});

describe('a typed client secret belongs to the issuer and client ID it was typed for', () => {
  it('is dropped when the issuer changes, and the form asks for it again', async () => {
    renderForm({ ...OIDC, clientSecretSet: false });
    type('Client secret value', NEW_SECRET);
    type('Issuer URL', 'https://other-idp.example.test');
    expect(screen.getByLabelText('Client secret value')).toHaveValue('');
    expect(screen.getByText(/The issuer URL or client ID changed/)).toBeInTheDocument();
    await click('Save single sign-on settings');
    expect(screen.getByText(/Client secret is required/)).toBeInTheDocument();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('is dropped when the Entra tenant ID changes', () => {
    renderForm({ ...CONFIGURED, clientSecretSet: false });
    type('Client secret value', NEW_SECRET);
    type('Directory (tenant) ID', '99999999-2222-3333-4444-555555555555');
    expect(screen.getByLabelText('Client secret value')).toHaveValue('');
    expect(screen.getByText(/The directory \(tenant\) ID or client ID changed/)).toBeInTheDocument();
  });

  it('is dropped when the client ID changes', () => {
    renderForm(CONFIGURED);
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    type('Client secret value', NEW_SECRET);
    type(/Client ID/, 'other-client');
    expect(screen.getByLabelText('Client secret value')).toHaveValue('');
  });

  it('is kept and sent when it is typed after the issuer and client ID', async () => {
    renderForm({ ...OIDC, clientSecretSet: false });
    type('Issuer URL', 'https://other-idp.example.test');
    type(/Client ID/, 'other-client');
    type('Client secret value', NEW_SECRET);
    expect(screen.queryByText(/or client ID changed/)).not.toBeInTheDocument();
    await click('Save single sign-on settings');
    expect(lastBody()).toMatchObject({
      issuer: 'https://other-idp.example.test',
      clientId: 'other-client',
      clientSecret: NEW_SECRET,
    });
  });

  it('is kept while the provider name or scopes change', () => {
    renderForm({ ...OIDC, clientSecretSet: false });
    type('Client secret value', NEW_SECRET);
    type('Provider name', 'Fabrikam');
    type('Scopes', 'openid profile email offline_access');
    expect(screen.getByLabelText('Client secret value')).toHaveValue(NEW_SECRET);
  });
});
