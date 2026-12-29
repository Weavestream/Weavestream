import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  domainOf,
  normalizeCompanyName,
  suggestMatches,
  type BulkCreateMappingsInput,
  type BulkMappingResultDto,
  type CompanyMatchSuggestionDto,
  type CompanyMatchSuggestionsDto,
  type CreateCompaniesFromSourceInput,
  type SourceOrgDto,
} from '@weavestream/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditLogService } from '../audit/audit.service.js';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import { EnvService } from '../config/env.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { runInCompanyScope } from '../prisma/company-scope.js';
import { containsSensitiveMaterial } from './sensitive-material.js';
import { describeError } from '../common/describe-error.js';
import { IntegrationsService } from './integrations.service.js';
import { IntegrationDriverRegistry } from './drivers/integration-driver.registry.js';
import {
  DriverAuthError,
  DriverRateLimitError,
  DriverResourceUnavailableError,
  type CompanyProfileFacts,
  type IntegrationContext,
  type IntegrationDriver,
} from './drivers/integration-driver.js';
import { IntegrationCompanyMappingService, MappingNotExclusiveError, assertEveryCompany } from './company-mapping.service.js';
import {
  IntegrationCompanyProfileService,
  PROFILE_FILL_COLUMNS,
  profileChecksum,
  profileValue,
} from './company-profile-fill.service.js';

interface AuditMeta {
  ip: string;
  userAgent: string;
}

/**
 * Shared mailbox providers: an email domain here says nothing about which
 * company a person works for, so it never suggests a match.
 */
const FREE_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'hotmail.co.uk', 'live.com', 'live.co.uk', 'msn.com',
  'yahoo.com', 'yahoo.co.uk', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'protonmail.com', 'proton.me', 'gmx.com',
  'gmx.net', 'mail.com', 'zoho.com', 'btinternet.com', 'sky.com', 'virginmedia.com', 'talktalk.net',
]);

export interface CandidateCompany {
  id: string;
  name: string;
  website: string | null;
  monitoredDomains: Array<{ hostname: string }>;
}

/** One reason for every refused row: it must not tell which companies or mappings exist. */
export const NOT_MAPPED_REASON = 'Could not be mapped. Reload the suggestions and try again.';

/** The operator reviews it: the company already holds another organization of this integration. */
const NOW_MATCHED_REASON = 'A Weavestream company now matches this organization. Reload the suggestions to review it.';
const NOT_EXCLUSIVE_REASON = 'Not an exact match any more (the company was renamed, or mapped or matched elsewhere, meanwhile). Reload the suggestions to review it.';

const NOT_CREATED_REASON = 'It could not be created. Try it again; if it fails again, check the API log.';
const RATE_LIMITED_REASON = 'Not tried: the source is rate limiting requests. Wait a minute, then try again.';

/** Suggestions show a new source organization within a minute. */
const SUGGEST_MAX_AGE_MS = 60_000;
/** A series of accept or create requests reads the list once; one it does not know is refused, never guessed. */
const WRITE_MAX_AGE_MS = 10 * 60_000;

type SourceCache<T> = Map<string, { readAt: number | null; value: Promise<T> }>;

function cacheKey(integrationId: string, ctx: IntegrationContext): string {
  return `${integrationId}\0${ctx.credentialVersion ?? ''}\0${JSON.stringify(ctx.config)}`;
}

/** One read at a time per key; a finished read serves callers until it is older than they accept. */
function cached<T>(cache: SourceCache<T>, key: string, maxAgeMs: number, read: () => Promise<T>): Promise<T> {
  const now = Date.now();
  for (const [k, e] of cache) if (e.readAt !== null && now - e.readAt >= WRITE_MAX_AGE_MS) cache.delete(k);
  const hit = cache.get(key);
  if (hit && (hit.readAt === null || now - hit.readAt < maxAgeMs)) return hit.value;
  const entry: { readAt: number | null; value: Promise<T> } = { readAt: null, value: read() };
  cache.set(key, entry);
  entry.value.then(
    () => { entry.readAt = Date.now(); },
    () => { if (cache.get(key) === entry) cache.delete(key); },
  );
  return entry.value;
}

/** A known source failure as the operator may read it (driver errors carry fixed text); anything else unchanged. */
function sourceFailure(e: unknown): unknown {
  if (e instanceof DriverRateLimitError) return new HttpException('The source is rate limiting requests. Wait a minute, then try again.', 429);
  if (e instanceof DriverAuthError || e instanceof DriverResourceUnavailableError) return new BadRequestException(e.message);
  return e;
}

interface SourceFacts {
  orgs: SourceOrgDto[];
  domains: Map<string, string[]> | null;
}

/**
 * Company match suggestions for an integration's Organizations tab, and
 * the bulk actions that accept them. Any driver that opts in
 * (`capabilities.matchSuggestions`) gets the name tier; one that also reports email
 * domains (`listSourceOrgDomains`) gets the domain tier.
 *
 * Only for an actor with full access to every company (`assertEveryCompany`): the
 * source's organizations are other customers until they are mapped. A source
 * org id is accepted only when the driver lists it for this integration:
 * knowing an id is not access.
 *
 * No `exact` tier: Weavestream stores no external id on a company, so
 * there is no recorded id to match on.
 */
@Injectable()
export class IntegrationCompanyMatchingService {
  private readonly logger = new Logger(IntegrationCompanyMatchingService.name);
  // ponytail: per process. Two API instances may each read the source once.
  private readonly factsCache: SourceCache<SourceFacts> = new Map();
  private readonly orgsCache: SourceCache<SourceOrgDto[]> = new Map();

  constructor(
    private readonly prisma: PrismaService,
    private readonly integrations: IntegrationsService,
    private readonly drivers: IntegrationDriverRegistry,
    private readonly mappings: IntegrationCompanyMappingService,
    private readonly profile: IntegrationCompanyProfileService,
    private readonly audit: AuditLogService,
    private readonly env: EnvService,
  ) {}

  async suggest(actor: AuthedUser, integrationId: string): Promise<CompanyMatchSuggestionsDto> {
    await assertEveryCompany(this.prisma, actor, 'write');
    const { driver, ctx } = await this.context(integrationId);
    const { orgs, domains } = await this.sourceFacts(integrationId, driver, ctx);
    // Never cached: what is mapped, and which companies exist.
    const { orgIds: mapped, companyIds: occupied } = await this.mappingsOf(integrationId);
    const companies = await this.candidateCompanies();
    return buildSuggestions(orgs.filter((o) => !mapped.has(o.externalId)), companies, domains, occupied);
  }

  /**
   * The source's organizations and email domains. One read at a time per
   * integration (a second request waits for the first), kept for a short
   * while; the key changes with the credentials and the configuration. A
   * failed read is not kept. Holds nothing that depends on the actor.
   */
  private sourceFacts(integrationId: string, driver: IntegrationDriver, ctx: IntegrationContext): Promise<SourceFacts> {
    return cached(this.factsCache, cacheKey(integrationId, ctx), SUGGEST_MAX_AGE_MS, () => this.readSource(integrationId, driver, ctx));
  }

  /**
   * The suggestions as `suggest` would make them now: every unmapped
   * organization (a shared top-level name stays shared), today's companies
   * and mappings, and the email domains when `domains` is given.
   */
  private async todaysSuggestions(
    orgs: ReadonlyMap<string, SourceOrgDto>,
    mapped: ReadonlySet<string>,
    occupied: ReadonlySet<string>,
    domains: Map<string, string[]> | null,
  ): Promise<CompanyMatchSuggestionsDto> {
    return buildSuggestions([...orgs.values()].filter((o) => !mapped.has(o.externalId)), await this.candidateCompanies(), domains, occupied);
  }

  /** The source's organizations. A series of writes shares one read (`WRITE_MAX_AGE_MS`). */
  private sourceOrgs(integrationId: string, driver: IntegrationDriver, ctx: IntegrationContext, maxAgeMs: number): Promise<SourceOrgDto[]> {
    return cached(this.orgsCache, cacheKey(integrationId, ctx), maxAgeMs, async () => {
      try {
        return await driver.listSourceOrgs(ctx);
      } catch (e) {
        throw sourceFailure(e);
      }
    });
  }

  private async readSource(integrationId: string, driver: IntegrationDriver, ctx: IntegrationContext): Promise<SourceFacts> {
    const orgs = await this.sourceOrgs(integrationId, driver, ctx, SUGGEST_MAX_AGE_MS);
    if (!driver.listSourceOrgDomains) return { orgs, domains: null };
    try {
      // Null when the source is larger than the driver's cap: names only.
      return { orgs, domains: await driver.listSourceOrgDomains(ctx) };
    } catch (e) {
      if (e instanceof DriverRateLimitError) throw sourceFailure(e);
      // Optional tier: the name tier still answers. Name only, no detail.
      this.logger.warn(`Domain tier skipped for integration ${integrationId}: ${e instanceof Error ? e.name : 'error'}`);
      return { orgs, domains: null };
    }
  }

  async bulkCreate(actor: AuthedUser, integrationId: string, input: BulkCreateMappingsInput, meta: AuditMeta): Promise<BulkMappingResultDto> {
    await assertEveryCompany(this.prisma, actor, 'write');
    const { driver, ctx } = await this.context(integrationId);
    const orgs = new Map((await this.sourceOrgs(integrationId, driver, ctx, WRITE_MAX_AGE_MS)).map((o) => [o.externalId, o]));
    // Read now, not when the suggestions were shown: an exact match is
    // refused once its company holds another organization.
    const { orgIds: mapped, companyIds: occupied } = await this.mappingsOf(integrationId);
    const allowed = await this.activeCompanies(input.mappings.map((m) => m.companyId));
    // An exact match is decided again from today's names: a company renamed,
    // or a second company of the same name added, since the suggestions were
    // shown makes it a match to review.
    const exact = input.mappings.some((m) => m.exclusive === true)
      // Exact is the name tier only: no domains needed.
      ? exactPairs(await this.todaysSuggestions(orgs, mapped, occupied, null))
      : new Set<string>();
    const result: BulkMappingResultDto = { created: 0, createdOrgIds: [], skipped: [] };
    for (const row of input.mappings) {
      const org = orgs.get(row.externalOrgId);
      if (!org) { result.skipped.push({ externalOrgId: row.externalOrgId, reason: NOT_MAPPED_REASON }); continue; }
      if (mapped.has(row.externalOrgId)) { result.skipped.push({ externalOrgId: row.externalOrgId, reason: NOT_MAPPED_REASON }); continue; }
      if (!allowed.has(row.companyId)) { result.skipped.push({ externalOrgId: row.externalOrgId, reason: NOT_MAPPED_REASON }); continue; }
      if (row.exclusive === true && (occupied.has(row.companyId) || !exact.has(`${row.externalOrgId}:${row.companyId}`))) {
        result.skipped.push({ externalOrgId: row.externalOrgId, reason: NOT_EXCLUSIVE_REASON });
        continue;
      }
      try {
        await this.mappings.create(
          actor, integrationId,
          { companyId: row.companyId, externalOrgId: org.externalId, externalOrgName: org.name, enabled: true, filter: {} },
          meta,
          { exclusive: row.exclusive === true },
        );
      } catch (e) {
        // Conflict: mapped by someone else since the list was read (the org,
        // or for an exact match the company). Anything else fails this row
        // only; the ones before it stay reported.
        if (!(e instanceof ConflictException)) this.logger.error(`Mapping not created for integration ${integrationId}: ${e instanceof Error ? e.name : 'error'}`);
        result.skipped.push({ externalOrgId: row.externalOrgId, reason: e instanceof MappingNotExclusiveError ? NOT_EXCLUSIVE_REASON : NOT_MAPPED_REASON });
        continue;
      }
      mapped.add(row.externalOrgId);
      occupied.add(row.companyId);
      result.created += 1;
      result.createdOrgIds.push(row.externalOrgId);
    }
    // A summary only: every mapping above committed with its own audit row,
    // so a failure here must not report those mappings as unsaved.
    try {
      await this.audit.log({
        actorId: actor.id,
        action: AUDIT_ACTIONS.integration.companyMappingBulkCreate,
        entityType: 'Integration',
        entityId: integrationId,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        after: { requested: input.mappings.length, created: result.created, skipped: result.skipped.length },
      });
    } catch (e) {
      this.logger.error(`Bulk mapping summary not audited for integration ${integrationId}: ${describeError(e)}`);
    }
    return result;
  }

  /**
   * One new company per source org, mapped to it, after the operator
   * confirmed (`confirm: true`, checked by the schema). The caller has
   * already checked `company.manage`. The profile facts the driver reports
   * fill the new company, and are recorded as written by the mapping, so
   * turning the fill on later keeps following them; the fill itself stays
   * off until the operator turns it on.
   */
  async createFromSource(actor: AuthedUser, integrationId: string, input: CreateCompaniesFromSourceInput, meta: AuditMeta): Promise<BulkMappingResultDto> {
    await assertEveryCompany(this.prisma, actor, 'write');
    const { driver, ctx } = await this.context(integrationId);
    const orgs = new Map((await this.sourceOrgs(integrationId, driver, ctx, WRITE_MAX_AGE_MS)).map((o) => [o.externalId, o]));
    const { orgIds: mapped, companyIds: occupied } = await this.mappingsOf(integrationId);
    // "No matching company" is decided again from today's companies, by the
    // rules of the suggestions: one created or renamed since they loaded is
    // reviewed, not duplicated. Names created by this request count too.
    // The same domain evidence as the suggestions: one read shared by a
    // series of requests, made here when this process has none.
    const { domains } = await cached(this.factsCache, cacheKey(integrationId, ctx), WRITE_MAX_AGE_MS, () => this.readSource(integrationId, driver, ctx));
    const nowMatched = new Set((await this.todaysSuggestions(orgs, mapped, occupied, domains)).suggestions.map((s) => s.externalOrgId));
    const createdNames = new Set<string>();
    const result: BulkMappingResultDto = { created: 0, createdOrgIds: [], skipped: [] };
    for (const [index, externalOrgId] of input.externalOrgIds.entries()) {
      const org = orgs.get(externalOrgId);
      if (!org) { result.skipped.push({ externalOrgId, reason: NOT_MAPPED_REASON }); continue; }
      if (mapped.has(externalOrgId)) { result.skipped.push({ externalOrgId, reason: NOT_MAPPED_REASON }); continue; }
      const folded = normalizeCompanyName(org.name);
      if (nowMatched.has(externalOrgId) || (folded && createdNames.has(folded))) {
        result.skipped.push({ externalOrgId, reason: NOW_MATCHED_REASON });
        continue;
      }
      let facts: CompanyProfileFacts | null = null;
      if (driver.fetchCompanyProfile && this.profile.supports(driver.key)) {
        try {
          facts = await driver.fetchCompanyProfile(ctx, externalOrgId);
        } catch (e) {
          if (e instanceof DriverRateLimitError) {
            // Stop here, and say what was not tried.
            for (const id of input.externalOrgIds.slice(index)) result.skipped.push({ externalOrgId: id, reason: RATE_LIMITED_REASON });
            break;
          }
          // The company is still created, by name only.
          this.logger.warn(`Company profile not read for integration ${integrationId}: ${e instanceof Error ? e.name : 'error'}`);
        }
      }
      const profile: Record<string, string> = {};
      const checksums: Record<string, string> = {};
      for (const column of PROFILE_FILL_COLUMNS) {
        const value = profileValue(column, facts?.[column]);
        if (value) {
          profile[column] = value;
          checksums[column] = profileChecksum(value);
        }
      }
      // A name that looks like a credential is never stored as a company name.
      const sourceName = org.name.trim().slice(0, 120);
      const name = sourceName && !containsSensitiveMaterial(sourceName) ? sourceName : `Organization ${externalOrgId}`;
      // Company and mapping together: a mapping conflict leaves no company.
      // The actor has no membership on a company that does not exist yet, so
      // the transaction runs in the new company's scope.
      const companyId = randomUUID();
      const create = () => runInCompanyScope([companyId], () => this.prisma.$transaction(async (tx) => {
        const slug = await uniqueSlug(tx, name, externalOrgId);
        const row = await tx.company.create({ data: { id: companyId, name, slug, type: 'CLIENT', createdBy: actor.id, ...profile }, select: { id: true, name: true, slug: true } });
        await this.audit.logWithClient(tx, {
          actorId: actor.id,
          action: AUDIT_ACTIONS.company.create,
          entityType: 'Company',
          entityId: row.id,
          companyId: row.id,
          ip: meta.ip,
          userAgent: meta.userAgent,
          before: null,
          after: { name: row.name, slug: row.slug, type: 'CLIENT', ...profile },
        });
        await this.audit.logWithClient(tx, {
          actorId: actor.id,
          action: AUDIT_ACTIONS.integration.companyCreatedFromSource,
          entityType: 'Company',
          entityId: row.id,
          companyId: row.id,
          ip: meta.ip,
          userAgent: meta.userAgent,
          before: null,
          after: { integrationId, externalOrgId, filledFields: Object.keys(profile) },
        });
        const mapping = await tx.integrationCompanyMapping.create({
          data: {
            integrationId,
            companyId: row.id,
            externalOrgId,
            externalOrgName: org.name,
            enabled: true,
            filter: {},
            profileFillChecksums: checksums as Prisma.InputJsonValue,
            createdBy: actor.id,
          },
        });
        await this.audit.logWithClient(tx, {
          actorId: actor.id,
          action: AUDIT_ACTIONS.integration.companyMappingCreate,
          entityType: 'IntegrationCompanyMapping',
          entityId: mapping.id,
          companyId: row.id,
          ip: meta.ip,
          userAgent: meta.userAgent,
          before: null,
          after: { integrationId, externalOrgId, enabled: true },
        });
      }));
      try {
        await create();
      } catch (e) {
        // P2002: mapped (or the slug taken) by someone else since the list was
        // read. Anything else fails this organization only; its transaction
        // rolled back, and the ones before it stay reported. Name only, no detail.
        const raced = e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
        if (!raced) this.logger.error(`Company not created from integration ${integrationId}: ${e instanceof Error ? e.name : 'error'}`);
        result.skipped.push({ externalOrgId, reason: raced ? NOT_MAPPED_REASON : NOT_CREATED_REASON });
        continue;
      }
      mapped.add(externalOrgId);
      if (folded) createdNames.add(folded);
      result.created += 1;
      result.createdOrgIds.push(externalOrgId);
    }
    return result;
  }

  // -------------------------------------------------------------------

  private async context(integrationId: string): Promise<{ driver: IntegrationDriver; ctx: IntegrationContext }> {
    const integration = await this.prisma.integration.findUnique({ where: { id: integrationId }, select: { id: true, driver: true } });
    if (!integration) throw new NotFoundException(`Integration ${integrationId} not found`);
    if (this.drivers.kindOf(integration.driver) !== 'pull') throw new BadRequestException('This integration has no organizations to match.');
    const driver = this.drivers.get(integration.driver);
    const { listSourceOrgs, matchSuggestions } = driver.descriptor.capabilities;
    if (!listSourceOrgs || !matchSuggestions) throw new BadRequestException('This integration does not offer match suggestions.');
    const loaded = await this.integrations.loadDriverContext(integrationId);
    return {
      driver,
      ctx: {
        config: loaded.config,
        secret: loaded.secret,
        integrationId: loaded.integrationId,
        oauthClient: loaded.oauthClient,
        credentialVersion: loaded.credentialVersion,
        http: {
          timeoutMs: this.env.values.INTEGRATION_HTTP_TIMEOUT_MS,
          maxRetries: this.env.values.INTEGRATION_HTTP_MAX_RETRIES,
          backoffMs: this.env.values.INTEGRATION_HTTP_BACKOFF_MS,
        },
        correlationId: randomUUID(),
      },
    };
  }

  /**
   * Every mapping of this integration (the caller sees every company),
   * whichever company: the org ids, to say "already mapped", and the
   * companies that already hold one.
   */
  private async mappingsOf(integrationId: string): Promise<{ orgIds: Set<string>; companyIds: Set<string> }> {
    const companies = await this.prisma.company.findMany({ where: { integrationMappings: { some: { integrationId } } }, select: { id: true } });
    const companyIds = new Set(companies.map((c) => c.id));
    if (companyIds.size === 0) return { orgIds: new Set(), companyIds };
    const ids = [...companyIds];
    const rows = await runInCompanyScope(ids, () =>
      this.prisma.integrationCompanyMapping.findMany({ where: { integrationId, companyId: { in: ids } }, select: { externalOrgId: true } }));
    return { orgIds: new Set(rows.map((r) => r.externalOrgId)), companyIds };
  }

  /** Active companies; the caller sees every company (`assertEveryCompany`). */
  private candidateCompanies(): Promise<CandidateCompany[]> {
    return this.prisma.company.findMany({
      where: { archivedAt: null },
      select: { id: true, name: true, website: true, monitoredDomains: { where: { archivedAt: null }, select: { hostname: true } } },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  private async activeCompanies(ids: string[]): Promise<Set<string>> {
    const rows = await this.prisma.company.findMany({ where: { id: { in: ids }, archivedAt: null }, select: { id: true } });
    return new Set(rows.map((r) => r.id));
  }
}

/** The suggestion tiers over already-scoped companies. Pure, for the spec. */
export function buildSuggestions(
  orgs: SourceOrgDto[],
  companies: CandidateCompany[],
  domains: Map<string, string[]> | null,
  /** Companies this integration already maps another organization to. */
  occupied: ReadonlySet<string> = new Set(),
): CompanyMatchSuggestionsDto {
  const byName = new Map<string, CandidateCompany[]>();
  const byDomain = new Map<string, CandidateCompany[]>();
  const add = <K>(map: Map<K, CandidateCompany[]>, key: K, company: CandidateCompany) => {
    const list = map.get(key) ?? [];
    if (!list.includes(company)) list.push(company);
    map.set(key, list);
  };
  for (const company of companies) {
    const folded = normalizeCompanyName(company.name);
    if (folded) add(byName, folded, company);
    const hosts = [company.website, ...company.monitoredDomains.map((d) => d.hostname)]
      .map((v) => (v ? domainOf(v) : null))
      .filter((h): h is string => !!h && !FREE_MAIL_DOMAINS.has(h));
    for (const host of hosts) add(byDomain, host, company);
  }

  // A top-level name several organizations share is a grouping, not an
  // identity: it would suggest one company for all of them.
  const aliasUse = new Map<string, number>();
  for (const org of orgs) {
    for (const alias of new Set((org.aliases ?? []).map(normalizeCompanyName))) aliasUse.set(alias, (aliasUse.get(alias) ?? 0) + 1);
  }
  const suggestions: CompanyMatchSuggestionDto[] = [];
  const unmatched: CompanyMatchSuggestionsDto['unmatched'] = [];
  const fuzzyCandidates = companies.map((c) => ({ id: c.id, name: c.name }));
  for (const org of orgs) {
    const push = (hits: CandidateCompany[], reason: string, review: boolean) => {
      for (const company of hits) {
        suggestions.push({
          externalOrgId: org.externalId,
          externalOrgName: org.name,
          companyId: company.id,
          companyName: company.name,
          tier: 'name',
          reason,
          ambiguous: review || hits.length > 1,
        });
      }
    };
    const own = byName.get(normalizeCompanyName(org.name)) ?? [];
    if (own.length > 0) { push(own, 'Name matches', false); continue; }
    const alias = (org.aliases ?? []).map(normalizeCompanyName).filter((a) => aliasUse.get(a) === 1).map((a) => byName.get(a) ?? []).find((hits) => hits.length > 0);
    if (alias) { push(alias, 'Top-level name matches', true); continue; }
    const overlap = new Map<string, string>();
    for (const domain of domains?.get(org.externalId) ?? []) {
      if (FREE_MAIL_DOMAINS.has(domain)) continue;
      for (const company of byDomain.get(domain) ?? []) if (!overlap.has(company.id)) overlap.set(company.id, domain);
    }
    if (overlap.size > 0) {
      const hits = companies.filter((c) => overlap.has(c.id));
      for (const company of hits) {
        suggestions.push({
          externalOrgId: org.externalId,
          externalOrgName: org.name,
          companyId: company.id,
          companyName: company.name,
          tier: 'domain',
          reason: `Email domain ${overlap.get(company.id)}`,
          ambiguous: hits.length > 1,
        });
      }
      continue;
    }
    // Last resort, only when no name, alias or domain matched: a close name.
    // A tie is listed for the operator to pick, never picked here.
    const fuzzy = suggestMatches(org.name, fuzzyCandidates);
    if (fuzzy.status === 'match') {
      suggestions.push({
        externalOrgId: org.externalId,
        externalOrgName: org.name,
        companyId: fuzzy.candidate.id,
        companyName: fuzzy.candidate.name,
        tier: 'fuzzy',
        reason: 'Similar name',
        ambiguous: false,
        score: fuzzy.score,
      });
      continue;
    }
    if (fuzzy.status === 'tie') {
      for (const c of fuzzy.candidates) {
        suggestions.push({
          externalOrgId: org.externalId,
          externalOrgName: org.name,
          companyId: c.id,
          companyName: c.name,
          tier: 'fuzzy',
          reason: 'Similar name',
          ambiguous: true,
          score: c.score,
        });
      }
      continue;
    }
    unmatched.push({ externalOrgId: org.externalId, name: org.name });
  }
  // Two organizations for one company: at most one of them is it. A
  // company already mapped to another organization counts as one of them.
  const perCompany = new Map<string, number>();
  for (const s of suggestions) perCompany.set(s.companyId, (perCompany.get(s.companyId) ?? 0) + 1);
  for (const s of suggestions) {
    if (perCompany.get(s.companyId)! > 1) s.ambiguous = true;
    if (occupied.has(s.companyId)) {
      s.ambiguous = true;
      s.reason = `${s.reason}; the company is already mapped to another organization`;
    }
  }
  return { suggestions, unmatched, domainTier: domains !== null };
}

/** `org:company` of every exact (one-to-one, by name) suggestion. */
function exactPairs(suggestions: CompanyMatchSuggestionsDto): Set<string> {
  return new Set(suggestions.suggestions.filter((s) => s.tier === 'name' && !s.ambiguous).map((s) => `${s.externalOrgId}:${s.companyId}`));
}

/** A free kebab-case slug for a new company (3 to 40 characters). */
async function uniqueSlug(tx: Prisma.TransactionClient, name: string, externalOrgId: string): Promise<string> {
  const base = normalizeCompanyName(name).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 34).replace(/-+$/g, '');
  const stem = base.length >= 3 ? base : `org-${externalOrgId.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 20) || 'new'}`;
  for (let n = 1; n <= 50; n += 1) {
    const slug = n === 1 ? stem : `${stem}-${n}`;
    const taken = await tx.company.findUnique({ where: { slug }, select: { id: true } });
    if (!taken) return slug;
  }
  return `${stem.slice(0, 27)}-${randomUUID().slice(0, 8)}`;
}
