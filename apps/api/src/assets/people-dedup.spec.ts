import { IntegrationDriverRegistry } from '../integrations/drivers/integration-driver.registry.js';
import { userEmail, userStandardFields as m365Fields } from '../integrations/drivers/microsoft-365/microsoft-365.sections.js';
import { normalizeEmail, userStandardFields as haloFields } from '../integrations/drivers/halopsa/halopsa.sections.js';
import { withFieldOrders } from '../integrations/integration-sync-runner.service.js';
import { resolveIntegrationPriority } from '@weavestream/shared';
import { F, FIELD_BY_SOURCE, LAYOUT, OID_1, OID_2, peopleWorld, type Driver, type PeopleWorldOptions } from './people-world.testing.js';

jest.mock('../uploads/uploads.service.js', () => ({ UploadsService: class UploadsService {} }));

let AssetsService: typeof import('./assets.service.js').AssetsService;
let assetFieldChecksum: typeof import('./assets.service.js').assetFieldChecksum;
beforeAll(async () => { ({ AssetsService, assetFieldChecksum } = await import('./assets.service.js')); });

/**
 * One person, one asset across Microsoft 365 and Halo, with the drivers' own
 * field builders and descriptors over the store in people-world.testing.ts.
 */
const registry = new IntegrationDriverRegistry();
const coBindSources = registry.list().filter((d) => d.resources.some((r) => (r.standardFields?.length ?? 0) > 0)).map((d) => d.key);
const usersOf = (driver: Driver) => registry.list().find((d) => d.key === driver)!.resources.find((r) => r.key === 'users')!;

function world(reverseOrder = false, oidUnmapped: Driver[] = [], lock: Pick<PeopleWorldOptions, 'onIdentityLock' | 'identityLockFree' | 'matchFirstIndexes'> = {}) {
  const order = resolveIntegrationPriority(reverseOrder ? ['halopsa', 'microsoft-365'] : null, registry.list().map((d) => d.key));
  return peopleWorld({
    Service: AssetsService, coBindSources, oidUnmapped, ...lock,
    // As the runner builds it, from the registered drivers' descriptors.
    writeOptions: (driver, oidMapped) => ({
      ...(usersOf(driver).identityGuardField
        ? { identityGuard: { ...(oidMapped ? { fieldId: F.oid } : {}), unverifiedFillsBlanksOnly: usersOf(driver).unverifiedFillsBlanksOnly === true } }
        : {}),
      priority: withFieldOrders({ driver, order }, Object.entries(FIELD_BY_SOURCE).map(([sourceField, id]) => ({ sourceField, targetField: { id } })), registry.list()),
    }),
  });
}

/** Field bags exactly as the two drivers build them. */
const m365 = (u: Record<string, unknown>) => ({ name: u['displayName'], email: userEmail(u as never) ?? null, ...m365Fields(u as never) });
const halo = (u: Record<string, unknown>) => ({ name: u['name'], email: normalizeEmail(u['emailaddress']) ?? null, ...haloFields(u as never) });
const M365_ALEX = m365({ id: OID_1, displayName: 'Alex M365', mail: 'Alex@Example.com', jobTitle: 'Engineer', businessPhones: ['+442079460001'] });
const HALO_ALEX = halo({ name: 'Alex Halo', emailaddress: ' ALEX@example.com ', azureoid: OID_1.toUpperCase(), phonenumber: '+442079460002' });

describe.each([['Microsoft 365 first', false], ['Halo first', true]])('same email, same object id (%s)', (_label, haloFirst) => {
  it('ends as one asset with two sync records', async () => {
    const w = world();
    const steps: Array<[Driver, string, Record<string, unknown>]> = [['microsoft-365', 'm1', M365_ALEX], ['halopsa', '501', HALO_ALEX]];
    if (haloFirst) steps.reverse();
    for (const [driver, id, fields] of steps) expect((await w.sync(driver, 'co-a', id, fields)).change).not.toBe('blocked');
    expect(w.assets.size).toBe(1);
    expect(w.records).toHaveLength(2);
    expect(new Set(w.records.map((r) => r.assetId)).size).toBe(1);
    expect(new Set(w.records.map((r) => r.companyMapping.integration.driver))).toEqual(new Set(['microsoft-365', 'halopsa']));
  });

  it('settles on Microsoft 365 for name and job title and on Halo for phone', async () => {
    const w = world();
    const steps: Array<[Driver, string, Record<string, unknown>]> = [['microsoft-365', 'm1', M365_ALEX], ['halopsa', '501', HALO_ALEX]];
    if (haloFirst) steps.reverse();
    // Two rounds: the result must be stable, not last-writer-wins.
    for (let round = 0; round < 2; round += 1) for (const [driver, id, fields] of steps) await w.sync(driver, 'co-a', id, fields);
    const id = [...w.assets.keys()][0]!;
    expect(w.value(id, F.name)).toBe('Alex M365');
    expect(w.value(id, F.job)).toBe('Engineer');
    expect(w.value(id, F.phone)).toBe('+442079460002');
  });
});

describe('identity guard', () => {
  it.each([['microsoft-365', 'halopsa'], ['halopsa', 'microsoft-365']] as Array<[Driver, Driver]>)('%s then %s: same email, different object ids is a conflict, not a merge', async (first, second) => {
    const w = world();
    const a = { name: 'One', email: 'shared@example.com', entra_object_id: OID_1 };
    const b = { name: 'Two', email: 'shared@example.com', entra_object_id: OID_2 };
    await w.sync(first, 'co-a', '1', a);
    const before = JSON.stringify([...w.assets.values()]);
    const result = await w.sync(second, 'co-a', '2', b);
    expect(result).toMatchObject({ change: 'blocked', gap: { kind: 'ambiguous', details: { reasonCode: 'identity_conflict' } } });
    expect(JSON.stringify([...w.assets.values()])).toBe(before);
    expect(w.records).toHaveLength(1);
    expect(w.value([...w.assets.keys()][0]!, F.oid)).toBe(OID_1);
  });

  it('ids that appear later and differ: whichever comes first, the Microsoft 365 id is stored and Halo conflicts', async () => {
    for (const haloFirst of [true, false]) {
      const w = world();
      await w.sync('microsoft-365', 'co-a', 'm1', { name: 'One', email: 'shared@example.com' });
      const { targetId } = await w.sync('halopsa', 'co-a', '501', { name: 'Two', email: 'shared@example.com', phone: '+442079460002' });
      const m365 = () => w.sync('microsoft-365', 'co-a', 'm1', { name: 'One', email: 'shared@example.com', phone: '+442079460001', entra_object_id: OID_1 });
      const halo = () => w.sync('halopsa', 'co-a', '501', { name: 'Two', email: 'shared@example.com', phone: '+442079460002', entra_object_id: OID_2 });
      if (haloFirst) await halo();
      await m365();
      expect(await halo()).toMatchObject({ change: 'blocked', gap: { details: { reasonCode: 'identity_conflict' } } });
      expect(w.assets.size).toBe(1);
      expect([w.value(targetId, F.name), w.value(targetId, F.oid), w.value(targetId, F.phone)]).toEqual(['One', OID_1, '+442079460001']);
    }
  });

  it('a second Halo user with the email of a joined person is its own asset', async () => {
    const w = world();
    const { targetId } = await w.sync('microsoft-365', 'co-a', 'm1', { name: 'One', email: 'shared@example.com', entra_object_id: OID_1 });
    await w.sync('halopsa', 'co-a', '501', { name: 'One', email: 'shared@example.com', entra_object_id: OID_1 });
    const other = await w.sync('halopsa', 'co-a', '502', { name: 'Two', email: 'shared@example.com', entra_object_id: OID_2 });
    expect(other.targetId).not.toBe(targetId);
    expect([w.value(targetId, F.name), w.value(targetId, F.oid)]).toEqual(['One', OID_1]);
  });

  it('a missing object id on either side is not a conflict', async () => {
    const w = world();
    await w.sync('microsoft-365', 'co-a', 'm1', M365_ALEX);
    const { entra_object_id: _oid, ...noOid } = HALO_ALEX as Record<string, unknown>;
    await w.sync('halopsa', 'co-a', '501', noOid);
    expect(w.assets.size).toBe(1);
  });

  it('different email, same object id: its own asset plus a suggestion, never a merge', async () => {
    const w = world();
    const first = await w.sync('microsoft-365', 'co-a', 'm1', M365_ALEX);
    const result = await w.sync('halopsa', 'co-a', '501', { ...HALO_ALEX, email: 'alex.other@example.com' });
    expect(result).toMatchObject({ change: 'created', sameIdentityCandidates: [first.targetId] });
    expect(result.targetId).not.toBe(first.targetId);
    expect(w.assets.size).toBe(2);
  });
});

describe('scope', () => {
  it('never matches or suggests across companies', async () => {
    const w = world();
    await w.sync('microsoft-365', 'co-a', 'm1', M365_ALEX);
    const result = await w.sync('halopsa', 'co-b', '501', HALO_ALEX);
    expect(result.change).toBe('created');
    expect(result.sameIdentityCandidates).toBeUndefined();
    expect([...w.assets.values()].map((a) => a.companyId).sort()).toEqual(['co-a', 'co-b']);
  });

  it('a Halo user without email matches only its own Halo id inside the company', async () => {
    const w = world();
    const noEmail = halo({ name: 'No Email', emailaddress: '' });
    const a = await w.sync('halopsa', 'co-a', '777', noEmail);
    const again = await w.sync('halopsa', 'co-a', '777', noEmail);
    const otherPerson = await w.sync('halopsa', 'co-a', '778', halo({ name: 'No Email', emailaddress: '' }));
    const otherCompany = await w.sync('halopsa', 'co-b', '777', noEmail);
    expect(again.targetId).toBe(a.targetId);
    expect(new Set([a.targetId, otherPerson.targetId, otherCompany.targetId]).size).toBe(3);
  });
});

describe('unverified joins (same email, no proof it is the same account)', () => {
  const M = m365({ id: OID_1, displayName: 'Alex M365', mail: 'alex@example.com', jobTitle: 'Engineer', businessPhones: ['+442079460001'] });
  const M_NO_PHONE = m365({ id: OID_1, displayName: 'Alex M365', mail: 'alex@example.com', jobTitle: 'Engineer' });
  const H = (over: Record<string, unknown> = {}) => halo({ name: 'Alex Halo', emailaddress: 'alex@example.com', phonenumber: '+442079460002', ...over });
  const only = (w: ReturnType<typeof world>) => { expect(w.assets.size).toBe(1); return [...w.assets.keys()][0]!; };

  it.each([[false], [true]])('a Halo user without an object id joins but never overwrites (Halo higher in the order: %s)', async (haloFirstInOrder) => {
    const w = world(haloFirstInOrder);
    await w.sync('microsoft-365', 'co-a', 'm1', M);
    for (let i = 0; i < 3; i += 1) {
      await w.sync('halopsa', 'co-a', '501', H());
      await w.sync('microsoft-365', 'co-a', 'm1', M);
    }
    const id = only(w);
    expect(w.records).toHaveLength(2);
    expect([w.value(id, F.name), w.value(id, F.phone), w.value(id, F.oid)]).toEqual(['Alex M365', '+442079460001', OID_1]);
  });

  it('reports what it did not write as a difference', async () => {
    const w = world();
    await w.sync('microsoft-365', 'co-a', 'm1', M);
    const r = await w.sync('halopsa', 'co-a', '501', H());
    expect(Object.keys(r.fieldDiffs ?? {}).sort()).toEqual([F.name, F.phone].sort());
  });

  it('fills an empty field, may update its own value, and gives way to Microsoft 365', async () => {
    const w = world();
    await w.sync('microsoft-365', 'co-a', 'm1', M_NO_PHONE);
    await w.sync('halopsa', 'co-a', '501', H());
    const id = only(w);
    expect(w.value(id, F.phone)).toBe('+442079460002');
    await w.sync('halopsa', 'co-a', '501', H({ phonenumber: '+442079460003' }));
    expect(w.value(id, F.phone)).toBe('+442079460003');
    // The directory account gets a phone: the preference for Halo does not apply.
    for (let i = 0; i < 2; i += 1) {
      await w.sync('microsoft-365', 'co-a', 'm1', M);
      await w.sync('halopsa', 'co-a', '501', H({ phonenumber: '+442079460004' }));
    }
    expect(w.value(id, F.phone)).toBe('+442079460001');
  });

  it('never overwrites a hand edit, even one it would have owned', async () => {
    const w = world();
    await w.sync('microsoft-365', 'co-a', 'm1', M_NO_PHONE);
    await w.sync('halopsa', 'co-a', '501', H());
    const id = only(w);
    w.setValue(id, F.phone, '+442079469999');
    await w.sync('halopsa', 'co-a', '501', H({ phonenumber: '+442079460005' }));
    expect(w.value(id, F.phone)).toBe('+442079469999');
  });

  it('an operator-created person is joined without overwriting what was typed', async () => {
    const w = world();
    w.assets.set('manual', { id: 'manual', companyId: 'co-a', assetLayoutId: LAYOUT, name: 'Typed Name', archivedAt: null, updatedAt: new Date(0), externalId: null, externalSource: null });
    w.setValue('manual', F.email, 'alex@example.com');
    w.setValue('manual', F.phone, '+442079468888');
    for (let i = 0; i < 2; i += 1) await w.sync('halopsa', 'co-a', '501', H({ phonenumber: i ? '+442079460006' : '+442079468888' }));
    expect(only(w)).toBe('manual');
    expect(w.value('manual', F.phone)).toBe('+442079468888');
    expect(w.value('manual', F.name)).toBe('Alex Halo');
  });

  it.each([[['microsoft-365']], [['halopsa']], [['microsoft-365', 'halopsa']]] as Driver[][][])('an unmapped object id is unverified (%s)', async (unmapped) => {
    const w = world(false, unmapped);
    await w.sync('microsoft-365', 'co-a', 'm1', M);
    for (let i = 0; i < 3; i += 1) await w.sync('halopsa', 'co-a', '501', H({ azureoid: OID_1 }));
    const id = only(w);
    expect([w.value(id, F.name), w.value(id, F.phone)]).toEqual(['Alex M365', '+442079460001']);
    // A joining source never vouches for itself by writing the id it is checked against.
    if (unmapped.includes('microsoft-365')) expect(w.value(id, F.oid)).toBeUndefined();
  });

  it('an id the record brings itself never makes it verified, and is not written to a person it joined', async () => {
    const w = world();
    w.assets.set('manual', { id: 'manual', companyId: 'co-a', assetLayoutId: LAYOUT, name: 'Typed Name', archivedAt: null, updatedAt: new Date(0), externalId: null, externalSource: null });
    w.setValue('manual', F.email, 'alex@example.com');
    w.setValue('manual', F.phone, '+442079468888');
    for (let i = 0; i < 3; i += 1) await w.sync('halopsa', 'co-a', '501', H({ azureoid: OID_1 }));
    expect(w.value('manual', F.oid)).toBeUndefined();
    expect(w.value('manual', F.phone)).toBe('+442079468888');
  });

  it('an id a person typed does verify it, and keeps doing so', async () => {
    const w = world();
    w.assets.set('manual', { id: 'manual', companyId: 'co-a', assetLayoutId: LAYOUT, name: 'Typed Name', archivedAt: null, updatedAt: new Date(0), externalId: null, externalSource: null });
    w.setValue('manual', F.email, 'alex@example.com');
    w.setValue('manual', F.oid, OID_1);
    for (const n of ['2', '3', '4']) {
      await w.sync('halopsa', 'co-a', '501', H({ azureoid: OID_1, phonenumber: `+44207946000${n}` }));
      w.setValue('manual', F.name, 'Typed again');
    }
    await w.sync('halopsa', 'co-a', '501', H({ azureoid: OID_1 }));
    // source_wins and verified: the field follows the source.
    expect(w.value('manual', F.name)).toBe('Alex Halo');
  });

  it('preferred fields do not apply against an integration that has no identity to compare', async () => {
    const w = world();
    const { phone: _p, ...noPhone } = H() as Record<string, unknown>;
    await w.sync('halopsa', 'co-a', '501', noPhone);
    for (let i = 0; i < 2; i += 1) {
      await w.sync('google-workspace', 'co-a', 'g1', { name: 'Alex Google', email: 'alex@example.com', phone: '+442079460009' });
      await w.sync('halopsa', 'co-a', '501', H({ azureoid: OID_1 }));
    }
    expect(w.value(only(w), F.phone)).toBe('+442079460009');
  });

  it('Halo first, then Microsoft 365: Microsoft 365 wins name and job title, and phone by the plain order', async () => {
    const w = world();
    await w.sync('halopsa', 'co-a', '501', H());
    for (let i = 0; i < 3; i += 1) {
      await w.sync('microsoft-365', 'co-a', 'm1', M);
      await w.sync('halopsa', 'co-a', '501', H());
      const id = only(w);
      expect([w.value(id, F.name), w.value(id, F.job), w.value(id, F.phone), w.value(id, F.oid)]).toEqual(['Alex M365', 'Engineer', '+442079460001', OID_1]);
    }
  });

  it('Halo first and higher in the order: still never overwrites what Microsoft 365 wrote, and nothing flips', async () => {
    const w = world(true);
    const { phone: _p, ...noPhone } = H() as Record<string, unknown>;
    await w.sync('halopsa', 'co-a', '501', noPhone);
    for (let i = 0; i < 3; i += 1) {
      await w.sync('microsoft-365', 'co-a', 'm1', M);
      await w.sync('halopsa', 'co-a', '501', H());
      expect(w.value(only(w), F.phone)).toBe('+442079460001');
    }
  });

  it('a blank Halo filled stays Halo\'s when the operator put Halo above Microsoft 365', async () => {
    const w = world(true);
    await w.sync('microsoft-365', 'co-a', 'm1', M_NO_PHONE);
    await w.sync('halopsa', 'co-a', '501', H());
    for (let i = 0; i < 2; i += 1) { await w.sync('microsoft-365', 'co-a', 'm1', M); await w.sync('halopsa', 'co-a', '501', H()); }
    expect(w.value(only(w), F.phone)).toBe('+442079460002');
  });

  it('only Halo users opt into fill-blanks-only; Halo and Microsoft 365 users both detect conflicts', () => {
    const all = registry.list().flatMap((d) => d.resources.map((r) => [`${d.key}/${r.key}`, r] as const));
    expect(all.filter(([, r]) => r.unverifiedFillsBlanksOnly).map(([k]) => k)).toEqual(['halopsa/users']);
    expect(all.filter(([, r]) => r.identityGuardField).map(([k]) => k).sort()).toEqual(['halopsa/users', 'microsoft-365/users']);
  });

  it('an id-less owner never overwrites a value the other integration filled', async () => {
    const w = world();
    const { phone: _p, ...noPhone } = H() as Record<string, unknown>;
    await w.sync('halopsa', 'co-a', '501', noPhone);
    await w.sync('microsoft-365', 'co-a', 'm1', M);
    await w.sync('halopsa', 'co-a', '501', H());
    expect(w.value(only(w), F.phone)).toBe('+442079460001');
  });

  it('becomes verified when a matching object id appears on a bound record, and preferred fields then apply', async () => {
    const w = world();
    await w.sync('microsoft-365', 'co-a', 'm1', M);
    await w.sync('halopsa', 'co-a', '501', H());
    for (let i = 0; i < 2; i += 1) {
      await w.sync('halopsa', 'co-a', '501', H({ azureoid: OID_1 }));
      await w.sync('microsoft-365', 'co-a', 'm1', M);
    }
    const id = only(w);
    expect([w.value(id, F.name), w.value(id, F.phone)]).toEqual(['Alex M365', '+442079460002']);
  });

  it('stops being verified when the object id goes away', async () => {
    const w = world();
    await w.sync('microsoft-365', 'co-a', 'm1', M);
    for (let i = 0; i < 2; i += 1) await w.sync('halopsa', 'co-a', '501', H({ azureoid: OID_1 }));
    await w.sync('halopsa', 'co-a', '501', H({ phonenumber: '+442079460002' }));
    await w.sync('microsoft-365', 'co-a', 'm1', M);
    // Halo no longer proves the account: its phone gives way to the directory's.
    expect(w.value(only(w), F.phone)).toBe('+442079460001');
  });

  it('a different object id appearing on a bound record stops its writes and is a conflict, until it matches again', async () => {
    const w = world();
    await w.sync('microsoft-365', 'co-a', 'm1', M);
    await w.sync('halopsa', 'co-a', '501', H());
    const before = JSON.stringify([...w.assets.values()]);
    const r = await w.sync('halopsa', 'co-a', '501', H({ azureoid: OID_2, phonenumber: '+442079460007' }));
    expect(r).toMatchObject({ change: 'blocked', gap: { details: { reasonCode: 'identity_conflict' } } });
    expect(JSON.stringify([...w.assets.values()])).toBe(before);
    // The other side is not stopped by it.
    expect((await w.sync('microsoft-365', 'co-a', 'm1', { ...M, job_title: 'Lead' })).change).toBe('updated');
    expect((await w.sync('halopsa', 'co-a', '501', H({ azureoid: OID_1 }))).change).not.toBe('blocked');
  });

  it('a verified record whose object id changes is a conflict, and its old preference ends', async () => {
    const w = world();
    await w.sync('microsoft-365', 'co-a', 'm1', M);
    for (let i = 0; i < 2; i += 1) { await w.sync('halopsa', 'co-a', '501', H({ azureoid: OID_1 })); await w.sync('microsoft-365', 'co-a', 'm1', M); }
    expect(w.value(only(w), F.phone)).toBe('+442079460002');
    expect((await w.sync('halopsa', 'co-a', '501', H({ azureoid: OID_2 }))).change).toBe('blocked');
    await w.sync('microsoft-365', 'co-a', 'm1', M);
    expect(w.value(only(w), F.phone)).toBe('+442079460001');
  });
});

describe('an unverified record never plants an object id', () => {
  const H = (over: Record<string, unknown> = {}) => halo({ name: 'Alex Halo', emailaddress: 'alex@example.com', azureoid: OID_2, ...over });
  const M = m365({ id: OID_1, displayName: 'Alex M365', mail: 'alex@example.com' });

  it('not on a person an operator created, even with no other integration there, so the true Microsoft record still joins', async () => {
    const w = world();
    const id = 'manual-1';
    w.assets.set(id, { id, companyId: 'co-a', assetLayoutId: LAYOUT, name: 'Alex', externalSource: null, externalId: null, archivedAt: null, updatedAt: new Date(0) });
    w.setValue(id, F.email, 'alex@example.com');
    for (let i = 0; i < 2; i += 1) expect((await w.sync('halopsa', 'co-a', '501', H())).targetId).toBe(id);
    expect(w.value(id, F.oid)).toBeUndefined();
    expect(w.records[0].lastSyncedFieldChecksums).not.toHaveProperty(F.oid);

    const joined = await w.sync('microsoft-365', 'co-a', 'm1', M);
    expect(joined).toMatchObject({ targetId: id });
    expect(joined.change).not.toBe('blocked');
    expect(w.value(id, F.oid)).toBe(OID_1);
    // The wrong id stops Halo, not Microsoft 365.
    expect((await w.sync('halopsa', 'co-a', '501', H())).change).toBe('blocked');
    expect((await w.sync('microsoft-365', 'co-a', 'm1', M)).change).not.toBe('blocked');
    expect(w.value(id, F.oid)).toBe(OID_1);
  });

  it('but still writes it on an asset it created, where a verified Microsoft record then takes over', async () => {
    const w = world();
    const { targetId } = await w.sync('halopsa', 'co-a', '501', H({ azureoid: OID_1 }));
    expect(w.value(targetId, F.oid)).toBe(OID_1);
    await w.sync('halopsa', 'co-a', '501', H({ azureoid: OID_1 }));
    for (let i = 0; i < 2; i += 1) expect((await w.sync('microsoft-365', 'co-a', 'm1', M)).targetId).toBe(targetId);
    expect(w.assets.size).toBe(1);
    expect(w.value(targetId, F.name)).toBe('Alex M365');
    const m = w.records.find((r) => r.companyMapping.integration.driver === 'microsoft-365');
    expect(m.lastSyncedFieldChecksums[F.oid]).toBe(assetFieldChecksum(OID_1));
  });
});

describe('identity lock', () => {
  /** Microsoft 365 commits a different object id on the asset while Halo waits for the lock. */
  const m365Commits = (w: ReturnType<typeof world>, assetId: string) => {
    if (w.records.some((r) => r.companyMapping.integration.driver === 'microsoft-365')) return;
    w.records.push({
      integrationCompanyMappingId: 'map-microsoft-365-co-a', resourceId: 'res-m365', externalId: 'co-a:users:m1', companyId: 'co-a', assetId, targetKind: 'asset', state: 'active',
      lastSyncedFieldChecksums: { [F.oid]: assetFieldChecksum(OID_2) },
      companyMapping: { integrationId: 'int-m365', externalOrgId: 'co-a', integration: { driver: 'microsoft-365' } },
    });
    w.setValue(assetId, F.oid, OID_2);
  };

  it('reads the asset and the other bindings again once it holds the lock', async () => {
    let commit = false;
    const w: ReturnType<typeof world> = world(false, [], { onIdentityLock: (key) => { if (commit && key.startsWith('identity:')) m365Commits(w, key.slice('identity:'.length)); } });
    const { targetId } = await w.sync('halopsa', 'co-a', '501', HALO_ALEX);
    commit = true;
    const result = await w.sync('halopsa', 'co-a', '501', { ...HALO_ALEX, name: 'Renamed' });
    expect(result).toMatchObject({ change: 'blocked', gap: { details: { reasonCode: 'identity_conflict' } } });
    expect(w.value(targetId, F.name)).not.toBe('Renamed');
    expect(w.value(targetId, F.oid)).toBe(OID_2);
  });

  it('is one key per asset, whichever integration asks', async () => {
    const w = world();
    const { targetId } = await w.sync('microsoft-365', 'co-a', 'm1', M365_ALEX);
    await w.sync('halopsa', 'co-a', '501', HALO_ALEX);
    await w.sync('microsoft-365', 'co-a', 'm1', M365_ALEX);
    const assetKeys = w.lockKeys.filter((k) => k.startsWith('identity:'));
    expect([...new Set(assetKeys)]).toEqual([`identity:${targetId}`]);
    expect(assetKeys).toHaveLength(2);
  });

  it('writes nothing while another transaction holds it, and the page is retried, not marked blocked', async () => {
    let free = true;
    const w = world(false, [], { identityLockFree: () => free });
    const { targetId } = await w.sync('microsoft-365', 'co-a', 'm1', M365_ALEX);
    free = false;
    const result = await w.sync('halopsa', 'co-a', '501', HALO_ALEX);
    expect(result).toMatchObject({ change: 'blocked', gap: { kind: 'synchronization_error', details: { reasonCode: 'identity_lock_busy' } } });
    expect(w.value(targetId, F.name)).toBe('Alex M365');
  });

  const KEY = `identity-key:co-a:${F.email}:alex@example.com`;

  it('is taken on the match value before anything is created, and is the same key for every integration and spelling', async () => {
    const w = world();
    await w.sync('microsoft-365', 'co-a', 'm1', M365_ALEX);
    await w.sync('halopsa', 'co-b', '501', HALO_ALEX);
    await w.sync('halopsa', 'co-a', '501', HALO_ALEX);
    expect(w.lockKeys.filter((k) => k.startsWith('identity-key:'))).toEqual([KEY, KEY.replace('co-a', 'co-b'), KEY]);
  });

  it.each([['lower', 'alex@example.com'], ['mixed', 'aLeX@example.com']])('joins the person another integration creates while the key lock is awaited (stored in %s case)', async (_label, stored) => {
    let raced = false;
    // The per-run index was built before the other integration committed.
    const matchFirstIndexes = new Map();
    const w: ReturnType<typeof world> = world(false, [], {
      matchFirstIndexes,
      onIdentityLock: async (key) => {
        if (raced || !key.startsWith('identity-key:')) return;
        raced = true;
        const made = await w.sync('microsoft-365', 'co-a', 'm1', M365_ALEX);
        w.setValue(made.targetId, F.email, stored);
        for (const mode of ['manual', 'cobind']) matchFirstIndexes.set([mode, 'co-a', LAYOUT, 'map-halopsa-co-a', 'res-halo', F.email].join('|'), new Map());
      },
    });
    const result = await w.sync('halopsa', 'co-a', '501', HALO_ALEX);
    expect(w.assets.size).toBe(1);
    expect(w.records.map((r) => r.assetId)).toEqual([result.targetId, result.targetId]);
  });

  it('creates nothing while another transaction holds the match value, and the page is retried', async () => {
    const w = world(false, [], { identityLockFree: (key) => !key.startsWith('identity-key:') });
    const result = await w.sync('halopsa', 'co-a', '501', HALO_ALEX);
    expect(result).toMatchObject({ change: 'blocked', gap: { kind: 'synchronization_error', details: { reasonCode: 'identity_lock_busy' } } });
    expect(w.assets.size).toBe(0);
  });

  it('is not taken by a resource without an identity rule', async () => {
    const w = world();
    const person = { name: 'Sam', email: 'sam@example.com' };
    await w.sync('google-workspace', 'co-a', 'g1', person);
    await w.sync('google-workspace', 'co-a', 'g1', { ...person, name: 'Sam Two' });
    expect(w.lockKeys).toEqual([]);
  });
});
