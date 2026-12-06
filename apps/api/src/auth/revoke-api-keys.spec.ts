import { ForbiddenException } from '@nestjs/common';
import { assertDelegationAllowed } from './revoke-api-keys.js';

describe('assertDelegationAllowed', () => {
  it('refuses a user with no TOTP enrolment (an SSO-only account cannot use a key)', () => {
    expect(() => assertDelegationAllowed({ mfaEnforcementCompletedAt: null })).toThrow(
      ForbiddenException,
    );
  });

  it('allows an enrolled user', () => {
    expect(() => assertDelegationAllowed({ mfaEnforcementCompletedAt: new Date() })).not.toThrow();
  });
});
