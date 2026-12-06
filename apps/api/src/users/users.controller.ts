import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  createUserSchema,
  updateUserSchema,
  UserRoleValues,
  type CreateUserInput,
  type UpdateMembershipInput,
  type UpdateUserInput,
  type UserRole,
} from '@weavestream/shared';
import { UsersService } from './users.service.js';
import { CurrentUser, type AuthedUser } from '../common/current-user.decorator.js';
import { RequirePermission } from '../rbac/require-permission.decorator.js';
import { RequireStepUp } from '../auth/step-up/require-step-up.decorator.js';
import { membershipChangeNeedsStepUp } from '../memberships/membership-step-up.js';
import { InteractiveOnly } from '../auth/interactive-only.decorator.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import {
  ipOf,
  userAgentOf as uaOf,
} from '../common/request-meta.js';

@Controller({ path: 'users', version: '1' })
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  @RequirePermission('user.manage')
  async list(
    @Query('q') q?: string,
    @Query('role') role?: string,
    @Query('isActive') isActive?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.users.list({
      q,
      role: role && (UserRoleValues as readonly string[]).includes(role)
        ? (role as UserRole)
        : undefined,
      isActive: isActive === undefined ? undefined : isActive === 'true',
      limit: limit ? parseInt(limit, 10) : undefined,
      cursor,
    });
  }

  @Get(':id')
  @RequirePermission('user.manage')
  async get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.users.get(id);
  }

  @Post()
  @InteractiveOnly()
  @RequirePermission('user.manage')
  // Step-up when creating a privileged account (admin/operator, any
  // platform capability, or non-NONE global access), and for a membership
  // under the same rule as a single membership create. Raw body — guards
  // run before the Zod pipe, so optional-chain and compare explicitly.
  @RequireStepUp({
    when: (req) => {
      const b = (req.body ?? {}) as {
        role?: unknown;
        platformCapabilities?: unknown;
        globalAccess?: unknown;
        membership?: UpdateMembershipInput | null;
      };
      return (
        b.role === 'SUPER_ADMIN' ||
        b.role === 'OPERATOR' ||
        (Array.isArray(b.platformCapabilities) &&
          b.platformCapabilities.length > 0) ||
        (typeof b.globalAccess === 'string' && b.globalAccess !== 'NONE') ||
        (b.membership != null && membershipChangeNeedsStepUp(null, b.membership))
      );
    },
  })
  async create(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(createUserSchema)) dto: CreateUserInput,
    @Req() req: Request,
  ) {
    return this.users.create(user, dto, {
      ip: ipOf(req),
      userAgent: uaOf(req),
    });
  }

  @Patch(':id')
  @InteractiveOnly()
  @RequirePermission('user.manage')
  // Step-up only on a privilege change — a plain name/timezone edit
  // does not challenge. Raw body (guards run before the Zod pipe).
  @RequireStepUp({
    when: (req) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      return (
        'role' in b ||
        'isActive' in b ||
        'globalAccess' in b ||
        'platformCapabilities' in b
      );
    },
  })
  async update(
    @CurrentUser() actor: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodBody(updateUserSchema)) dto: UpdateUserInput,
    @Req() req: Request,
  ) {
    return this.users.update(actor, id, dto, { ip: ipOf(req), userAgent: uaOf(req) });
  }

  @Delete(':id')
  @InteractiveOnly()
  @HttpCode(HttpStatus.OK)
  @RequirePermission('user.manage')
  @RequireStepUp()
  async deactivate(
    @CurrentUser() actor: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ) {
    return this.users.deactivate(actor, id, { ip: ipOf(req), userAgent: uaOf(req) });
  }

  @Post(':id/invite')
  @InteractiveOnly()
  @HttpCode(HttpStatus.OK)
  @RequirePermission('user.manage')
  // The response carries a setup link that sets a new password and clears
  // MFA, so it needs a fresh second factor like the other takeover routes.
  @RequireStepUp()
  async reissueInvite(
    @CurrentUser() actor: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ) {
    return this.users.reissueInvite(actor, id, { ip: ipOf(req), userAgent: uaOf(req) });
  }

  @Post(':id/reset-mfa')
  @InteractiveOnly()
  @HttpCode(HttpStatus.OK)
  @RequirePermission('user.manage')
  @RequireStepUp()
  async resetMfa(
    @CurrentUser() actor: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ) {
    return this.users.resetMfa(actor, id, { ip: ipOf(req), userAgent: uaOf(req) });
  }
}

