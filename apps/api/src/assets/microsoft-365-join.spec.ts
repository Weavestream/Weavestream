import { F, FIELD_BY_SOURCE, LAYOUT, OID_1, OID_2, peopleWorld, type Driver } from './people-world.testing.js';

jest.mock('../uploads/uploads.service.js', () => ({ UploadsService: class UploadsService {} }));

let AssetsService: typeof import('./assets.service.js').AssetsService;
beforeAll(async () => { ({ AssetsService } = await import('./assets.service.js')); });

/**
 * Characterisation: how Microsoft 365 joins a person who already exists. The
 * identity guard it declares only detects two different object ids; who wins
 * a field is the priority order and the sync direction, as before. Nothing
 * here depends on the Halo driver (its key only stands for "another
 * integration"), so every case except the conflicts also holds without the
 * guard.
 */
const ORDER = ['microsoft-365', 'google-workspace', 'halopsa'];
const world = (order = ORDER, guarded = true) => peopleWorld({
  Service: AssetsService,
  coBindSources: ['microsoft-365', 'google-workspace', 'halopsa'],
  writeOptions: (driver: Driver, oidMapped) => ({
    ...(guarded && driver === 'microsoft-365' ? { identityGuard: { ...(oidMapped ? { fieldId: F.oid } : {}), unverifiedFillsBlanksOnly: false } } : {}),
    priority: { driver, order },
  }),
});
type World = ReturnType<typeof world>;
const M = { name: 'Alex M365', email: 'alex@example.com', job_title: 'Engineer', phone: '+442079460001', entra_object_id: OID_1 };
const OTHER = { name: 'Alex Other', email: 'alex@example.com', job_title: 'Clerk', phone: '+442079460002' };

function person(w: World, over: Record<string, unknown> = {}, values: Record<string, string> = {}) {
  w.assets.set('person', { id: 'person', companyId: 'co-a', assetLayoutId: LAYOUT, name: 'Typed Name', archivedAt: null, updatedAt: new Date(0), externalId: null, externalSource: null, ...over });
  for (const [k, v] of Object.entries({ email: 'alex@example.com', ...values })) w.setValue('person', FIELD_BY_SOURCE[k]!, v);
}
const read = (w: World, id: string) => ['name', 'job_title', 'phone', 'entra_object_id'].map((k) => w.value(id, FIELD_BY_SOURCE[k]!));
const M_VALUES = ['Alex M365', 'Engineer', '+442079460001', OID_1];

// `false` is what any driver without the guard gets.
describe.each([[true], [false]])('Microsoft 365 joining an existing person (identity guard declared: %s)', (guarded) => {
  it.each(['google-workspace', 'halopsa'] as Driver[])('created by %s: wins every field it provides while above it in the order', async (first) => {
    const w = world(ORDER, guarded);
    await w.sync(first, 'co-a', 'x1', OTHER);
    for (let i = 0; i < 2; i += 1) {
      await w.sync('microsoft-365', 'co-a', 'm1', M);
      await w.sync(first, 'co-a', 'x1', OTHER);
      expect(w.assets.size).toBe(1);
      expect(read(w, [...w.assets.keys()][0]!)).toEqual(M_VALUES);
    }
  });

  it.each(['google-workspace', 'halopsa'] as Driver[])('created by %s: fills blanks and reports differences while below it in the order', async (first) => {
    const w = world([first, 'microsoft-365'], guarded);
    await w.sync(first, 'co-a', 'x1', { name: 'Alex Other', email: 'alex@example.com', job_title: 'Clerk' });
    const r = await w.sync('microsoft-365', 'co-a', 'm1', M);
    const id = [...w.assets.keys()][0]!;
    expect(read(w, id)).toEqual(['Alex Other', 'Clerk', '+442079460001', OID_1]);
    expect(Object.keys(r.fieldDiffs ?? {}).sort()).toEqual([F.name, F.job].sort());
  });

  it.each([['source_wins'], ['preserve_manual']] as const)('made by hand (%s): adopts the person, takes over the fields, keeps the asset name', async (direction) => {
    const w = world(ORDER, guarded);
    person(w, {}, { name: 'Typed Name', job_title: 'Typed job', phone: '+442079468888' });
    const r = await w.sync('microsoft-365', 'co-a', 'm1', M, direction);
    expect(r).toMatchObject({ targetId: 'person', adopted: true });
    expect(read(w, 'person')).toEqual(M_VALUES);
    expect(w.assets.get('person').name).toBe('Typed Name');
  });

  it('imported without an external identity: adopted like one made by hand', async () => {
    const w = world(ORDER, guarded);
    person(w, { createdBy: 'import' }, { job_title: 'Imported job' });
    expect((await w.sync('microsoft-365', 'co-a', 'm1', M)).targetId).toBe('person');
    expect(read(w, 'person')).toEqual(M_VALUES);
  });

  it('imported with its own external identity: never taken, a new person is created', async () => {
    const w = world(ORDER, guarded);
    person(w, { externalSource: 'import', externalId: 'row-1' }, { job_title: 'Imported job' });
    expect((await w.sync('microsoft-365', 'co-a', 'm1', M)).change).toBe('created');
    expect(w.value('person', F.job)).toBe('Imported job');
    expect(w.assets.size).toBe(2);
  });

  it('a manual edit after the join follows the sync direction', async () => {
    for (const [direction, want] of [['source_wins', 'Engineer'], ['preserve_manual', 'Typed after']] as const) {
      const w = world(ORDER, guarded);
      person(w);
      await w.sync('microsoft-365', 'co-a', 'm1', M, direction);
      w.setValue('person', F.job, 'Typed after');
      const r = await w.sync('microsoft-365', 'co-a', 'm1', M, direction);
      expect(w.value('person', F.job)).toBe(want);
      expect(Object.keys(r.fieldDiffs ?? {})).toEqual(direction === 'preserve_manual' ? [F.job] : []);
    }
  });

  it('a hand-edited object id on a person Microsoft 365 alone syncs follows the sync direction, and blocks nothing', async () => {
    const w = world(ORDER, guarded);
    person(w);
    await w.sync('microsoft-365', 'co-a', 'm1', M);
    w.setValue('person', F.oid, OID_2);
    expect((await w.sync('microsoft-365', 'co-a', 'm1', { ...M, job_title: 'Lead' })).change).toBe('updated');
    expect(read(w, 'person')).toEqual(['Alex M365', 'Lead', '+442079460001', OID_1]);
  });
});

describe('what the guard adds for Microsoft 365: conflicts only', () => {
  it('a person holding a different object id is not joined', async () => {
    const w = world();
    person(w, {}, { entra_object_id: OID_2, job_title: 'Typed job' });
    expect(await w.sync('microsoft-365', 'co-a', 'm1', M)).toMatchObject({ change: 'blocked', gap: { details: { reasonCode: 'identity_conflict' } } });
    expect(w.value('person', F.job)).toBe('Typed job');
  });

  it('nor is a person another integration created with a different object id', async () => {
    const w = world();
    await w.sync('halopsa', 'co-a', 'x1', { ...OTHER, entra_object_id: OID_2 });
    expect((await w.sync('microsoft-365', 'co-a', 'm1', M)).change).toBe('blocked');
    expect(w.records).toHaveLength(1);
  });
});
