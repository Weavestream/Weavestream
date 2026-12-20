import { canViewRacks } from './roles';

it('lets staff see racks and never client users', () => {
  expect(canViewRacks('SUPER_ADMIN')).toBe(true);
  expect(canViewRacks('OPERATOR')).toBe(true);
  expect(canViewRacks('CONTRACTOR')).toBe(true);
  expect(canViewRacks('CLIENT_USER')).toBe(false);
  expect(canViewRacks(undefined)).toBe(false);
});
