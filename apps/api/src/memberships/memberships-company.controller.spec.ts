import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import type { Request } from 'express';
import { MembershipsCompanyController } from './memberships-company.controller.js';
import { REQUIRE_PERMISSION_KEY } from '../rbac/require-permission.decorator.js';
import { StepUpRequiredException } from '../auth/step-up/step-up-required.exception.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { FULL_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

const COMPANY_ID = '22222222-2222-4222-8222-222222222222';
const REQ = { headers: {}, ip: '127.0.0.1' } as unknown as Request;

function actorOf(role: AuthedUser['role']): AuthedUser {
  return {
    id: 'a-1',
    email: 'a@example.com',
    role,
    globalAccess: null,
    platformCapabilities: [],
    sessionId: 's-1',
    mfaEnforcementCompletedAt: new Date(),
    mfaPending: false,
    passwordAccess: FULL_PASSWORD_ACCESS,
  };
}

function build(verified: boolean) {
  const memberships = {
    bulkCreate: jest.fn().mockResolvedValue({ created: 2 }),
    listForCompany: jest.fn().mockResolvedValue([{ id: 'm-1' }]),
  };
  const stepUp = {
    assertVerified: jest.fn(async () => {
      if (!verified) throw new StepUpRequiredException('mfa');
    }),
  };
  const controller = new MembershipsCompanyController(memberships as never, stepUp as never);
  return { controller, memberships, stepUp };
}

describe('POST companies/:id/memberships/bulk', () => {
  it('requires membership.manage on the company in the path', () => {
    expect(
      Reflect.getMetadata(REQUIRE_PERMISSION_KEY, MembershipsCompanyController.prototype.bulk),
    ).toMatchObject({ action: 'membership.manage', companyIdFrom: 'params.id' });
  });

  it('rejects a password override without step-up, before any row is written', async () => {
    const { controller, memberships } = build(false);
    await expect(
      controller.bulk(
        actorOf('SUPER_ADMIN'),
        COMPANY_ID,
        {
          memberships: [
            { userId: 'u-1', role: 'READONLY' },
            { userId: 'u-2', role: 'FULL', passwordAccess: 'allow' },
          ],
        } as never,
        REQ,
      ),
    ).rejects.toBeInstanceOf(StepUpRequiredException);
    expect(memberships.bulkCreate).not.toHaveBeenCalled();
  });

  it('writes after a verified step-up', async () => {
    const { controller, memberships, stepUp } = build(true);
    const user = actorOf('SUPER_ADMIN');
    await controller.bulk(
      user,
      COMPANY_ID,
      { memberships: [{ userId: 'u-2', role: 'FULL', passwordAccess: 'deny' }] } as never,
      REQ,
    );
    expect(stepUp.assertVerified).toHaveBeenCalledWith(user);
    expect(memberships.bulkCreate).toHaveBeenCalled();
  });

  it('does not challenge when no row changes password access', async () => {
    const { controller, memberships, stepUp } = build(false);
    await controller.bulk(
      actorOf('SUPER_ADMIN'),
      COMPANY_ID,
      { memberships: [{ userId: 'u-1', role: 'READONLY' }] } as never,
      REQ,
    );
    expect(stepUp.assertVerified).not.toHaveBeenCalled();
    expect(memberships.bulkCreate).toHaveBeenCalled();
  });
});

describe('GET companies/:id/memberships', () => {
  it('refuses a CLIENT_USER and reads nothing', async () => {
    const { controller, memberships } = build(true);
    await expect(controller.list(actorOf('CLIENT_USER'), COMPANY_ID)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(memberships.listForCompany).not.toHaveBeenCalled();
  });

  it.each<AuthedUser['role']>(['SUPER_ADMIN', 'OPERATOR', 'CONTRACTOR'])(
    'still returns the roster to %s',
    async (role) => {
      const { controller, memberships } = build(true);
      await expect(controller.list(actorOf(role), COMPANY_ID)).resolves.toEqual([{ id: 'm-1' }]);
      expect(memberships.listForCompany).toHaveBeenCalledWith(COMPANY_ID);
    },
  );
});
