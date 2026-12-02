import { Body, Controller, ForbiddenException, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import {
  bulkCreateMappingsSchema,
  createCompaniesFromSourceSchema,
  integrationResolveQuerySchema,
  type BulkCreateMappingsInput,
  type CreateCompaniesFromSourceInput,
  type IntegrationResolveQuery,
} from '@weavestream/shared';
import { CurrentUser, type AuthedUser } from '../common/current-user.decorator.js';
import { AuthedOnly, RequirePermission } from '../rbac/require-permission.decorator.js';
import { RequireStepUp } from '../auth/step-up/require-step-up.decorator.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { requestMetaOf as meta } from '../common/request-meta.js';
import { PermissionService } from '../rbac/permission.service.js';
import { IntegrationCompanyMatchingService } from './company-matching.service.js';
import { IntegrationResolveService } from './integration-resolve.service.js';

/**
 * Organizations tab: company match suggestions and the bulk actions that
 * accept them. Gated by `integration.manage`; creating companies also
 * needs `company.manage`, checked here at the entry point.
 */
@Controller({ path: 'admin/integrations', version: '1' })
export class IntegrationCompanyMatchingController {
  constructor(
    private readonly matching: IntegrationCompanyMatchingService,
    private readonly permissions: PermissionService,
  ) {}

  @Get(':id/mapping-suggestions')
  @RequirePermission('integration.manage')
  @Throttle({ global: { limit: 10, ttl: 60_000 } })
  suggest(@CurrentUser() user: AuthedUser, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.matching.suggest(user, id);
  }

  @Post(':id/mappings/bulk')
  @RequirePermission('integration.manage')
  @Throttle({ global: { limit: 30, ttl: 60_000 } })
  @HttpCode(200)
  bulkCreate(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodBody(bulkCreateMappingsSchema)) dto: BulkCreateMappingsInput,
    @Req() req: Request,
  ) {
    return this.matching.bulkCreate(user, id, dto, meta(req));
  }

  @Post(':id/companies-from-source')
  @RequirePermission('integration.manage')
  @RequireStepUp()
  @Throttle({ global: { limit: 30, ttl: 60_000 } })
  @HttpCode(200)
  async createFromSource(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodBody(createCompaniesFromSourceSchema)) dto: CreateCompaniesFromSourceInput,
    @Req() req: Request,
  ) {
    const decision = await this.permissions.can(user, 'company.manage');
    if (!decision.allowed) throw new ForbiddenException('Creating companies requires permission to manage companies.');
    return this.matching.createFromSource(user, id, dto, meta(req));
  }
}

/**
 * `GET /integrations/resolve`: a source record id (a Halo client or user)
 * to the Weavestream page behind it, for the signed-in user only. Unknown
 * and forbidden give the same 404 (see IntegrationResolveService).
 */
@Controller({ path: 'integrations/resolve', version: '1' })
export class IntegrationResolveController {
  constructor(private readonly resolver: IntegrationResolveService) {}

  @Get()
  @AuthedOnly()
  @Throttle({ global: { limit: 60, ttl: 60_000 } })
  resolve(
    @CurrentUser() user: AuthedUser,
    @Query(new ZodBody(integrationResolveQuerySchema)) query: IntegrationResolveQuery,
  ) {
    return this.resolver.resolve(user, query);
  }
}
