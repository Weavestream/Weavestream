import { isProgrammatic, type AuthedUser } from '../common/current-user.decorator.js';

export function canAccessRacks(actor: AuthedUser | undefined, write = false): boolean {
  if (!actor || isProgrammatic(actor)) return false;
  return (
    actor.role === 'SUPER_ADMIN' ||
    actor.role === 'OPERATOR' ||
    (!write && actor.role === 'CONTRACTOR')
  );
}
