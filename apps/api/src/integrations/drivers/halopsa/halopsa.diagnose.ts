import type { IntegrationSetupCheck } from '@weavestream/shared';
import { DriverAuthError, DriverRateLimitError, DriverResourceUnavailableError } from '../integration-driver.js';
import { HALOPSA_SETUP_STEP as S } from './halopsa.setup-guide.js';

/** Halo refused the credentials (token endpoint 400/401, or a 401 on a read). */
export class HaloAuthError extends DriverAuthError {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'HaloAuthError';
  }
}

/** The configuration is unusable (base URL, tenant, or no saved secret). Fixed text. */
export class HaloConfigError extends DriverAuthError {
  constructor(message: string) {
    super(message);
    this.name = 'HaloConfigError';
  }
}

/** Any other non-OK Halo response; carries only the status. */
export class HaloRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'HaloRequestError';
  }
}

export const HALO_FORBIDDEN_MESSAGE =
  'Halo refused this data (HTTP 403). Give the API agent a role that can view customers, and allow read:customers on the API application.';

/** The probe sees Halo clients, not this integration's company mappings. */
export const ORGANIZATIONS_UNVERIFIED_NOTE = 'The application sees your Halo clients. Check setup does not check mappings: map each client to a company on Organizations.';

/**
 * Check setup for HaloPSA: one read-only probe (a token, then one page of
 * clients). Every outcome is a fixed message naming a guide step; Halo's
 * own error text never reaches the client.
 */
export async function diagnoseHalo(probe: () => Promise<number>): Promise<IntegrationSetupCheck> {
  try {
    const clients = await probe();
    if (clients === 0) {
      return {
        ok: false,
        passedStepIds: [S.application, S.credentials, S.permissions],
        failures: [{ stepId: S.organizations, message: 'The application works, but Halo lists no active clients. Check the API agent can see your customers (step 2).' }],
      };
    }
    return {
      ok: true,
      passedStepIds: [S.application, S.credentials, S.permissions],
      failures: [],
      notes: [{ stepId: S.organizations, message: ORGANIZATIONS_UNVERIFIED_NOTE }],
    };
  } catch (e) {
    if (e instanceof DriverRateLimitError) {
      return { ok: false, passedStepIds: [], failures: [{ stepId: null, message: 'Halo is rate limiting requests right now. Wait a minute and press Check setup again.' }] };
    }
    if (e instanceof HaloConfigError) {
      return { ok: false, passedStepIds: [], failures: [{ stepId: S.credentials, message: e.message }] };
    }
    if (e instanceof HaloAuthError) {
      return {
        ok: false,
        passedStepIds: [],
        failures: [{ stepId: S.application, message: 'Halo does not accept this Client ID and Secret. Check them, and the tenant, then paste them again (step 3).' }],
      };
    }
    if (e instanceof DriverResourceUnavailableError) {
      return { ok: false, passedStepIds: [S.application, S.credentials], failures: [{ stepId: S.permissions, message: HALO_FORBIDDEN_MESSAGE }] };
    }
    if (e instanceof DriverAuthError) {
      return { ok: false, passedStepIds: [], failures: [{ stepId: S.credentials, message: 'No Client ID and Secret are saved. Paste them and save (step 3).' }] };
    }
    return { ok: false, passedStepIds: [], failures: [{ stepId: null, message: 'Weavestream could not reach Halo. Check the base URL and that the server can reach it, then try again.' }] };
  }
}
