import {
  Body,
  type CanActivate,
  Controller,
  type ExecutionContext,
  Get,
  HttpCode,
  Injectable,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  archiveRackSchema,
  createRackSchema,
  rackIdSchema,
  rackMutationSchema,
  restoreRackSchema,
  updateRackSchema,
} from '@weavestream/shared';
import type { Request } from 'express';
import type { z } from 'zod';
import { InteractiveOnly } from '../auth/interactive-only.decorator.js';
import { type AuthedUser, CurrentUser } from '../common/current-user.decorator.js';
import { requestMetaOf } from '../common/request-meta.js';
import { ZodBody, ZodParam } from '../common/zod-validation.pipe.js';
import { RequirePermission } from '../rbac/require-permission.decorator.js';
import { RacksService } from './racks.service.js';

/**
 * Racks are internal staff data: they show every device, label and free
 * unit, with no per-row client visibility. Super admins and operators get
 * the full API (their company permission still applies). Contractors get
 * read-only access (GET), for the portal's read-only rack view. Client
 * users are always denied, whatever their membership.
 */
@Injectable()
export class RackStaffGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { user, method } = context
      .switchToHttp()
      .getRequest<Request & { user?: AuthedUser }>();
    if (user?.role === 'SUPER_ADMIN' || user?.role === 'OPERATOR') return true;
    return user?.role === 'CONTRACTOR' && (method === 'GET' || method === 'HEAD');
  }
}

const scope = {
  companyIdFrom: (request: Request) => rackIdSchema.safeParse(request.params.companyId).data,
};
const id = new ZodParam(rackIdSchema);

@InteractiveOnly()
@UseGuards(RackStaffGuard)
@Controller({ path: 'companies/:companyId/racks', version: '1' })
export class RacksController {
  constructor(private readonly racks: RacksService) {}

  @Get()
  @RequirePermission('asset.read', scope)
  list(@CurrentUser() actor: AuthedUser, @Param('companyId', id) companyId: string) {
    return this.racks.list(actor, companyId);
  }

  @Get(':id')
  @RequirePermission('asset.read', scope)
  detail(
    @CurrentUser() actor: AuthedUser,
    @Param('companyId', id) companyId: string,
    @Param('id', id) rackId: string,
  ) {
    return this.racks.detail(actor, companyId, rackId);
  }

  @Post()
  @RequirePermission('asset.write', scope)
  create(
    @CurrentUser() actor: AuthedUser,
    @Param('companyId', id) companyId: string,
    @Body(new ZodBody(createRackSchema)) input: z.infer<typeof createRackSchema>,
    @Req() request: Request,
  ) {
    return this.racks.create(actor, companyId, input, requestMetaOf(request));
  }

  @Patch(':id')
  @RequirePermission('asset.write', scope)
  update(
    @CurrentUser() actor: AuthedUser,
    @Param('companyId', id) companyId: string,
    @Param('id', id) rackId: string,
    @Body(new ZodBody(updateRackSchema)) input: z.infer<typeof updateRackSchema>,
    @Req() request: Request,
  ) {
    return this.racks.update(actor, companyId, rackId, input, requestMetaOf(request));
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('asset.archive', scope)
  archive(
    @CurrentUser() actor: AuthedUser,
    @Param('companyId', id) companyId: string,
    @Param('id', id) rackId: string,
    @Body(new ZodBody(archiveRackSchema)) input: z.infer<typeof archiveRackSchema>,
    @Req() request: Request,
  ) {
    return this.racks.archive(actor, companyId, rackId, input, requestMetaOf(request));
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('asset.archive', scope)
  restore(
    @CurrentUser() actor: AuthedUser,
    @Param('companyId', id) companyId: string,
    @Param('id', id) rackId: string,
    @Body(new ZodBody(restoreRackSchema)) input: z.infer<typeof restoreRackSchema>,
    @Req() request: Request,
  ) {
    return this.racks.restore(actor, companyId, rackId, input, requestMetaOf(request));
  }

  @Post(':id/placements')
  @HttpCode(200)
  @RequirePermission('asset.write', scope)
  mutate(
    @CurrentUser() actor: AuthedUser,
    @Param('companyId', id) companyId: string,
    @Param('id', id) rackId: string,
    @Body(new ZodBody(rackMutationSchema)) input: z.infer<typeof rackMutationSchema>,
    @Req() request: Request,
  ) {
    return this.racks.mutate(actor, companyId, rackId, input, requestMetaOf(request));
  }
}

@InteractiveOnly()
@UseGuards(RackStaffGuard)
@Controller({ path: 'companies/:companyId/assets/:assetId/rack-location', version: '1' })
export class RackLocationController {
  constructor(private readonly racks: RacksService) {}

  @Get()
  @RequirePermission('asset.read', scope)
  location(
    @CurrentUser() actor: AuthedUser,
    @Param('companyId', id) companyId: string,
    @Param('assetId', id) assetId: string,
  ) {
    return this.racks.location(actor, companyId, assetId);
  }
}
