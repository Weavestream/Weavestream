import { authenticator } from 'otplib';
import type { AuthenticatorOptions } from 'otplib/core';

/**
 * A private otplib authenticator: otplib's defaults plus exactly `options`.
 *
 * Never set options on the shared `authenticator`, and never pass options to
 * `clone()`. `clone()` treats its argument as defaults, and options set on
 * the parent override them, so a setting on the shared instance reached every
 * clone in the process (issue #130). `resetOptions()` drops what the parent
 * had, and `options` then wins over every default.
 */
export function privateAuthenticator(
  options: Partial<AuthenticatorOptions>,
): typeof authenticator {
  const instance = authenticator.clone();
  instance.resetOptions();
  instance.options = options;
  return instance;
}
