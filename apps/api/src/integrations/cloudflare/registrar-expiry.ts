import type { MonitoredDomain } from '@prisma/client';
import type { RegistrarExpiry } from '../../domains/engine/types.js';

/** Cloudflare registration statuses of a domain that was not renewed. */
const LAPSED_STATUSES = new Set(['expired', 'redemption_period', 'pending_delete']);

export function isRegistrationLapsed(statuses: string[]): boolean {
  return statuses.some((s) => LAPSED_STATUSES.has(s));
}

/**
 * Expiry of a domain registered at Cloudflare, or null when WHOIS is the
 * source: Cloudflare has no expiry for it, it left the account while active,
 * or the integration was deleted. A lapsed domain stays expired after
 * Cloudflare drops it.
 */
export function registrarExpiry(
  domain: Pick<
    MonitoredDomain,
    'integrationId' | 'registrarExpiresAt' | 'registrarStatuses' | 'registrarMissingSince'
  >,
): RegistrarExpiry | null {
  if (!domain.integrationId) return null;
  const lapsed = isRegistrationLapsed(domain.registrarStatuses);
  if (!lapsed && (domain.registrarMissingSince || !domain.registrarExpiresAt)) return null;
  return { expiresAt: domain.registrarExpiresAt, lapsed };
}
