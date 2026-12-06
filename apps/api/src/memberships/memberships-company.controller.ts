import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  bulkCreateMembershipSchema,
  createMembershipSchema,
  type BulkCreateMembershipInput,
  type CreateMembershipInput,
} from '@weavestream/shared';
import { MembershipsService } from './memberships.service.js';
import { CurrentUser, type AuthedUser } from '../common/current-user.decorator.js';
import { RequirePermission } from '../rbac/require-permission.decorator.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { ipOf, userAgentOf as uaOf } from '../common/request-meta.js';
import { InteractiveOnly } from '../auth/interactive-only.decorator.js';
import { StepUpService } from '../auth/step-up/step-up.service.js';
import { membershipChangeNeedsStepUp } from './membership-step-up.js';

/**
 * Company-scoped membership endpoints. companyId is in the URL path so
 * the PermissionGuard can resolve `companyIdFrom: 'params.id'`.
 */
@Controller({ path: 'companies/:id/memberships', version: '1' })
export class MembershipsCompanyController {
  constructor(
    private readonly memberships: MembershipsService,
    private readonly stepUp: StepUpService,
  ) {}

  @Get()
  // Reading the roster only requires FULL/READONLY effective access on
  // the company — staff who can see the company can see who else has
  // access. A client user can see the company but not its roster: it holds
  // staff emails, roles and MFA state. Adding/removing members is gated on
  // `membership.manage`.
  @RequirePermission('membership.read', { companyIdFrom: 'params.id' })
  async list(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) companyId: string,
  ) {
    if (user.role === 'CLIENT_USER') {
      throw new ForbiddenException('The member roster is not available to client users');
    }
    return this.memberships.listForCompany(companyId);
  }

  @Post()
  @InteractiveOnly()
  @RequirePermission('membership.manage', { companyIdFrom: 'params.id' })
  async create(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) companyId: string,
    @Body(new ZodBody(createMembershipSchema)) dto: CreateMembershipInput,
    @Req() req: Request,
  ) {
    // A new `allow` / `deny` override changes password access: step-up.
    // Decided in the handler so all 3 membership routes share one rule.
    if (membershipChangeNeedsStepUp(null, dto)) {
      await this.stepUp.assertVerified(user);
    }
    return this.memberships.create(user, companyId, dto, {
      ip: ipOf(req),
      userAgent: uaOf(req),
    });
  }

  @Post('bulk')
  @InteractiveOnly()
  @HttpCode(HttpStatus.OK)
  @RequirePermission('membership.manage', { companyIdFrom: 'params.id' })
  async bulk(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) companyId: string,
    @Body(new ZodBody(bulkCreateMembershipSchema)) dto: BulkCreateMembershipInput,
    @Req() req: Request,
  ) {
    // Same rule as a single create, decided for the whole batch before any
    // row is written.
    if (dto.memberships.some((m) => membershipChangeNeedsStepUp(null, m))) {
      await this.stepUp.assertVerified(user);
    }
    return this.memberships.bulkCreate(user, companyId, dto.memberships, {
      ip: ipOf(req),
      userAgent: uaOf(req),
    });
  }
}

