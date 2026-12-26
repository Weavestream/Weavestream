import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  createIntegrationCompanyMappingSchema,
  createIntegrationResourceSchema,
  createIntegrationSchema,
  replaceFieldMappingsSchema,
  triggerSyncSchema,
  updateIntegrationCompanyMappingSchema,
  updateIntegrationResourceSchema,
  updateIntegrationSchema,
  integrationCompletenessQuerySchema,
  integrationGapsQuerySchema,
  type CreateIntegrationCompanyMappingInput,
  type CreateIntegrationInput,
  type CreateIntegrationResourceInput,
  type ReplaceFieldMappingsInput,
  type TriggerSyncInput,
  type IntegrationSyncHoldDto,
  type UpdateIntegrationCompanyMappingInput,
  type UpdateIntegrationInput,
  type UpdateIntegrationResourceInput,
  type IntegrationCompletenessQuery,
  type IntegrationGapsQuery,
  type IntegrationSetupCheck,
} from '@weavestream/shared';
import { Throttle } from '@nestjs/throttler';
import { InteractiveOnly } from '../auth/interactive-only.decorator.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import {
  CurrentUser,
  type AuthedUser,
} from '../common/current-user.decorator.js';
import { RequirePermission } from '../rbac/require-permission.decorator.js';
import { RequireStepUp } from '../auth/step-up/require-step-up.decorator.js';
import { IntegrationsService } from './integrations.service.js';
import { requestMetaOf as meta } from '../common/request-meta.js';
import { IntegrationCompanyMappingService, assertEveryCompany, canWriteEveryCompany } from './company-mapping.service.js';
import { IntegrationSyncService } from './integration-sync.service.js';
import { IntegrationDriverRegistry } from './drivers/integration-driver.registry.js';
import {
  DriverAuthError,
  DriverRateLimitError,
  type IntegrationContext,
} from './drivers/integration-driver.js';
import { EnvService } from '../config/env.service.js';
import { AuditLogService } from '../audit/audit.service.js';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { PermissionService } from '../rbac/permission.service.js';
import { assertCanManageLayouts } from './integration-match-field.controller.js';
import { describeError } from '../common/describe-error.js';
import { withCallbackHostWarning } from './oauth/integration-oauth-app.service.js';

/**
 * Phase 11 — admin integrations API.
 *
 * Top-level resources mounted under `/v1/admin/integrations`:
 *   - GET    /drivers
 *   - GET    /                                                    — list integrations
 *   - POST   /                                                    — create integration
 *   - GET    /:id
 *   - PATCH  /:id
 *   - DELETE /:id
 *   - POST   /:id/test                                            — driver.testConnection
 *   - GET    /:id/source-orgs                                     — driver.listSourceOrgs
 *   - GET    /:id/mappings                                        — list company mappings
 *   - POST   /:id/mappings
 *   - GET    /:id/mappings/:mappingId
 *   - PATCH  /:id/mappings/:mappingId
 *   - DELETE /:id/mappings/:mappingId
 *
 * Phase 11.1 — per-resource configuration:
 *   - GET    /:id/resources                                       — list resources
 *   - POST   /:id/resources                                       — enable a resource
 *   - GET    /:id/resources/:resourceKey
 *   - PATCH  /:id/resources/:resourceKey                          — layout / match keys / enabled
 *   - GET    /:id/resources/:resourceKey/source-fields            — driver.listSourceFields
 *   - GET    /:id/resources/:resourceKey/field-mappings
 *   - PATCH  /:id/resources/:resourceKey/field-mappings           — replace-all per resource
 *   - POST   /:id/sync                                            — trigger manual sync
 *   - GET    /:id/runs
 *   - GET    /:id/runs/:runId
 *
 * Every route is gated by `integration.manage` (SUPER_ADMIN-only) except
 * the run-trigger which uses `sync.trigger` (also SUPER_ADMIN-only).
 */
@Controller({ path: 'admin/integrations', version: '1' })
export class IntegrationsController {
  private readonly logger = new Logger(IntegrationsController.name);

  constructor(
    private readonly integrations: IntegrationsService,
    private readonly mappings: IntegrationCompanyMappingService,
    private readonly sync: IntegrationSyncService,
    private readonly drivers: IntegrationDriverRegistry,
    private readonly env: EnvService,
    private readonly audit: AuditLogService,
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionService,
  ) {}

  // -------------------------------------------------------------------
  // Driver registry
  // -------------------------------------------------------------------

  @Get('drivers')
  @RequirePermission('integration.manage')
  async listDrivers(@CurrentUser() user: AuthedUser) {
    const drivers = this.integrations.listDrivers();
    if (await canWriteEveryCompany(this.prisma, user)) return { drivers };
    // Display only: `bindDomainsCompany` checks the save.
    const readOnly = 'Only someone with full access to every company can change this setting.';
    return {
      drivers: drivers.map((driver) => driver.key === 'cloudflare'
        ? {
            ...driver,
            configFields: driver.configFields.map((f) =>
              f.key === 'autoArchiveExpiredDomains' ? { ...f, disabledReason: readOnly } : f),
          }
        : driver),
    };
  }

  // -------------------------------------------------------------------
  // Integration CRUD
  // -------------------------------------------------------------------

  @Get()
  @RequirePermission('integration.manage')
  list() {
    return this.integrations.list();
  }

  @Post()
  @RequirePermission('integration.manage')
  @RequireStepUp()
  async create(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(createIntegrationSchema)) dto: CreateIntegrationInput,
    @Req() req: Request,
  ) {
    const config = await this.bindDomainsCompany(user, dto.driver, dto.config, undefined);
    return this.integrations.create(user, { ...dto, config: config ?? dto.config }, meta(req));
  }

  @Get(':id')
  @RequirePermission('integration.manage')
  get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.integrations.get(id);
  }

  @Patch(':id')
  @RequirePermission('integration.manage')
  @RequireStepUp()
  async update(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodBody(updateIntegrationSchema)) dto: UpdateIntegrationInput,
    @Req() req: Request,
  ) {
    let readConfig: Record<string, unknown> | undefined;
    if (dto.config) {
      const existing = await this.integrations.get(id);
      dto = {
        ...dto,
        config: await this.bindDomainsCompany(user, existing.driver, dto.config, existing.config),
      };
      // What the user may save depends on the saved config, so the save holds
      // only while that config is unchanged.
      if (existing.driver === 'cloudflare') readConfig = existing.config;
    }
    return this.integrations.update(user, id, dto, meta(req), readConfig);
  }

  /**
   * Cloudflare registrar sync writes domains into the company named by
   * `domainsCompanySlug`, later, from the worker, with no user in context.
   * So the authorisation happens here, when the setting is saved: the saver
   * must be able to manage domains in that company. The resolved id is what
   * the sync uses; any client-supplied `domainsCompanyId` is discarded.
   *
   * Automatic archiving reaches domains in every company, so turning it on,
   * or pointing it at another account or company, takes full access to every
   * company. Someone with less can still save other changes while it is on,
   * and can turn it off.
   */
  private async bindDomainsCompany(
    user: AuthedUser,
    driver: string,
    config: Record<string, unknown> | undefined,
    stored: Record<string, unknown> | undefined,
  ): Promise<Record<string, unknown> | undefined> {
    if (driver !== 'cloudflare' || !config) return config;
    const { domainsCompanyId: _ignored, ...rest } = config;
    const slug = typeof rest.domainsCompanySlug === 'string' ? rest.domainsCompanySlug.trim() : '';
    if (rest.autoArchiveExpiredDomains !== undefined && typeof rest.autoArchiveExpiredDomains !== 'boolean') {
      throw new BadRequestException('Automatic domain archiving must be on or off.');
    }
    if (!slug) {
      delete rest.autoArchiveExpiredDomains;
      return rest;
    }
    // Unchanged binding: keep the id when it was authorised. Re-resolving the
    // slug would block unrelated edits for someone without access to that
    // company, and after a slug rename could silently retarget the sync. The
    // authorisation covered (Cloudflare account → company): a different
    // account is a new binding and is re-checked.
    const boundId =
      stored &&
      typeof stored.domainsCompanyId === 'string' &&
      stored.domainsCompanySlug === slug &&
      stored.accountId === rest.accountId
        ? stored.domainsCompanyId
        : undefined;
    const archivingWasOn = stored?.autoArchiveExpiredDomains === true;
    // A form opened before the setting was turned on does not send it. Only an
    // explicit `false` turns it off, so that save does not end it unnoticed.
    if (archivingWasOn) rest.autoArchiveExpiredDomains ??= true;
    if (
      rest.autoArchiveExpiredDomains &&
      !(boundId && archivingWasOn) &&
      !(await canWriteEveryCompany(this.prisma, user))
    ) {
      throw new ForbiddenException(
        archivingWasOn
          ? 'Automatic domain archiving is on, so only someone with full access to every company can change the Cloudflare account or the company. Ask them to make this change.'
          : 'Only someone with full access to every company can turn on automatic domain archiving.',
      );
    }
    if (boundId) {
      return { ...rest, domainsCompanySlug: slug, domainsCompanyId: boundId };
    }
    const company = await this.prisma.company.findUnique({
      where: { slug },
      select: { id: true, archivedAt: true },
    });
    if (!company || company.archivedAt) {
      throw new BadRequestException(`No active company with slug "${slug}".`);
    }
    const decision = await this.permissions.can(user, 'domain.manage', { companyId: company.id });
    if (!decision.allowed) {
      throw new ForbiddenException('You cannot manage domains in that company.');
    }
    return { ...rest, domainsCompanySlug: slug, domainsCompanyId: company.id };
  }

  @Delete(':id')
  @RequirePermission('integration.manage')
  @RequireStepUp()
  @HttpCode(204)
  async delete(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.integrations.delete(user, id, meta(req));
  }

  // -------------------------------------------------------------------
  // Driver helpers (UI flow)
  // -------------------------------------------------------------------

  @Post(':id/test')
  @RequirePermission('integration.manage')
  async testConnection(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
    @Query('connectionId', new ParseUUIDPipe({ optional: true })) connectionId?: string,
  ) {
    // OAuth drivers test one client tenant: the picked connection, else the only one.
    const ctx = await this.integrations.loadDriverContext(id, connectionId ? { connectionId } : { onlyConnection: true });
    const correlationId = randomUUID();
    const http = this.httpDefaults();
    try {
      const result =
        this.drivers.kindOf(ctx.driver) === 'security'
          ? await this.drivers
              .getSecurity(ctx.driver)
              .testConnection(ctx.config, ctx.secret, http, correlationId)
          : await this.drivers.get(ctx.driver).testConnection({
              config: ctx.config,
              secret: ctx.secret,
              integrationId: ctx.integrationId,
              oauthClient: ctx.oauthClient,
              connectionId: ctx.connectionId,
              credentialVersion: ctx.credentialVersion,
              http,
              correlationId,
            } satisfies IntegrationContext);
      await this.audit.log({
        actorId: user.id,
        action: AUDIT_ACTIONS.integration.testConnection,
        entityType: 'Integration',
        entityId: id,
        ip: meta(req).ip,
        userAgent: meta(req).userAgent,
        before: null,
        after: { ok: true, details: result.details ?? null },
      });
      return result;
    } catch (e) {
      // Unwrap `err.cause` so the real reason (ECONNREFUSED, TLS, DNS,
      // egress block, dispatcher mismatch, …) reaches the logs and the
      // UI toast instead of a bare "fetch failed".
      const message = describeError(e);
      this.logger.error(
        { err: message, integrationId: id, driver: ctx.driver, correlationId },
        'integration test connection failed',
      );
      await this.audit.log({
        actorId: user.id,
        action: AUDIT_ACTIONS.integration.testConnection,
        entityType: 'Integration',
        entityId: id,
        ip: meta(req).ip,
        userAgent: meta(req).userAgent,
        before: null,
        after: { ok: false, error: message.slice(0, 500) },
      });
      if (e instanceof DriverAuthError || e instanceof DriverRateLimitError) {
        throw new BadRequestException(message);
      }
      throw new BadRequestException(`Connection test failed: ${message}`);
    }
  }

  /**
   * Check setup for a connected OAuth integration: the driver probes each
   * provider API once (read-only) and maps failures to setup guide steps.
   * Audited like Test connection; only step ids and the outcome are kept.
   */
  @Post(':id/check')
  @RequirePermission('integration.manage')
  @InteractiveOnly()
  @Throttle({ global: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  async checkSetup(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
    @Query('connectionId', new ParseUUIDPipe({ optional: true })) connectionId?: string,
  ): Promise<IntegrationSetupCheck> {
    // OAuth drivers probe one client tenant: the connection picked on the Connections tab, else the only one.
    const ctx = await this.integrations.loadDriverContext(id, connectionId ? { connectionId } : { onlyConnection: true });
    const driver = this.drivers.get(ctx.driver);
    if (!driver.diagnose) throw new BadRequestException('This integration has no setup check.');
    let diagnosed: IntegrationSetupCheck;
    try {
      diagnosed = await driver.diagnose({
        mode: 'connection',
        ctx: {
          config: ctx.config,
          secret: ctx.secret,
          integrationId: ctx.integrationId,
          oauthClient: ctx.oauthClient,
          connectionId: ctx.connectionId,
          credentialVersion: ctx.credentialVersion,
          http: this.httpDefaults(),
          correlationId: randomUUID(),
        },
      });
    } catch (e) {
      // Same split as testConnection: known driver failures become a failed
      // check (and are audited below); anything else stays a server error.
      if (!(e instanceof DriverAuthError || e instanceof DriverRateLimitError)) throw e;
      diagnosed = {
        ok: false,
        passedStepIds: [],
        failures: [
          {
            stepId: null,
            message:
              e instanceof DriverRateLimitError
                ? 'The provider is rate limiting requests. Try again in a minute.'
                : 'The provider refused the connection. Reconnect the integration and try again.',
          },
        ],
      };
    }
    // OAuth drivers connect through the callback, which needs the session cookie.
    const result = this.drivers.describe(ctx.driver).oauth
      ? withCallbackHostWarning(this.env.values, diagnosed)
      : diagnosed;
    await this.audit.log({
      actorId: user.id,
      action: AUDIT_ACTIONS.integration.setupCheck,
      entityType: 'Integration',
      entityId: id,
      ip: meta(req).ip,
      userAgent: meta(req).userAgent,
      before: null,
      after: {
        ok: result.ok,
        failedStepIds: result.failures.map((f) => f.stepId),
        ...(ctx.connectionId ? { connectionId: ctx.connectionId } : {}),
      },
    });
    return result;
  }

  @Get(':id/source-orgs')
  @RequirePermission('integration.manage')
  async listSourceOrgs(@CurrentUser() user: AuthedUser, @Param('id', new ParseUUIDPipe()) id: string) {
    await assertEveryCompany(this.prisma, user);
    // OAuth drivers: the organizations are the connected client tenants (no provider call).
    const connected = await this.integrations.listConnectedOrgs(id);
    if (connected) return { orgs: connected };
    const ctx = await this.integrations.loadDriverContext(id);
    const driver = this.drivers.get(ctx.driver);
    const integrationCtx: IntegrationContext = {
      config: ctx.config,
      secret: ctx.secret,
      integrationId: ctx.integrationId,
      oauthClient: ctx.oauthClient,
      credentialVersion: ctx.credentialVersion,
      http: this.httpDefaults(),
      correlationId: randomUUID(),
    };
    return { orgs: await driver.listSourceOrgs(integrationCtx) };
  }

  // -------------------------------------------------------------------
  // Company mappings
  // -------------------------------------------------------------------

  @Get(':id/mappings')
  @RequirePermission('integration.manage')
  listMappings(@CurrentUser() user: AuthedUser, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.mappings.list(user, id);
  }

  @Post(':id/mappings')
  @RequirePermission('integration.manage')
  createMapping(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodBody(createIntegrationCompanyMappingSchema))
    dto: CreateIntegrationCompanyMappingInput,
    @Req() req: Request,
  ) {
    return this.mappings.create(user, id, dto, meta(req));
  }

  @Get(':id/mappings/:mappingId')
  @RequirePermission('integration.manage')
  getMapping(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('mappingId', new ParseUUIDPipe()) mappingId: string,
  ) {
    return this.mappings.get(user, id, mappingId);
  }

  @Patch(':id/mappings/:mappingId')
  @RequirePermission('integration.manage')
  updateMapping(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('mappingId', new ParseUUIDPipe()) mappingId: string,
    @Body(new ZodBody(updateIntegrationCompanyMappingSchema))
    dto: UpdateIntegrationCompanyMappingInput,
    @Req() req: Request,
  ) {
    return this.mappings.update(user, id, mappingId, dto, meta(req));
  }

  @Delete(':id/mappings/:mappingId')
  @RequirePermission('integration.manage')
  @HttpCode(204)
  async deleteMapping(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('mappingId', new ParseUUIDPipe()) mappingId: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.mappings.delete(user, id, mappingId, meta(req));
  }

  // -------------------------------------------------------------------
  // Resources (per-(integration, resourceKey) configuration container)
  // -------------------------------------------------------------------

  @Get(':id/resources')
  @RequirePermission('integration.manage')
  listResources(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.integrations.listResources(id);
  }

  @Post(':id/resources')
  @RequirePermission('integration.manage')
  createResource(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodBody(createIntegrationResourceSchema))
    dto: CreateIntegrationResourceInput,
    @Req() req: Request,
  ) {
    return this.integrations.createResource(user, id, dto, meta(req));
  }

  @Get(':id/resources/:resourceKey')
  @RequirePermission('integration.manage')
  getResource(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('resourceKey') resourceKey: string,
  ) {
    return this.integrations.getResource(id, resourceKey);
  }

  @Patch(':id/resources/:resourceKey')
  @RequirePermission('integration.manage')
  updateResource(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('resourceKey') resourceKey: string,
    @Body(new ZodBody(updateIntegrationResourceSchema))
    dto: UpdateIntegrationResourceInput,
    @Req() req: Request,
  ) {
    return this.integrations.updateResource(user, id, resourceKey, dto, meta(req));
  }

  @Post(':id/resources/:resourceKey/destination')
  @RequirePermission('integration.manage')
  async createResourceDestination(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('resourceKey') resourceKey: string,
    @Req() req: Request,
  ) {
    // Creates a global layout and its fields: also needs the layouts create permission.
    await assertCanManageLayouts(this.permissions, user);
    return this.integrations.createResourceDestination(user, id, resourceKey, meta(req));
  }

  @Get(':id/resources/:resourceKey/source-fields')
  @RequirePermission('integration.manage')
  async listResourceSourceFields(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('resourceKey') resourceKey: string,
    @Query('externalOrgId') externalOrgId?: string,
  ) {
    // Multi-resource drivers branch on `resourceKey`, but most still
    // need an `externalOrgId` to probe a real tenant. Fall back to the
    // first existing per-company mapping so the UI doesn't have to
    // pre-pick one.
    const reachable = await this.mappings.list(user, id);
    const resolvedOrgId = externalOrgId ? reachable.find((m) => m.externalOrgId === externalOrgId)?.externalOrgId : reachable[0]?.externalOrgId;
    // Some drivers probe the organization live (a sample of its records), so
    // one not mapped to a company this actor can reach answers as if missing.
    if (externalOrgId && !resolvedOrgId) throw new NotFoundException('Organization mapping not found');
    if (!resolvedOrgId) {
      throw new BadRequestException(
        'No organization mappings exist yet. Map at least one upstream organization to load its source fields.',
      );
    }
    const ctx = await this.integrations.loadDriverContext(id, { externalOrgId: resolvedOrgId });
    const driver = this.drivers.get(ctx.driver);
    const integrationCtx: IntegrationContext & {
      externalOrgId: string;
      resourceKey: string;
    } = {
      config: ctx.config,
      secret: ctx.secret,
      integrationId: ctx.integrationId,
      oauthClient: ctx.oauthClient,
      connectionId: ctx.connectionId,
      credentialVersion: ctx.credentialVersion,
      http: this.httpDefaults(),
      correlationId: randomUUID(),
      externalOrgId: resolvedOrgId,
      resourceKey,
    };
    return { fields: await driver.listSourceFields(integrationCtx) };
  }

  @Get(':id/resources/:resourceKey/field-mappings')
  @RequirePermission('integration.manage')
  listResourceFieldMappings(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('resourceKey') resourceKey: string,
  ) {
    return this.integrations.listFieldMappings(id, resourceKey);
  }

  @Patch(':id/resources/:resourceKey/field-mappings')
  @RequirePermission('integration.manage')
  replaceResourceFieldMappings(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('resourceKey') resourceKey: string,
    @Body(new ZodBody(replaceFieldMappingsSchema))
    dto: ReplaceFieldMappingsInput,
    @Req() req: Request,
  ) {
    return this.integrations.replaceFieldMappings(
      user,
      id,
      resourceKey,
      dto,
      meta(req),
    );
  }

  // -------------------------------------------------------------------
  // Sync triggering & history
  // -------------------------------------------------------------------

  @Post(':id/sync')
  @RequirePermission('sync.trigger')
  async triggerSync(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodBody(triggerSyncSchema)) dto: TriggerSyncInput,
    @Req() req: Request,
  ) {
    if (!dto.acceptSourceChanges) {
      return this.sync.triggerManual(user, id, dto.dryRun, meta(req), dto.mode);
    }
    // Accepting held source changes can archive records a mass-removal hold
    // kept and rebuilds the field baseline, so it is an integration
    // configuration decision: check `integration.manage` here, on top of
    // the route's `sync.trigger`, instead of relying on the two sharing a
    // capability today.
    const decision = await this.permissions.can(user, 'integration.manage');
    if (!decision.allowed) {
      throw new ForbiddenException('Accepting source changes requires permission to configure integrations.');
    }
    if (dto.dryRun) {
      throw new BadRequestException('A dry run cannot accept source changes.');
    }
    // Held removals are archived only by the stale sweep, which runs on a
    // full traversal, so an accepting run is always a full run.
    return this.sync.triggerManual(user, id, false, meta(req), 'full', { acceptSourceChanges: true });
  }

  @Get(':id/holds')
  @RequirePermission('integration.manage')
  async listHolds(@Param('id', new ParseUUIDPipe()) id: string): Promise<IntegrationSyncHoldDto[]> {
    const holds = await this.sync.listHolds(id);
    return holds.map(({ heldCount: _heldCount, ...hold }) => hold);
  }

  @Get(':id/runs')
  @RequirePermission('integration.manage')
  listRuns(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.sync.listRuns(id);
  }

  @Get(':id/runs/:runId')
  @RequirePermission('integration.manage')
  getRun(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('runId', new ParseUUIDPipe()) runId: string,
  ) {
    return this.sync.getRun(id, runId);
  }

  @Get(':id/completeness')
  @RequirePermission('integration.manage')
  getCompleteness(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query(new ZodBody(integrationCompletenessQuerySchema)) query: IntegrationCompletenessQuery,
  ) {
    return this.integrations.getReconstructionCompleteness(id, query);
  }

  @Get(':id/gaps')
  @RequirePermission('integration.manage')
  listGaps(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query(new ZodBody(integrationGapsQuerySchema)) query: IntegrationGapsQuery,
  ) {
    return this.integrations.listReconstructionGaps(id, query);
  }

  // -------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------

  private httpDefaults() {
    return {
      timeoutMs: this.env.values.INTEGRATION_HTTP_TIMEOUT_MS,
      maxRetries: this.env.values.INTEGRATION_HTTP_MAX_RETRIES,
      backoffMs: this.env.values.INTEGRATION_HTTP_BACKOFF_MS,
    };
  }
}
