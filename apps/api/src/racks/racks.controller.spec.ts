import { randomUUID } from 'node:crypto';
import { ForbiddenException, type ExecutionContext, type Type } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { ApiKeySurfaceGuard } from '../auth/guards/api-key-surface.guard.js';
import { PermissionGuard } from '../rbac/permission.guard.js';
import { PermissionService } from '../rbac/permission.service.js';
import { REQUIRE_PERMISSION_KEY } from '../rbac/require-permission.decorator.js';
import { RackLocationController, RacksController, RackStaffGuard } from './racks.controller.js';

const cases: [Type<unknown>, string, string][] = [
  [RackLocationController, 'location', 'asset.read'],
  [RacksController, 'list', 'asset.read'],
  [RacksController, 'detail', 'asset.read'],
  [RacksController, 'create', 'asset.write'],
  [RacksController, 'update', 'asset.write'],
  [RacksController, 'mutate', 'asset.write'],
  [RacksController, 'archive', 'asset.archive'],
  [RacksController, 'restore', 'asset.archive'],
];

describe.each(cases)('%p.%s', (controller, method, action) => {
  const reflector = new Reflector();
  const surfaceGuard = new ApiKeySurfaceGuard(reflector);
  const roleGuard = new RackStaffGuard();
  const companyId = randomUUID();
  const handler = controller.prototype[method];
  const permissions = new PermissionService(null!, null!);
  const guard = new PermissionGuard(reflector, permissions);
  const operator = {
    id: randomUUID(),
    role: 'OPERATOR',
    globalAccess: 'FULL',
    platformCapabilities: [],
  };
  const context = (user: object): ExecutionContext =>
    ({
      getHandler: () => handler,
      getClass: () => controller,
      switchToHttp: () => ({
        getRequest: () => ({
          user,
          method: action === 'asset.read' ? 'GET' : 'POST',
          params: { companyId: companyId.toUpperCase() },
          path: '/api/v1/companies',
        }),
      }),
    }) as ExecutionContext;

  it('denies CLIENT_USER independently of membership', () => {
    expect(reflector.get(GUARDS_METADATA, controller)).toContain(RackStaffGuard);
    expect(roleGuard.canActivate(context({ ...operator, role: 'CLIENT_USER' }))).toBe(false);
  });

  it(`gives CONTRACTOR ${action === 'asset.read' ? 'read' : 'no write'} access`, () => {
    const contractor = { ...operator, role: 'CONTRACTOR', globalAccess: null };
    expect(roleGuard.canActivate(context(contractor))).toBe(action === 'asset.read');
  });

  it.each(['apiKeyId', 'mcpConnectionId'])('denies a staff principal with %s', (key) => {
    expect(() =>
      surfaceGuard.canActivate(
        context({
          ...operator,
          [key]: randomUUID(),
          apiKeyAllowWrite: true,
        }),
      ),
    ).toThrow(ForbiddenException);
  });

  it('requires the company permission and respects a more restrictive membership', async () => {
    expect(reflector.get(REQUIRE_PERMISSION_KEY, handler).action).toBe(action);
    const membership = jest.spyOn(permissions, 'loadMemberships').mockResolvedValue([
      {
        companyId,
        role: 'READONLY',
        expiresAt: null,
        revokedAt: null,
        passwordAccess: 'inherit',
      },
    ]);
    expect(roleGuard.canActivate(context(operator))).toBe(true);
    expect(surfaceGuard.canActivate(context(operator))).toBe(true);
    if (action === 'asset.read') {
      await expect(guard.canActivate(context(operator))).resolves.toBe(true);
    } else {
      await expect(guard.canActivate(context(operator))).rejects.toThrow(ForbiddenException);
    }
    membership.mockResolvedValue([]);
    await expect(guard.canActivate(context({ ...operator, globalAccess: 'NONE' }))).rejects.toThrow(
      ForbiddenException,
    );
    await expect(guard.canActivate(context(operator))).resolves.toBe(true);
    membership.mockRestore();
  });
});
