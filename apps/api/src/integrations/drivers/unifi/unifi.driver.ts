import { Logger } from '@nestjs/common';
import { z } from 'zod';
import type {
  DriverDescriptor,
  IntegrationSetupCheck,
  SourceFieldDto,
  SourceOrgDto,
} from '@weavestream/shared';
import {
  type DriverDiagnoseInput,
  type LegacyDriverFetchPage,
  type LegacyDriverRecord,
  type FetchRecordsContext,
  type IntegrationContext,
  type IntegrationDriver,
} from '../integration-driver.js';
import {
  fetchWithRetry,
  httpsBaseUrlSchema,
  humanizeKey,
  inferHintType,
  sortByLabel,
} from '../driver-utils.js';
import {
  UniFiAuthError,
  UniFiRequestError,
  diagnoseUniFi,
} from './unifi.diagnose.js';
import {
  UNIFI_DEFAULT_BASE_URL,
  UNIFI_SETUP_GUIDE,
} from './unifi.setup-guide.js';
import { formatSiteOrgId, parseUniFiOrgId } from './unifi.org-id.js';
import {
  UNIFI_DETAIL_FAILED_NOTE,
  UNIFI_NOT_LOADED_NOTE,
  buildUniFiSection,
  type UniFiDetailsState,
} from './unifi.sections.js';
import { type Lookup } from '../section-rows.js';
import { EgressBlockedError, safeFetch } from '../../../common/egress/safe-fetch.js';

/**
 * UniFi Site Manager driver — multi-resource (devices + clients).
 *
 * Two parallel sync streams share one set of credentials and one set
 * of `host ↔ company` mappings:
 *
 *   1. `devices` — Site Manager API. `GET /v1/devices` returns hosts
 *      (consoles) with their nested devices, paginated by `nextToken`.
 *      External id = `device.id` (with MAC fallback).
 *
 *   2. `clients` — Network Integration API exposed through Site Manager
 *      proxy:
 *        a. `GET /v1/connector/consoles/{consoleId}/proxy/network/integration/v1/sites`
 *           enumerates the sites managed by the console.
 *        b. `GET .../sites/{siteId}/clients?offset=N&limit=N` pages
 *           each site's clients.
 *      External id = `client.id` (UniFi UUID — stable across syncs).
 *      The list endpoint exposes a deliberately small field set
 *      (`type`, `name`, `connectedAt`, `ipAddress`, `access`); MAC
 *      lives on the per-client detail endpoint and is not fetched
 *      here (would N+1 every sync). Operators match on `name` /
 *      `ipAddress` / etc. — once claimed, the hidden
 *      `IntegrationSyncRecord(externalId)` binding survives drift.
 *
 * `consoleId == hostId`: UniFi's terminology is inconsistent ("host"
 * in the Site Manager surface, "console" in the connector proxy URL)
 * but both refer to the same controller. The driver reuses the
 * `IntegrationCompanyMapping.externalOrgId` (already a hostId) as the
 * `consoleId` for the proxy URL.
 *
 * Auth: API key in `X-API-Key`.
 *
 * Response envelope:
 *   - `/v1/devices` and `/v1/sites` (Site Manager):
 *       { data: [...], httpStatusCode, traceId, nextToken?: string|null }
 *   - `/proxy/.../sites` and `/proxy/.../sites/{siteId}/clients`:
 *       { offset, limit, count, totalCount, data: [...] }
 */

const UNIFI_PAGE_SIZE = 200;
const UNIFI_CLIENT_PAGE_SIZE = 200;
const UNIFI_SITE_PAGE_SIZE = 200;
// Hard cap on sites-list pages per walk, so a misbehaving proxy cannot
// loop forever. 50 pages x 200 = 10,000 sites per console.
const UNIFI_SITE_MAX_PAGES = 50;
const UNIFI_DEVICE_PAGE_SIZE = 200;

/**
 * Safety ceiling on the device reads (two calls each) of one site in one run.
 * A run enriches every device it can: a partial read would overwrite a
 * previously stored good section with "not loaded" rows. At 60 calls a minute
 * the ceiling is about 20 minutes of paced reads, and a slow sync is accepted
 * for large sites. Devices past it keep the Device and Site groups and a
 * "not loaded" note. Counted across the pages of one run, in the cursor.
 */
export const UNIFI_DETAIL_DEVICE_CAP = 600;
/** Device reads in flight at once. */
const UNIFI_DETAIL_CONCURRENCY = 4;
/** Spacing of proxy calls to one console: 60 a minute, under UniFi's limit of 100 a minute per console. */
export const UNIFI_PROXY_MIN_INTERVAL_MS = 1_000;
/** The longest wait honoured after a 429, whatever the message says. */
const UNIFI_RATE_LIMIT_WAIT_CAP_MS = 10_000;
/** The wait after a 429 whose message carries no retry-after. */
const UNIFI_RATE_LIMIT_FALLBACK_MS = 5_000;
const UNIFI_RETRY_AFTER_RE = /retry after (\d+(?:\.\d+)?)s/i;

/** Next free send time per console, in epoch ms. Pacing only: it expires on its own and holds no data. */
const proxyNextSlot = new Map<string, number>();
const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let proxySleep: (ms: number) => Promise<void> = defaultSleep;

/** @internal Tests replace the wait so pacing does not slow them. */
export function setUniFiSleepForTests(fn: ((ms: number) => Promise<void>) | null): void {
  proxySleep = fn ?? defaultSleep;
}

/** @internal Clears the pacing state between tests. */
export function __resetUniFiPacingForTests(): void {
  proxyNextSlot.clear();
}

/** Reserves the next send time for this console and waits until it. Reserving first keeps concurrent callers apart. */
async function reserveProxySlot(consoleId: string): Promise<void> {
  const now = Date.now();
  const slot = Math.max(now, proxyNextSlot.get(consoleId) ?? 0);
  proxyNextSlot.set(consoleId, slot + UNIFI_PROXY_MIN_INTERVAL_MS);
  if (slot > now) await proxySleep(slot - now);
}

/** The wait a 429 asks for, from "retry after 5.37s" in its message; capped, with a fallback when absent. */
function rateLimitWaitMs(body: string): number {
  const seconds = Number(UNIFI_RETRY_AFTER_RE.exec(body)?.[1]);
  const ms = Number.isFinite(seconds) ? Math.round(seconds * 1_000) : UNIFI_RATE_LIMIT_FALLBACK_MS;
  return Math.min(ms, UNIFI_RATE_LIMIT_WAIT_CAP_MS);
}

const UNIFI_RESOURCE_DEVICES = 'devices' as const;
const UNIFI_RESOURCE_CLIENTS = 'clients' as const;
const UNIFI_RESOURCE_DEVICES_SWITCHES = 'devices-switches' as const;
const UNIFI_RESOURCE_DEVICES_ACCESS_POINTS = 'devices-access-points' as const;
const UNIFI_RESOURCE_DEVICES_GATEWAYS = 'devices-gateways' as const;
const UNIFI_RESOURCE_DEVICES_OTHER = 'devices-other' as const;

/** Kind of a UniFi device, as seen by the per-kind resources and `deviceKind`. */
export type UniFiDeviceKind = 'switch' | 'accessPoint' | 'gateway' | 'other';

/** Each kind resource keeps only devices of its kind. `devices` keeps all of them. */
const UNIFI_DEVICE_KIND_BY_RESOURCE = new Map<string, UniFiDeviceKind>([
  [UNIFI_RESOURCE_DEVICES_SWITCHES, 'switch'],
  [UNIFI_RESOURCE_DEVICES_ACCESS_POINTS, 'accessPoint'],
  [UNIFI_RESOURCE_DEVICES_GATEWAYS, 'gateway'],
  [UNIFI_RESOURCE_DEVICES_OTHER, 'other'],
]);

const unifiConfigSchema = z.object({
  baseUrl: httpsBaseUrlSchema.default(UNIFI_DEFAULT_BASE_URL),
});

const unifiSecretSchema = z.object({
  apiKey: z.string().min(1, 'API key is required'),
});

const unifiFilterSchema = z.object({
  productLines: z.array(z.string()).optional(),
  managedOnly: z.boolean().optional(),
  // Clients resource only. Empty or absent means no filtering.
  clientConnectionTypes: z.array(z.enum(['wired', 'wireless'])).optional(),
  excludeGuestClients: z.boolean().optional(),
  requireClientName: z.boolean().optional(),
});

/**
 * API `type` values for the client connection types. Assumed from the list
 * fixtures (`WIRED`, `WIRELESS`); other values (such as VPN) match no
 * connection type. Compared case-insensitively.
 */
const UNIFI_CLIENT_TYPE_BY_CONNECTION = new Map<string, 'wired' | 'wireless'>([
  ['WIRED', 'wired'],
  ['WIRELESS', 'wireless'],
]);

interface UniFiPage<T> {
  data?: T[];
  nextToken?: string | null;
  next_token?: string | null;
}

interface UniFiOffsetPage<T> {
  data?: T[];
  offset?: number;
  limit?: number;
  count?: number;
  totalCount?: number;
}

interface UniFiHostGroup {
  hostId?: string;
  hostName?: string;
  updatedAt?: string;
  devices?: UniFiDevice[];
  [key: string]: unknown;
}

interface UniFiDevice {
  id?: string;
  mac?: string;
  name?: string;
  model?: string;
  shortname?: string;
  ip?: string;
  productLine?: string;
  status?: string;
  version?: string;
  firmwareStatus?: string;
  updateAvailable?: string;
  isConsole?: boolean;
  isManaged?: boolean;
  startupTime?: string;
  adoptionTime?: string;
  note?: string;
  uidb?: Record<string, unknown>;
  [key: string]: unknown;
}

interface UniFiSite {
  id?: string;
  name?: string;
  internalReference?: string;
  [key: string]: unknown;
}

interface UniFiSiteManagerSite {
  siteId?: string;
  hostId?: string;
  meta?: Record<string, unknown>;
  [key: string]: unknown;
}

interface UniFiClient {
  id?: string;
  name?: string;
  type?: string;
  connectedAt?: string;
  ipAddress?: string;
  access?: { type?: string } | null;
  [key: string]: unknown;
}

/**
 * Opaque cursor encoding the multi-site walker state for the clients
 * resource. Round-tripped through base64 so the runner sees a single
 * string but the driver can resume across the (siteIdx, offset)
 * dimensions on every page call.
 */
interface UniFiClientCursor {
  siteIds: string[];
  siteNames: Record<string, string | null>;
  siteIdx: number;
  offset: number;
}

/**
 * Opaque cursor for a site mapping's device walk. Carries the resolved
 * Network site so later pages go straight to it without a second lookup.
 */
interface UniFiSiteDeviceCursor {
  networkSiteId: string;
  siteName: string;
  smSiteId: string;
  offset: number;
  /** Devices of this run whose details were attempted, so the per-run cap holds across pages. */
  detailsAttempted: number;
}

/** A Site Manager site resolved to its console's Network site. */
interface UniFiResolvedSite {
  networkSiteId: string;
  siteName: string;
  smSiteId: string;
}

export class UniFiSiteManagerDriver implements IntegrationDriver {
  private readonly logger = new Logger(UniFiSiteManagerDriver.name);
  readonly key = 'unifi';

  readonly descriptor: DriverDescriptor = {
    key: 'unifi',
    label: 'UniFi Site Manager',
    description:
      'Sync UniFi Site Manager devices and Network clients into Weavestream asset layouts.',
    iconKey: null,
    configFields: [
      {
        key: 'baseUrl',
        label: 'API Base URL',
        kind: 'url',
        required: false,
        description: 'Override only if UniFi provides a custom API host.',
        default: UNIFI_DEFAULT_BASE_URL,
      },
    ],
    secretFields: [
      {
        key: 'apiKey',
        label: 'API Key',
        kind: 'password',
        required: true,
        description:
          'UniFi Site Manager API key (unifi.ui.com, Settings > API Keys). Stored AES-256-GCM encrypted; never returned to the UI.',
      },
    ],
    setupGuide: UNIFI_SETUP_GUIDE,
    // The key goes to baseUrl: moving it to a new host needs the key again.
    secretBoundConfigKeys: ['baseUrl'],
    resources: [
      {
        key: UNIFI_RESOURCE_DEVICES,
        label: 'Devices',
        defaultEnabled: false,
        targetKind: 'asset',
        targetConfig: {},
        dependsOnResourceKeys: [],
        mutuallyExclusiveWith: [UNIFI_RESOURCE_DEVICES_SWITCHES, UNIFI_RESOURCE_DEVICES_ACCESS_POINTS, UNIFI_RESOURCE_DEVICES_GATEWAYS, UNIFI_RESOURCE_DEVICES_OTHER],
        description:
          'UniFi-managed network devices (switches, access points, gateways) reported by the Site Manager API.',
        defaultMatchKeyHint: 'mac',
      },
      {
        key: UNIFI_RESOURCE_DEVICES_SWITCHES,
        label: 'Switches',
        adoptsFromResourceKeys: [UNIFI_RESOURCE_DEVICES],
        targetKind: 'asset',
        targetConfig: {},
        dependsOnResourceKeys: [],
        mutuallyExclusiveWith: [UNIFI_RESOURCE_DEVICES],
        description:
          'Only UniFi switches (USW, USL and similar models). Map either this or Devices, not both.',
        defaultMatchKeyHint: 'mac',
      },
      {
        key: UNIFI_RESOURCE_DEVICES_ACCESS_POINTS,
        label: 'Access points',
        adoptsFromResourceKeys: [UNIFI_RESOURCE_DEVICES],
        targetKind: 'asset',
        targetConfig: {},
        dependsOnResourceKeys: [],
        mutuallyExclusiveWith: [UNIFI_RESOURCE_DEVICES],
        description:
          'Only UniFi access points (U6, U7, UAP and similar models). Map either this or Devices, not both.',
        defaultMatchKeyHint: 'mac',
      },
      {
        key: UNIFI_RESOURCE_DEVICES_GATEWAYS,
        label: 'Gateways',
        adoptsFromResourceKeys: [UNIFI_RESOURCE_DEVICES],
        targetKind: 'asset',
        targetConfig: {},
        dependsOnResourceKeys: [],
        mutuallyExclusiveWith: [UNIFI_RESOURCE_DEVICES],
        description:
          'Only UniFi gateways (UDM, UXG, UCG and similar models). Map either this or Devices, not both.',
        defaultMatchKeyHint: 'mac',
      },
      {
        key: UNIFI_RESOURCE_DEVICES_OTHER,
        label: 'Other devices',
        adoptsFromResourceKeys: [UNIFI_RESOURCE_DEVICES],
        defaultEnabled: false,
        targetKind: 'asset',
        targetConfig: {},
        dependsOnResourceKeys: [],
        mutuallyExclusiveWith: [UNIFI_RESOURCE_DEVICES],
        description:
          'Only UniFi devices that match none of the other kinds. Map either this or Devices, not both.',
        defaultMatchKeyHint: 'mac',
      },
      {
        key: UNIFI_RESOURCE_CLIENTS,
        label: 'Clients',
        // Opt-in: setup never needs Clients, and new integrations start without them.
        defaultEnabled: false,
        targetKind: 'asset',
        targetConfig: {},
        dependsOnResourceKeys: [],
        description:
          'Connected client devices reported by the UniFi Network Integration API for every site under each mapped console.',
        defaultMatchKeyHint: 'name',
      },
    ],
    capabilities: {
      kind: 'pull',
      listSourceOrgs: true,
      matchSuggestions: true,
      dryRun: true,
      ticketing: false,
      reconstructionCompleteness: false,
    },
  };

  diagnose(input: DriverDiagnoseInput): Promise<IntegrationSetupCheck> {
    if (input.mode !== 'connection') {
      return Promise.resolve({
        ok: false,
        passedStepIds: [],
        failures: [{ stepId: null, message: 'UniFi has no OAuth app to check.' }],
      });
    }
    const { ctx } = input;
    return diagnoseUniFi({
      secretSaved: unifiSecretSchema.safeParse(ctx.secret ?? {}).success,
      baseUrlValid: unifiConfigSchema.safeParse(ctx.config ?? {}).success,
      probe: async () => {
        // Consoles the key sees, counted as listSourceOrgs counts them.
        const body = await this.fetchDevicesPage(ctx, [], 1, null);
        return pageItems(body).filter((group) =>
          readString(group, ['hostId', 'host_id']),
        ).length;
      },
    });
  }

  async testConnection(
    ctx: IntegrationContext,
  ): Promise<{ ok: true; details?: string }> {
    const { baseUrl } = parseConfig(ctx.config);
    const url = new URL(`${baseUrl.replace(/\/$/, '')}/v1/devices`);
    url.searchParams.set('pageSize', '1');
    const body = await this.callJson<UniFiPage<UniFiHostGroup>>(
      url.toString(),
      ctx,
    );
    const visible = pageItems(body).length;
    return {
      ok: true,
      details: `Reached UniFi Site Manager (at least ${visible} site${visible === 1 ? '' : 's'} visible).`,
    };
  }

  async listSourceOrgs(ctx: IntegrationContext): Promise<SourceOrgDto[]> {
    const seen = new Map<string, string | null>();
    let nextToken: string | null = null;
    let pages = 0;
    while (true) {
      const body = await this.fetchDevicesPage(ctx, [], UNIFI_PAGE_SIZE, nextToken);
      for (const group of pageItems(body)) {
        const hostId = readString(group, ['hostId', 'host_id']);
        if (!hostId) continue;
        if (!seen.has(hostId)) {
          const hostName = readString(group, ['hostName', 'host_name']);
          seen.set(hostId, hostName ?? null);
        }
      }
      nextToken = pageNextToken(body);
      pages += 1;
      if (!nextToken || pages >= 1_000) break;
    }

    const out: SourceOrgDto[] = [];
    for (const [hostId, hostName] of seen) {
      out.push({
        externalId: hostId,
        name: hostName ?? hostId,
        hint: hostName ? null : 'Host name not reported',
      });
    }
    out.push(...(await this.listSiteOrgs(ctx, seen)));
    return out;
  }

  /**
   * One row per Site Manager site, after the console rows. If the site
   * list cannot be read (UniFiRequestError) the console rows still stand;
   * an auth failure propagates.
   */
  private async listSiteOrgs(
    ctx: IntegrationContext,
    consoleNames: Map<string, string | null>,
  ): Promise<SourceOrgDto[]> {
    const { baseUrl } = parseConfig(ctx.config);
    const out: SourceOrgDto[] = [];
    let nextToken: string | null = null;
    try {
      for (let pages = 0; pages < UNIFI_SITE_MAX_PAGES; pages++) {
        const url = new URL(`${baseUrl.replace(/\/$/, '')}/v1/sites`);
        url.searchParams.set('pageSize', String(UNIFI_SITE_PAGE_SIZE));
        if (nextToken) url.searchParams.set('nextToken', nextToken);
        const body = await this.callJson<UniFiPage<UniFiSiteManagerSite>>(
          url.toString(),
          ctx,
        );
        for (const site of pageItems(body)) {
          const row = toSiteOrgRow(site, consoleNames);
          if (row) out.push(row);
        }
        nextToken = pageNextToken(body);
        if (!nextToken) return out;
      }
      this.logger.warn(
        `UniFi site listing stopped at the ${UNIFI_SITE_MAX_PAGES}-page cap; remaining sites were not listed.`,
      );
      return out;
    } catch (err) {
      if (!(err instanceof UniFiRequestError)) throw err;
      this.logger.warn(
        `UniFi site listing failed with HTTP ${err.status}; listing consoles only.`,
      );
      return [];
    }
  }

  async listSourceFields(
    ctx: IntegrationContext & { externalOrgId: string; resourceKey: string },
  ): Promise<SourceFieldDto[]> {
    const resourceKey = ctx.resourceKey || UNIFI_RESOURCE_DEVICES;
    if (resourceKey === UNIFI_RESOURCE_CLIENTS) {
      return this.listClientSourceFields();
    }
    return this.listDeviceSourceFields(ctx);
  }

  async fetchRecords(
    ctx: FetchRecordsContext,
    cursor: string | null,
  ): Promise<LegacyDriverFetchPage> {
    const resourceKey = ctx.resourceKey || UNIFI_RESOURCE_DEVICES;
    if (resourceKey === UNIFI_RESOURCE_CLIENTS) {
      return this.fetchClientsRecords(ctx, cursor);
    }
    // `devices` has no kind (null); the kind resources keep one kind each.
    return this.fetchDeviceRecords(
      ctx,
      cursor,
      UNIFI_DEVICE_KIND_BY_RESOURCE.get(resourceKey) ?? null,
    );
  }

  // -------------------------------------------------------------------
  // Devices
  // -------------------------------------------------------------------

  private async fetchDeviceRecords(
    ctx: FetchRecordsContext,
    cursor: string | null,
    kind: UniFiDeviceKind | null,
  ): Promise<LegacyDriverFetchPage> {
    const filter = unifiFilterSchema.parse(ctx.filter ?? {});
    const target = parseUniFiOrgId(ctx.externalOrgId);
    if (target && target.siteId !== null) {
      return this.fetchSiteDeviceRecords(ctx, target.hostId, target.siteId, filter, cursor, kind);
    }
    const body = await this.fetchDevicesPage(
      ctx,
      [ctx.externalOrgId],
      UNIFI_PAGE_SIZE,
      cursor,
    );

    const records: LegacyDriverRecord[] = [];
    for (const group of pageItems(body)) {
      const hostId = readString(group, ['hostId', 'host_id']);
      if (hostId !== ctx.externalOrgId) continue;
      const hostName = readString(group, ['hostName', 'host_name']);
      const hostUpdatedAt = readString(group, ['updatedAt', 'updated_at']);
      for (const device of group.devices ?? []) {
        const record = this.toDeviceRecord(device, {
          hostId: hostId ?? null,
          hostName: hostName ?? null,
          hostUpdatedAt: hostUpdatedAt ?? null,
        });
        if (!record) continue;
        if (matchesFilter(record.fields, filter) && matchesDeviceKind(record.fields, kind)) {
          records.push(record);
        }
      }
    }

    const nextToken = pageNextToken(body);
    return {
      records,
      hasMore: nextToken !== null,
      cursor: nextToken,
    };
  }

  /**
   * Devices of one site under a console. The first page resolves the Site
   * Manager site to its Network site; the cursor then carries that site so
   * later pages read it directly.
   */
  private async fetchSiteDeviceRecords(
    ctx: FetchRecordsContext,
    hostId: string,
    smSiteId: string,
    filter: z.infer<typeof unifiFilterSchema>,
    cursor: string | null,
    kind: UniFiDeviceKind | null,
  ): Promise<LegacyDriverFetchPage> {
    let state = decodeSiteDeviceCursor(cursor);
    if (!state) {
      const site = await this.resolveNetworkSite(ctx, hostId, smSiteId);
      state = { ...site, offset: 0, detailsAttempted: 0 };
    }

    const { baseUrl } = parseConfig(ctx.config);
    const url = new URL(
      `${proxyBase(baseUrl, hostId)}/sites/${encodeURIComponent(state.networkSiteId)}/devices`,
    );
    url.searchParams.set('limit', String(UNIFI_DEVICE_PAGE_SIZE));
    url.searchParams.set('offset', String(state.offset));
    await reserveProxySlot(hostId);
    const body = await this.callJson<UniFiOffsetPage<UniFiDevice>>(url.toString(), ctx);

    const items = Array.isArray(body?.data) ? body.data : [];
    const records: LegacyDriverRecord[] = [];
    for (const device of items) {
      const record = this.toSiteDeviceRecord(device, {
        hostId,
        smSiteId: state.smSiteId,
        siteName: state.siteName,
      });
      if (
        record &&
        matchesFilter(record.fields, filter, true) &&
        matchesDeviceKind(record.fields, kind)
      ) {
        records.push(record);
      }
    }

    // Details are read only for the devices this page keeps, after the list call.
    const budget = Math.max(0, UNIFI_DETAIL_DEVICE_CAP - state.detailsAttempted);
    const { details, attempted } = await this.readSiteDeviceDetails(
      ctx,
      hostId,
      state.networkSiteId,
      records,
      budget,
    );
    records.forEach((record, index) => {
      record.section = buildUniFiSection({ fields: record.fields, details: details[index]! });
    });
    state = { ...state, detailsAttempted: state.detailsAttempted + attempted };

    const newOffset = state.offset + items.length;
    const totalCount =
      typeof body?.totalCount === 'number' && Number.isFinite(body.totalCount)
        ? body.totalCount
        : null;
    const hasMore =
      items.length > 0 &&
      (totalCount !== null
        ? newOffset < totalCount
        : items.length >= UNIFI_DEVICE_PAGE_SIZE);
    return {
      records,
      hasMore,
      cursor: hasMore
        ? encodeSiteDeviceCursor({ ...state, offset: newOffset })
        : null,
    };
  }

  /**
   * The detail and statistics of each kept device, read with a bounded number
   * in flight. Devices past `budget` (the rest of the run's cap), or after a
   * rate limit has stopped the reads, are not loaded. A failed read is
   * UNKNOWN for that device only. Never throws for one device; an auth
   * failure or an egress block ends the run.
   */
  private async readSiteDeviceDetails(
    ctx: FetchRecordsContext,
    consoleId: string,
    networkSiteId: string,
    records: LegacyDriverRecord[],
    budget: number,
  ): Promise<{ details: UniFiDetailsState[]; attempted: number }> {
    const details: UniFiDetailsState[] = new Array<UniFiDetailsState>(records.length);
    let next = 0;
    let attempted = 0;
    let stopped = false;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= records.length) return;
        if (stopped || attempted >= budget) {
          details[index] = { state: 'notLoaded' };
          continue;
        }
        attempted += 1;
        const outcome = await this.readOneDeviceDetails(ctx, consoleId, networkSiteId, records[index]!);
        if (outcome.rateLimited) stopped = true;
        details[index] = outcome.state;
      }
    };
    const workers = Math.min(UNIFI_DETAIL_CONCURRENCY, records.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
    return { details, attempted };
  }

  private async readOneDeviceDetails(
    ctx: FetchRecordsContext,
    consoleId: string,
    networkSiteId: string,
    record: LegacyDriverRecord,
  ): Promise<{ state: UniFiDetailsState; rateLimited: boolean }> {
    const deviceId = firstString(record.fields.id);
    if (!deviceId) {
      // Without the id there is no detail to ask for: unknown, not absent.
      return {
        state: { state: 'loaded', detail: failedLookup(UNIFI_DETAIL_FAILED_NOTE), statistics: failedLookup(UNIFI_DETAIL_FAILED_NOTE) },
        rateLimited: false,
      };
    }
    const { baseUrl } = parseConfig(ctx.config);
    const deviceUrl = `${proxyBase(baseUrl, consoleId)}/sites/${encodeURIComponent(networkSiteId)}/devices/${encodeURIComponent(deviceId)}`;

    const detail = await this.readProxyDevice(ctx, consoleId, deviceUrl);
    if (detail.rateLimited) {
      // The statistics call would only be refused too.
      return { state: { state: 'notLoaded' }, rateLimited: true };
    }
    const statistics = await this.readProxyDevice(ctx, consoleId, `${deviceUrl}/statistics/latest`);
    return {
      state: { state: 'loaded', detail: detail.lookup, statistics: statistics.lookup },
      rateLimited: statistics.rateLimited,
    };
  }

  /**
   * One GET for a device read, through the safe fetch helper with the same
   * API key header as the list calls. A 429 waits the message's retry-after
   * (capped) and is tried once more; a second 429 is reported as a rate limit.
   * Only a 401/403 propagates: it is the key, not the device.
   */
  private async readProxyDevice(
    ctx: FetchRecordsContext,
    consoleId: string,
    url: string,
  ): Promise<{ lookup: Lookup<Record<string, unknown>>; rateLimited: boolean }> {
    const { apiKey } = unifiSecretSchema.parse(ctx.secret);
    for (let attempt = 0; ; attempt += 1) {
      await reserveProxySlot(consoleId);
      let res: Response;
      try {
        res = await safeFetch(url, {
          method: 'GET',
          headers: { 'X-API-Key': apiKey, Accept: 'application/json' },
          redirect: 'error',
          timeoutMs: ctx.http.timeoutMs,
        });
      } catch (err) {
        if (err instanceof EgressBlockedError) throw err;
        // A timeout or a dropped connection: this device is unknown this run.
        return { lookup: failedLookup(UNIFI_DETAIL_FAILED_NOTE), rateLimited: false };
      }
      if (res.status === 401 || res.status === 403) {
        throw new UniFiAuthError(`UniFi device read returned ${res.status}. Check the API key.`, res.status);
      }
      if (res.status === 429) {
        // The body carries the retry-after; the header does not.
        // A body that cannot be read has no retry-after, so the fallback wait applies.
        const body = await res.text().catch(() => '');
        if (attempt === 0) {
          await proxySleep(rateLimitWaitMs(body));
          continue;
        }
        return { lookup: failedLookup(UNIFI_NOT_LOADED_NOTE), rateLimited: true };
      }
      if (!res.ok) return { lookup: failedLookup(UNIFI_DETAIL_FAILED_NOTE), rateLimited: false };
      // A body that is not JSON leaves `parsed` undefined, which is an unknown read below.
      const parsed: unknown = await res.json().catch(() => undefined);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { lookup: failedLookup(UNIFI_DETAIL_FAILED_NOTE), rateLimited: false };
      }
      return { lookup: { ok: true, value: parsed as Record<string, unknown> }, rateLimited: false };
    }
  }

  private toSiteDeviceRecord(
    device: UniFiDevice,
    parent: { hostId: string; smSiteId: string; siteName: string },
  ): LegacyDriverRecord | null {
    const raw = flattenPrimitives(device, {});
    const externalId = firstString(raw.id, raw.macAddress);
    if (!externalId) {
      this.logger.warn('UniFi device skipped because it had no stable id.');
      return null;
    }
    const fields = renameSiteDeviceFields(raw);
    fields.hostId = parent.hostId;
    fields.siteId = parent.smSiteId;
    fields.siteName = parent.siteName;
    // `features` is an array, so flattenPrimitives drops it: classify from the raw device.
    fields.deviceKind = classifyUnifiDeviceKind({ ...fields, features: device.features });
    return {
      externalId,
      displayName:
        firstString(fields.name, fields.model, fields.shortname, fields.mac) ??
        null,
      fields,
      updatedAt: normalizeTimestamp(
        fields.startupTime ?? fields.adoptionTime ?? null,
      ),
    };
  }

  /**
   * Find a Site Manager site and its console's Network site. A site that is
   * missing, or that the console cannot match, throws: the run fails and
   * keeps the stored data. An empty result would archive every record.
   */
  private async resolveNetworkSite(
    ctx: IntegrationContext,
    hostId: string,
    smSiteId: string,
  ): Promise<UniFiResolvedSite> {
    const { baseUrl } = parseConfig(ctx.config);
    let smSite: UniFiSiteManagerSite | null = null;
    let nextToken: string | null = null;
    for (let pages = 0; pages < UNIFI_SITE_MAX_PAGES && !smSite; pages++) {
      const url = new URL(`${baseUrl.replace(/\/$/, '')}/v1/sites`);
      url.searchParams.append('hostIds[]', hostId);
      url.searchParams.set('pageSize', String(UNIFI_SITE_PAGE_SIZE));
      if (nextToken) url.searchParams.set('nextToken', nextToken);
      const body = await this.callJson<UniFiPage<UniFiSiteManagerSite>>(
        url.toString(),
        ctx,
      );
      smSite =
        pageItems(body).find(
          (site) => readString(site, ['siteId', 'site_id']) === smSiteId,
        ) ?? null;
      nextToken = pageNextToken(body);
      if (!nextToken) break;
    }
    if (!smSite) {
      throw new Error(
        `UniFi site ${smSiteId} is no longer in the Site Manager list for this console.`,
      );
    }

    const meta = smSite.meta ?? {};
    const internalName = readString(meta, ['name']);
    const siteName = readString(meta, ['desc']) ?? internalName;
    if (!internalName || !siteName) {
      throw new Error(
        `UniFi site ${smSiteId} has no name in the Site Manager list to match on the console.`,
      );
    }

    const networkSites = await this.listSites(ctx, hostId);
    const match = networkSites.find(
      (site) => site.internalReference === internalName,
    );
    if (!match) {
      throw new Error(
        `UniFi site "${siteName}" could not be matched on the console.`,
      );
    }
    return { networkSiteId: match.id, siteName, smSiteId };
  }

  private async listDeviceSourceFields(
    ctx: IntegrationContext & { externalOrgId: string },
  ): Promise<SourceFieldDto[]> {
    if (!ctx.externalOrgId) {
      return sortByLabel([...UNIFI_KNOWN_FIELDS]);
    }
    // A site mapping gets the curated catalogue with no API call.
    if (parseUniFiOrgId(ctx.externalOrgId)?.siteId) {
      return sortByLabel([...UNIFI_KNOWN_FIELDS]);
    }

    let samples: Record<string, unknown>[] = [];
    try {
      samples = await this.fetchDeviceSamples(ctx, 5);
    } catch (err) {
      this.logger.warn(
        `UniFi listSourceFields probe failed for host ${ctx.externalOrgId}: ${
          (err as Error).message
        } - returning curated catalogue.`,
      );
      return sortByLabel([...UNIFI_KNOWN_FIELDS]);
    }

    if (samples.length === 0) {
      return sortByLabel([...UNIFI_KNOWN_FIELDS]);
    }

    const known = new Map(UNIFI_KNOWN_FIELDS.map((f) => [f.key, f]));
    const seenKeys = new Set<string>();
    for (const sample of samples) {
      for (const key of Object.keys(sample)) seenKeys.add(key);
    }
    for (const key of known.keys()) seenKeys.add(key);

    const out: SourceFieldDto[] = [];
    for (const key of seenKeys) {
      // `id` is the externalId; not user-mappable.
      if (key === 'id') continue;

      const sampleValues: unknown[] = [];
      let nonNullCount = 0;
      for (const sample of samples) {
        const value = sample[key];
        if (value === null || value === undefined || value === '') continue;
        sampleValues.push(value);
        nonNullCount += 1;
      }

      const curated = known.get(key);
      const alwaysPresent =
        samples.length > 0 && nonNullCount === samples.length;
      if (curated) {
        out.push({
          ...curated,
          alwaysPresent: curated.alwaysPresent || alwaysPresent,
        });
      } else {
        out.push({
          key,
          label: humanizeKey(key),
          hintType: inferHintType(sampleValues),
          alwaysPresent,
        });
      }
    }

    return sortByLabel(out);
  }

  private async fetchDeviceSamples(
    ctx: IntegrationContext & { externalOrgId: string },
    limit: number,
  ): Promise<Record<string, unknown>[]> {
    const samples: Record<string, unknown>[] = [];
    let nextToken: string | null = null;
    let pages = 0;
    while (samples.length < limit && pages < 5) {
      const body = await this.fetchDevicesPage(
        ctx,
        [ctx.externalOrgId],
        limit,
        nextToken,
      );
      for (const group of pageItems(body)) {
        const hostId = readString(group, ['hostId', 'host_id']);
        if (hostId !== ctx.externalOrgId) continue;
        const hostName = readString(group, ['hostName', 'host_name']);
        for (const device of group.devices ?? []) {
          samples.push(flattenPrimitives(device, {
            hostId: hostId ?? null,
            hostName: hostName ?? null,
          }));
          if (samples.length >= limit) break;
        }
        if (samples.length >= limit) break;
      }
      nextToken = pageNextToken(body);
      pages += 1;
      if (!nextToken) break;
    }
    return samples.slice(0, limit);
  }

  private async fetchDevicesPage(
    ctx: IntegrationContext,
    hostIds: string[],
    pageSize: number,
    cursor: string | null,
  ): Promise<UniFiPage<UniFiHostGroup>> {
    const { baseUrl } = parseConfig(ctx.config);
    const url = new URL(`${baseUrl.replace(/\/$/, '')}/v1/devices`);
    for (const hostId of hostIds) url.searchParams.append('hostIds[]', hostId);
    url.searchParams.set('pageSize', String(pageSize));
    if (cursor) url.searchParams.set('nextToken', cursor);
    return this.callJson<UniFiPage<UniFiHostGroup>>(url.toString(), ctx);
  }

  private toDeviceRecord(
    device: UniFiDevice,
    parent: {
      hostId: string | null;
      hostName: string | null;
      hostUpdatedAt: string | null;
    },
  ): LegacyDriverRecord | null {
    const fields = flattenPrimitives(device, {
      hostId: parent.hostId,
      hostName: parent.hostName,
    });
    fields.deviceKind = classifyUnifiDeviceKind({ ...fields, features: device.features });
    const externalId = firstString(fields.id, fields.mac);
    if (!externalId) {
      this.logger.warn('UniFi device skipped because it had no stable id.');
      return null;
    }
    return {
      externalId,
      displayName:
        firstString(fields.name, fields.model, fields.shortname, fields.mac) ??
        null,
      fields,
      // A console device takes no extra call: Device and Site only.
      section: buildUniFiSection({ fields, details: { state: 'none' } }),
      updatedAt: normalizeTimestamp(
        fields.startupTime ?? fields.adoptionTime ?? parent.hostUpdatedAt,
      ),
    };
  }

  // -------------------------------------------------------------------
  // Clients
  // -------------------------------------------------------------------

  private listClientSourceFields(): SourceFieldDto[] {
    return sortByLabel([...UNIFI_CLIENT_KNOWN_FIELDS]);
  }

  /**
   * Walk every site under the mapped console and page through each
   * site's clients. The cursor is opaque (base64-encoded JSON) so the
   * runner keeps treating it as a single string, but the driver
   * encodes the multi-site walker state internally:
   *   - on first call (cursor=null) we list sites, then start at
   *     site 0 / offset 0.
   *   - each call returns at most one page of clients (UNIFI_CLIENT_PAGE_SIZE)
   *     and advances `offset`. When a site is exhausted we move to the
   *     next site (offset reset to 0).
   *   - when every site is exhausted we return `hasMore=false`.
   */
  private async fetchClientsRecords(
    ctx: FetchRecordsContext,
    cursor: string | null,
  ): Promise<LegacyDriverFetchPage> {
    const target = parseUniFiOrgId(ctx.externalOrgId);
    const siteTarget =
      target && target.siteId !== null
        ? { hostId: target.hostId, smSiteId: target.siteId }
        : null;
    const consoleId = siteTarget ? siteTarget.hostId : ctx.externalOrgId;
    // A malformed filter fails the run before any HTTP call, as for devices.
    const filter = unifiFilterSchema.parse(ctx.filter ?? {});
    let walker = decodeClientCursor(cursor);
    if (!walker) {
      if (siteTarget) {
        // A site mapping reads only its own Network site: no site walk.
        const site = await this.resolveNetworkSite(
          ctx,
          siteTarget.hostId,
          siteTarget.smSiteId,
        );
        walker = {
          siteIds: [site.networkSiteId],
          siteNames: { [site.networkSiteId]: site.siteName },
          siteIdx: 0,
          offset: 0,
        };
      } else {
        const sites = await this.listSites(ctx, consoleId);
        walker = {
          siteIds: sites.map((s) => s.id),
          siteNames: Object.fromEntries(sites.map((s) => [s.id, s.name])),
          siteIdx: 0,
          offset: 0,
        };
      }
    }

    while (walker.siteIdx < walker.siteIds.length) {
      const siteId = walker.siteIds[walker.siteIdx]!;
      const siteName = walker.siteNames[siteId] ?? null;
      const page = await this.fetchClientsPage(
        ctx,
        consoleId,
        siteId,
        UNIFI_CLIENT_PAGE_SIZE,
        walker.offset,
      );
      const items = page.data ?? [];
      const records: LegacyDriverRecord[] = [];
      for (const client of items) {
        const record = this.toClientRecord(client, {
          consoleId,
          siteId,
          siteName,
        });
        if (record && matchesClientFilter(record.fields, filter)) records.push(record);
      }

      const newOffset: number = walker.offset + items.length;
      const totalCount = Number.isFinite(page.totalCount as number)
        ? Number(page.totalCount)
        : null;
      const siteExhausted =
        items.length === 0 ||
        items.length < UNIFI_CLIENT_PAGE_SIZE ||
        (totalCount !== null && newOffset >= totalCount);

      if (siteExhausted) {
        walker = {
          ...walker,
          siteIdx: walker.siteIdx + 1,
          offset: 0,
        };
      } else {
        walker = { ...walker, offset: newOffset };
      }

      const moreSites = walker.siteIdx < walker.siteIds.length;

      // Yield as soon as we have records on this page — the runner
      // processes one page at a time and calls back for the next. If
      // the page came back empty AND we still have sites/offsets to
      // walk, loop locally so we don't bother the runner with an
      // empty round-trip.
      if (records.length > 0 || !moreSites) {
        return {
          records,
          hasMore: moreSites,
          cursor: moreSites ? encodeClientCursor(walker) : null,
        };
      }
    }

    return { records: [], hasMore: false, cursor: null };
  }

  private async listSites(
    ctx: IntegrationContext,
    consoleId: string,
  ): Promise<
    Array<{ id: string; name: string | null; internalReference: string | null }>
  > {
    const { baseUrl } = parseConfig(ctx.config);
    const endpoint = `${proxyBase(baseUrl, consoleId)}/sites`;
    const out: Array<{
      id: string;
      name: string | null;
      internalReference: string | null;
    }> = [];
    let offset = 0;
    for (let page = 0; page < UNIFI_SITE_MAX_PAGES; page++) {
      const url = new URL(endpoint);
      url.searchParams.set('offset', String(offset));
      url.searchParams.set('limit', String(UNIFI_SITE_PAGE_SIZE));
      const body = await this.callJson<UniFiOffsetPage<UniFiSite>>(
        url.toString(),
        ctx,
      );
      const items = Array.isArray(body?.data) ? body.data : [];
      for (const site of items) {
        const id = readString(site, ['id', 'siteId']);
        if (!id) continue;
        const name = readString(site, ['name', 'displayName']);
        const internalReference = readString(site, ['internalReference']);
        out.push({ id, name, internalReference });
      }
      if (items.length === 0) return out;
      offset += items.length;
      const rawTotal = body?.totalCount;
      const totalCount =
        typeof rawTotal === 'number' && Number.isFinite(rawTotal)
          ? rawTotal
          : null;
      if (totalCount !== null) {
        if (offset >= totalCount) return out;
      } else if (items.length < UNIFI_SITE_PAGE_SIZE) {
        return out;
      }
    }
    this.logger.warn(
      `UniFi site listing stopped at the ${UNIFI_SITE_MAX_PAGES}-page cap; remaining sites were not read.`,
    );
    return out;
  }

  private async fetchClientsPage(
    ctx: IntegrationContext,
    consoleId: string,
    siteId: string,
    limit: number,
    offset: number,
  ): Promise<UniFiOffsetPage<UniFiClient>> {
    const { baseUrl } = parseConfig(ctx.config);
    const url = new URL(
      `${baseUrl.replace(
        /\/$/,
        '',
      )}/v1/connector/consoles/${encodeURIComponent(
        consoleId,
      )}/proxy/network/integration/v1/sites/${encodeURIComponent(
        siteId,
      )}/clients`,
    );
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('offset', String(offset));
    return this.callJson<UniFiOffsetPage<UniFiClient>>(url.toString(), ctx);
  }

  private toClientRecord(
    client: UniFiClient,
    parent: {
      consoleId: string;
      siteId: string;
      siteName: string | null;
    },
  ): LegacyDriverRecord | null {
    const fields = flattenPrimitives(client, {});
    // The list endpoint exposes `access` as an object — unwrap it to
    // a primitive `accessType` so it can be mapped to a TEXT field
    // without nested-JSON support.
    const access = client.access;
    if (access && typeof access === 'object' && !Array.isArray(access)) {
      const accessType = readString(access as Record<string, unknown>, ['type']);
      if (accessType !== null) fields.accessType = accessType;
    }
    fields.consoleId = parent.consoleId;
    fields.siteId = parent.siteId;
    if (parent.siteName !== null) fields.siteName = parent.siteName;

    const externalId = firstString(fields.id);
    if (!externalId) {
      this.logger.warn('UniFi client skipped because it had no stable id.');
      return null;
    }
    return {
      externalId,
      displayName:
        firstString(fields.name, fields.ipAddress, fields.id) ?? null,
      fields,
      updatedAt: normalizeTimestamp(fields.connectedAt ?? null),
    };
  }

  // -------------------------------------------------------------------
  // HTTP helper (shared)
  // -------------------------------------------------------------------

  private async callJson<T>(url: string, ctx: IntegrationContext): Promise<T> {
    const { apiKey } = unifiSecretSchema.parse(ctx.secret);
    const res = await fetchWithRetry(url, {
      method: 'GET',
      headers: {
        'X-API-Key': apiKey,
        Accept: 'application/json',
      },
      timeoutMs: ctx.http.timeoutMs,
      maxRetries: ctx.http.maxRetries,
      backoffMs: ctx.http.backoffMs,
      correlationId: ctx.correlationId,
      serviceName: 'UniFi Site Manager',
    });

    if (res.status === 401 || res.status === 403) {
      throw new UniFiAuthError(
        `UniFi GET ${url} returned ${res.status}. Check the API key.`,
        res.status,
      );
    }
    if (!res.ok) {
      throw new UniFiRequestError(
        `UniFi GET ${url} returned HTTP ${res.status}`,
        res.status,
      );
    }
    return (await res.json()) as T;
  }
}

/**
 * A site becomes a `${hostId}|${siteId}` row. Sites with no siteId, no
 * hostId, or a '|' in either id are skipped: the pipe would make the
 * composite id ambiguous.
 */
function toSiteOrgRow(
  site: UniFiSiteManagerSite,
  consoleNames: Map<string, string | null>,
): SourceOrgDto | null {
  const siteId = readString(site, ['siteId', 'site_id']);
  const hostId = readString(site, ['hostId', 'host_id']);
  if (!siteId || !hostId) return null;
  if (siteId.includes('|') || hostId.includes('|')) return null;
  const meta = site.meta ?? {};
  const name =
    readString(meta, ['desc']) ?? readString(meta, ['name']) ?? siteId;
  const hostName = consoleNames.get(hostId) ?? null;
  return {
    externalId: formatSiteOrgId(hostId, siteId),
    name,
    hint: hostName ? `on ${hostName}` : null,
  };
}

function parseConfig(raw: Record<string, unknown>): { baseUrl: string } {
  return unifiConfigSchema.parse(raw ?? {});
}

function pageItems<T>(body: UniFiPage<T>): T[] {
  return Array.isArray(body?.data) ? body.data : [];
}

function pageNextToken<T>(body: UniFiPage<T>): string | null {
  return firstString(body?.nextToken, body?.next_token);
}

function readString(
  source: Record<string, unknown> | null | undefined,
  keys: string[],
): string | null {
  if (!source) return null;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

/**
 * Flatten an upstream record onto a primitive-only field map. Optional
 * `parent` fields are appended last so the driver can stamp parent
 * context (host / site / console) without it getting overwritten by
 * a same-named primitive on the record itself.
 */
function flattenPrimitives(
  record: Record<string, unknown>,
  parent: Record<string, string | null>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (isPrimitive(value)) out[key] = value;
  }
  for (const [key, value] of Object.entries(parent)) {
    if (value !== null) out[key] = value;
  }
  return out;
}

function isPrimitive(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

function normalizeTimestamp(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1_000_000_000_000 ? value : value * 1_000;
    return new Date(ms).toISOString();
  }
  return null;
}

// Model-name heuristics. They come from UniFi model naming (UDM/UXG/UCG gateways,
// USW/USL/US- switches, U6/U7/UAP/E7 access points) and could NOT be verified
// against live hardware. Keep the lists short; an unlisted model is 'other'.
const UNIFI_GATEWAY_MODEL = /^(UDM|UDR|UXG|UCG|USG|UDW|UX7)/;
const UNIFI_SWITCH_MODEL = /^(USW|USL|US-|USMINI)|\bFLEX MINI\b|\bSWITCH\b/;
const UNIFI_ACCESS_POINT_MODEL = /^(U6|U7|UAP|E7|UK-ULTRA)|\bAP\b/;

/**
 * Classify a UniFi device as switch, access point, gateway or other.
 *
 * Order: a gateway model or shortname, or a `gateway` feature, first,
 * regardless of the other features (UDR, UDM-Pro and similar report a
 * built-in `accessPoint` and often `switching`, so features alone would
 * misclassify them). Then the features (`accessPoint`, then `switching`),
 * read from the list's array or the detail's object, then model/shortname prefixes. The
 * operator-chosen device `name` is never read. Never throws: anything that
 * is not an object is 'other'.
 */
export function classifyUnifiDeviceKind(fields: unknown): UniFiDeviceKind {
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return 'other';
  const record = fields as Record<string, unknown>;
  const names = [record.model, record.shortname]
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim().toUpperCase());
  const features = unifiFeatureNames(record.features);

  if (names.some((name) => UNIFI_GATEWAY_MODEL.test(name)) || features.includes('gateway')) {
    return 'gateway';
  }
  if (features.includes('accessPoint')) return 'accessPoint';
  if (features.includes('switching')) return 'switch';
  if (names.some((name) => UNIFI_SWITCH_MODEL.test(name))) return 'switch';
  if (names.some((name) => UNIFI_ACCESS_POINT_MODEL.test(name))) return 'accessPoint';
  return 'other';
}

/**
 * Feature names. The device list sends `features` as an array of strings
 * (`switching`, `accessPoint`, `gateway`); the device detail sends an object
 * whose keys are the same names. Anything else has none.
 */
function unifiFeatureNames(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((feature): feature is string => typeof feature === 'string');
  }
  if (typeof value === 'object' && value !== null) return Object.keys(value);
  return [];
}

/** A failed read that is unknown for this device, with the fixed note the section shows. */
function failedLookup(reason: string): Lookup<Record<string, unknown>> {
  return { ok: false, reason };
}

/** A kind resource keeps only its kind; `devices` (kind null) keeps every kind. */
function matchesDeviceKind(fields: Record<string, unknown>, kind: UniFiDeviceKind | null): boolean {
  return kind === null || fields.deviceKind === kind;
}

/**
 * Client filters for the clients resource, applied to a built client record's
 * fields. Each chosen filter drops the clients it does not keep; with no
 * filter set every client is kept. Pure: no I/O.
 */
export function matchesClientFilter(
  fields: Record<string, unknown>,
  filter: z.infer<typeof unifiFilterSchema>,
): boolean {
  if (filter.clientConnectionTypes?.length) {
    const apiType = typeof fields.type === 'string' ? fields.type.toUpperCase() : null;
    const connection = apiType === null ? undefined : UNIFI_CLIENT_TYPE_BY_CONNECTION.get(apiType);
    if (connection === undefined || !filter.clientConnectionTypes.includes(connection)) {
      return false;
    }
  }
  if (
    filter.excludeGuestClients &&
    typeof fields.accessType === 'string' &&
    fields.accessType.toUpperCase() === 'GUEST'
  ) {
    return false;
  }
  if (filter.requireClientName) {
    if (typeof fields.name !== 'string' || fields.name.trim() === '') return false;
  }
  return true;
}

function matchesFilter(
  fields: Record<string, unknown>,
  filter: z.infer<typeof unifiFilterSchema>,
  /**
   * Site mappings read the Network API, whose devices carry neither
   * `productLine` nor `isManaged`. There a filter only judges a device that
   * has the field; without this every device would be dropped.
   */
  onlyWhereFieldPresent = false,
): boolean {
  if (filter.productLines?.length) {
    const productLine = firstString(fields.productLine);
    if (productLine ? !filter.productLines.includes(productLine) : !onlyWhereFieldPresent) {
      return false;
    }
  }
  if (filter.managedOnly) {
    const isManaged = fields.isManaged;
    if (isManaged === undefined || isManaged === null) {
      if (!onlyWhereFieldPresent) return false;
    } else if (!(isManaged === true || isManaged === 'true')) {
      return false;
    }
  }
  return true;
}

/** Network Integration API root for one console, reached through Site Manager. */
function proxyBase(baseUrl: string, consoleId: string): string {
  return `${baseUrl.replace(
    /\/$/,
    '',
  )}/v1/connector/consoles/${encodeURIComponent(
    consoleId,
  )}/proxy/network/integration/v1`;
}

/** Network device keys renamed to the Site Manager keys the layouts use. */
const SITE_DEVICE_FIELD_RENAMES = new Map<string, string>([
  ['macAddress', 'mac'],
  ['ipAddress', 'ip'],
  ['state', 'status'],
  ['firmwareVersion', 'version'],
  ['firmwareUpdatable', 'updateAvailable'],
]);

/**
 * Rename Network device keys. A key whose target is already present is
 * kept under its own name rather than overwriting the existing value.
 */
function renameSiteDeviceFields(
  fields: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    const target = SITE_DEVICE_FIELD_RENAMES.get(key);
    const renamed =
      target !== undefined && !Object.prototype.hasOwnProperty.call(fields, target)
        ? target
        : key;
    out[renamed] = value;
  }
  return out;
}

function encodeSiteDeviceCursor(state: UniFiSiteDeviceCursor): string {
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64');
}

function decodeSiteDeviceCursor(
  cursor: string | null,
): UniFiSiteDeviceCursor | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64').toString('utf8'),
    ) as Partial<UniFiSiteDeviceCursor>;
    if (
      typeof parsed.networkSiteId === 'string' &&
      typeof parsed.smSiteId === 'string' &&
      typeof parsed.siteName === 'string' &&
      typeof parsed.offset === 'number' &&
      Number.isInteger(parsed.offset) &&
      parsed.offset >= 0
    ) {
      return {
        networkSiteId: parsed.networkSiteId,
        smSiteId: parsed.smSiteId,
        siteName: parsed.siteName,
        offset: parsed.offset,
        detailsAttempted:
          typeof parsed.detailsAttempted === 'number' &&
          Number.isInteger(parsed.detailsAttempted) &&
          parsed.detailsAttempted >= 0
            ? parsed.detailsAttempted
            : 0,
      };
    }
  } catch {
    // Invalid cursor: the caller resolves the site again from the start.
  }
  return null;
}

function encodeClientCursor(state: UniFiClientCursor): string {
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64');
}

function decodeClientCursor(cursor: string | null): UniFiClientCursor | null {
  if (!cursor) return null;
  try {
    const json = Buffer.from(cursor, 'base64').toString('utf8');
    const parsed = JSON.parse(json) as UniFiClientCursor;
    if (
      Array.isArray(parsed.siteIds) &&
      typeof parsed.siteIdx === 'number' &&
      typeof parsed.offset === 'number'
    ) {
      return {
        siteIds: parsed.siteIds,
        siteNames: parsed.siteNames ?? {},
        siteIdx: parsed.siteIdx,
        offset: parsed.offset,
      };
    }
  } catch {
    // Invalid cursor — fall back to a fresh walk.
  }
  return null;
}

const UNIFI_KNOWN_FIELDS: SourceFieldDto[] = [
  { key: 'name', label: 'Device name', hintType: 'TEXT', alwaysPresent: true },
  { key: 'model', label: 'Model', hintType: 'TEXT', alwaysPresent: true },
  { key: 'shortname', label: 'Short name', hintType: 'TEXT', alwaysPresent: false },
  { key: 'mac', label: 'MAC address', hintType: 'TEXT', alwaysPresent: true },
  { key: 'ip', label: 'IP address', hintType: 'IP_ADDRESS', alwaysPresent: false },
  {
    key: 'productLine',
    label: 'Product line',
    hintType: 'TEXT',
    alwaysPresent: false,
  },
  { key: 'status', label: 'Status', hintType: 'TEXT', alwaysPresent: false },
  { key: 'version', label: 'Firmware version', hintType: 'TEXT', alwaysPresent: false },
  {
    key: 'firmwareStatus',
    label: 'Firmware status',
    hintType: 'TEXT',
    alwaysPresent: false,
  },
  {
    key: 'updateAvailable',
    label: 'Update available',
    hintType: 'TEXT',
    alwaysPresent: false,
  },
  {
    key: 'isConsole',
    label: 'Is console',
    hintType: 'BOOLEAN',
    alwaysPresent: false,
  },
  {
    key: 'isManaged',
    label: 'Is managed',
    hintType: 'BOOLEAN',
    alwaysPresent: false,
  },
  {
    key: 'startupTime',
    label: 'Last boot',
    hintType: 'DATETIME',
    alwaysPresent: false,
  },
  {
    key: 'adoptionTime',
    label: 'Adopted at',
    hintType: 'DATETIME',
    alwaysPresent: false,
  },
  { key: 'note', label: 'Note', hintType: 'TEXT', alwaysPresent: false },
  { key: 'hostId', label: 'Host ID', hintType: 'TEXT', alwaysPresent: false },
  { key: 'hostName', label: 'Host name', hintType: 'TEXT', alwaysPresent: false },
  // Always set by the driver: switch, accessPoint, gateway or other.
  { key: 'deviceKind', label: 'Device kind', hintType: 'TEXT', alwaysPresent: true },
];

/**
 * Curated catalogue for the UniFi Network Integration API client list
 * endpoint (`GET /sites/{siteId}/clients`). The list endpoint exposes
 * a deliberately small field set; richer fields like `macAddress`
 * live on the per-client detail endpoint and require an extra HTTP
 * call per client per sync, which we deliberately avoid (operators
 * use `name` / `ipAddress` / `siteId` for the first-claim match key
 * and the sync record's UUID binding for everything thereafter).
 */
const UNIFI_CLIENT_KNOWN_FIELDS: SourceFieldDto[] = [
  { key: 'name', label: 'Client name', hintType: 'TEXT', alwaysPresent: false },
  { key: 'type', label: 'Connection type', hintType: 'TEXT', alwaysPresent: true },
  {
    key: 'ipAddress',
    label: 'IP address',
    hintType: 'IP_ADDRESS',
    alwaysPresent: false,
  },
  {
    key: 'connectedAt',
    label: 'Connected at',
    hintType: 'DATETIME',
    alwaysPresent: false,
  },
  {
    key: 'accessType',
    label: 'Access type',
    hintType: 'TEXT',
    alwaysPresent: false,
  },
  { key: 'siteId', label: 'UniFi site ID', hintType: 'TEXT', alwaysPresent: true },
  { key: 'siteName', label: 'UniFi site name', hintType: 'TEXT', alwaysPresent: false },
  {
    key: 'consoleId',
    label: 'UniFi console ID',
    hintType: 'TEXT',
    alwaysPresent: true,
  },
];
