import { FieldTypesRegistry } from '../field-types/field-types.registry.js';
import type { AssetsService } from './assets.service.js';

/**
 * In-memory People store for the match specs (test-only, kept out of the
 * build). It EVALUATES the where clauses the service sends (company, layout,
 * field values, bindings), so company scoping is tested rather than scripted.
 * Field strategies are the real ones; only the binding row the runner writes
 * is reproduced here. It names no driver behaviour: `writeOptions` supplies
 * what the runner would pass for a driver.
 */
export const LAYOUT = 'd0000000-0000-4000-8000-000000000001';
export const F = { name: 'f-name', email: 'f-email', phone: 'f-phone', job: 'f-job', oid: 'f-oid' };
export const OID_1 = 'aaaaaaaa-1111-4222-8333-444444444444';
export const OID_2 = 'bbbbbbbb-1111-4222-8333-444444444444';
const field = (id: string, slug: string, fieldType: string) => ({
  id, slug, fieldType, assetLayoutId: LAYOUT, name: slug, position: 0, isRequired: false, isPrimary: false,
  isUniquePerCompany: false, visibleToClients: true, options: {}, archivedAt: null,
});
const layout = {
  id: LAYOUT, name: 'People', archivedAt: null,
  fields: [field(F.name, 'name', 'TEXT'), field(F.email, 'email', 'EMAIL'), field(F.phone, 'phone', 'PHONE'), field(F.job, 'job_title', 'TEXT'), field(F.oid, 'entra_object_id', 'TEXT')],
};
export const FIELD_BY_SOURCE: Record<string, string> = { name: F.name, email: F.email, phone: F.phone, job_title: F.job, entra_object_id: F.oid };

export const DRIVERS = { 'microsoft-365': { integrationId: 'int-m365', resourceId: 'res-m365' }, halopsa: { integrationId: 'int-halo', resourceId: 'res-halo' }, 'google-workspace': { integrationId: 'int-google', resourceId: 'res-google' } };
export type Driver = keyof typeof DRIVERS;

export interface PeopleWorldOptions {
  Service: typeof AssetsService;
  coBindSources: readonly string[];
  /** Drivers whose Entra object id field is not mapped. */
  oidUnmapped?: Driver[];
  writeOptions: (driver: Driver, oidMapped: boolean) => object;
  /** Runs while a write takes an identity lock: what another transaction commits meanwhile. */
  onIdentityLock?: (key: string) => void | Promise<void>;
  /** The per-run index the runner keeps, when a test needs one that is already filled. */
  matchFirstIndexes?: Map<string, Map<string, string[]> | 'overflow'>;
  /** Answers the identity lock attempt; false = another transaction holds it. */
  identityLockFree?: (key: string) => boolean;
}

export function peopleWorld({ Service, coBindSources, oidUnmapped = [], writeOptions, onIdentityLock, identityLockFree = () => true, matchFirstIndexes }: PeopleWorldOptions) {
  const assets = new Map<string, any>();
  const values: any[] = [];
  const records: any[] = [];
  const versions: any[] = [];
  const lockKeys: string[] = [];
  let n = 0;
  const load = (a: any) => ({ ...a, fieldValues: values.filter((v) => v.assetId === a.id) });
  const eq = (want: any, got: any) => want === undefined || (want && typeof want === 'object' && 'in' in want ? want.in.includes(got) : want === got);
  const recordMatches = (w: any, r: any): boolean =>
    eq(w.integrationCompanyMappingId, r.integrationCompanyMappingId) && eq(w.resourceId, r.resourceId) && eq(w.companyId, r.companyId) &&
    eq(w.assetId, r.assetId) && eq(w.state, r.state) &&
    (w.companyMapping === undefined || (w.companyMapping.integrationId?.not !== undefined
      ? r.companyMapping.integrationId !== w.companyMapping.integrationId.not
      : r.companyMapping.integrationId === w.companyMapping.integrationId));
  const some = (w: any, assetId: string) => values.some((v) => v.assetId === assetId && eq(w.companyId, v.companyId) && eq(w.assetFieldId, v.assetFieldId) && w.OR.some((o: any) => o.value.equals === v.value));
  const KNOWN = new Set(['id', 'companyId', 'assetLayoutId', 'archivedAt', 'externalSource', 'externalId', 'AND', 'fieldValues', 'integrationSyncRecords', 'updatedAt', 'NOT']);
  const assetMatches = (w: any, a: any): boolean => {
    for (const key of Object.keys(w)) if (!KNOWN.has(key)) throw new Error(`fake store: unhandled where key ${key}`);
    return ['id', 'companyId', 'assetLayoutId', 'archivedAt', 'externalSource', 'externalId', 'updatedAt'].every((k) => k === 'id' && w.id?.not ? a.id !== w.id.not : eq(w[k], a[k])) &&
      (w.AND ?? []).every((c: any) => some(c.fieldValues.some, a.id)) &&
      (!w.fieldValues || some(w.fieldValues.some, a.id)) &&
      (!w.integrationSyncRecords || !records.some((r) => r.assetId === a.id && recordMatches(w.integrationSyncRecords.none, r)));
  };
  const client: any = {
    assetLayout: { findUnique: async () => layout },
    asset: {
      findUnique: async ({ where }: any) => (assets.has(where.id) ? load(assets.get(where.id)) : null),
      findFirst: async ({ where }: any) => { const a = [...assets.values()].find((x) => assetMatches(where, x)); return a ? load(a) : null; },
      findMany: async ({ where, take }: any) => [...assets.values()].filter((a) => assetMatches(where, a)).slice(0, take ?? 1e9).map(load),
      create: async ({ data }: any) => { n += 1; const a = { id: `asset-${n}`, archivedAt: null, updatedAt: new Date(n), ...data }; assets.set(a.id, a); return a; },
      updateMany: async ({ where, data }: any) => { const hit = [...assets.values()].filter((a) => assetMatches(where, a)); for (const a of hit) { n += 1; Object.assign(a, data, { updatedAt: new Date(n) }); } return { count: hit.length }; },
    },
    assetFieldValue: {
      upsert: async ({ where, create, update }: any) => {
        const k = where.assetId_assetFieldId;
        const row = values.find((v) => v.assetId === k.assetId && v.assetFieldId === k.assetFieldId);
        if (row) Object.assign(row, update); else values.push({ ...create });
      },
      deleteMany: async ({ where }: any) => { for (let i = values.length - 1; i >= 0; i -= 1) if (values[i].assetId === where.assetId && values[i].assetFieldId === where.assetFieldId) values.splice(i, 1); },
      findFirst: async () => null,
      findMany: async ({ where }: any) => values
        .filter((v) => v.assetId === where.assetId && (where.companyId === undefined || v.companyId === where.companyId))
        .map((v) => ({ assetFieldId: v.assetFieldId, value: v.value })),
    },
    assetVersion: {
      aggregate: async ({ where }: any) => {
        const mine = versions.filter((v) => v.assetId === where.assetId && (where.companyId === undefined || v.companyId === where.companyId));
        return { _max: { version: mine.length ? mine.reduce((m, v) => (v.version > m ? v.version : m), 0) : null } };
      },
      createMany: async ({ data }: any) => { for (const row of data) versions.push({ ...row }); return { count: data.length }; },
      create: async ({ data }: any) => { versions.push({ ...data }); return { ...data }; },
    },
    integrationSyncRecord: {
      findUnique: async ({ where }: any) => {
        const k = where.integrationCompanyMappingId_resourceId_externalId;
        return records.find((r) => r.integrationCompanyMappingId === k.integrationCompanyMappingId && r.resourceId === k.resourceId && r.externalId === k.externalId) ?? null;
      },
      findFirst: async ({ where }: any) => records.find((r) => recordMatches(where, r)) ?? null,
      findMany: async ({ where }: any) => records.filter((r) => recordMatches(where, r)),
    },
    upload: { updateMany: async () => ({ count: 0 }) },
    tag: { findMany: async () => [] },
    $executeRaw: async () => 1,
    $queryRaw: async (_sql: unknown, key: string) => {
      lockKeys.push(key);
      await onIdentityLock?.(key);
      return [{ locked: identityLockFree(key) }];
    },
  };
  client.$transaction = (cb: (tx: unknown) => unknown) => cb(client);
  const audit = { assertIntegrationActor: async () => undefined, logWithClient: async () => undefined };
  const service = new Service(client, audit as never, new FieldTypesRegistry() as never, {} as never, {} as never, { upsertAsset: async () => undefined } as never, {} as never, {} as never, {} as never);

  async function sync(driver: Driver, company: string, sourceId: string, fields: Record<string, unknown>, syncDirection: 'source_wins' | 'preserve_manual' = 'source_wins') {
    const d = DRIVERS[driver];
    const mappingId = `map-${driver}-${company}`;
    const externalId = `${company}:users:${sourceId}`;
    const oidMapped = !oidUnmapped.includes(driver);
    const mapped = Object.entries(fields).filter(([k]) => FIELD_BY_SOURCE[k] && (oidMapped || k !== 'entra_object_id'));
    const existing = records.find((r) => r.integrationCompanyMappingId === mappingId && r.externalId === externalId);
    const result = await service.writeFromIntegration({
      // One transaction per sync: locks end with it.
      tx: { ...client }, ...(matchFirstIndexes ? { matchFirstIndexes } : {}), companyId: company, integrationId: d.integrationId, integrationCompanyMappingId: mappingId, resourceId: d.resourceId,
      auditActorId: 'actor', dryRun: false, externalId, externalSource: driver, existingTargetId: existing?.assetId ?? null, ...(existing?.adopted ? { keepTargetName: true } : {}),
      name: String(fields['name']), assetLayoutId: LAYOUT, matchKeyFieldIds: [F.email], claimUnboundMatch: true, coBindSources,
      recordFieldDiffs: true, ...writeOptions(driver, oidMapped),
      fieldValues: mapped.map(([k, value]) => ({ targetFieldId: FIELD_BY_SOURCE[k]!, value, syncDirection })),
      previousFieldChecksums: existing?.lastSyncedFieldChecksums ?? {},
    });
    if (result.change === 'blocked') {
      // As the runner does: the binding stays, marked blocked, with its old checksums.
      if (existing) { existing.state = 'blocked'; existing.provenance = { ...existing.provenance, state: 'blocked' }; }
      return result;
    }
    if (!existing) {
      records.push({
        integrationCompanyMappingId: mappingId, resourceId: d.resourceId, externalId, companyId: company, assetId: result.targetId, targetKind: 'asset', state: 'active', adopted: result.adopted === true,
        lastSyncedFieldChecksums: result.fieldChecksums, resource: { integrationId: d.integrationId, resourceKey: 'users' },
        companyMapping: { integrationId: d.integrationId, externalOrgId: company, integration: { driver } },
        provenance: { integrationId: d.integrationId, externalOrgId: company, resourceKey: 'users', externalId, ownership: 'breeze', state: 'active' },
      });
    } else {
      Object.assign(existing, { state: 'active', provenance: { ...existing.provenance, state: 'active' } });
      if (result.fieldChecksums) existing.lastSyncedFieldChecksums = result.fieldChecksums;
    }
    return result;
  }
  const value = (assetId: string, fieldId: string) => values.find((v) => v.assetId === assetId && v.assetFieldId === fieldId)?.value;
  function setValue(assetId: string, fieldId: string, v: unknown) {
    const row = values.find((x) => x.assetId === assetId && x.assetFieldId === fieldId);
    if (row) row.value = v; else values.push({ assetId, assetFieldId: fieldId, companyId: assets.get(assetId).companyId, value: v });
    const a = assets.get(assetId); n += 1; a.updatedAt = new Date(n);
  }
  return { assets, records, lockKeys, sync, value, setValue };
}

