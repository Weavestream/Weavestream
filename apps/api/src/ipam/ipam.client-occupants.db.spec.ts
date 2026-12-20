import { IpamService } from './ipam.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { FULL_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

/**
 * DB-backed proof that the client portal's IPAM view leaves out occupants
 * that come from an IP address field hidden from clients, or archived, and
 * that utilization and conflicts follow what the client can see. Staff keep
 * the full picture. Runs the real occupant SQL.
 *
 * Opt-in via `WEAVESTREAM_RUN_DB_INTEGRATION_TESTS=1`, like the other
 * `*.db.spec.ts` files. Every row uses the ids below and is removed in
 * `afterAll`. Run locally with:
 *   WEAVESTREAM_RUN_DB_INTEGRATION_TESTS=1 pnpm --filter @weavestream/api test ipam.client-occupants.db
 */
const describeIfDb =
  process.env.WEAVESTREAM_RUN_DB_INTEGRATION_TESTS === '1' ? describe : describe.skip;

const id = (suffix: string) => `3fd00000-0000-4000-8000-${suffix.padStart(12, '0')}`;

const COMPANY = id('c001');
const LAYOUT = id('d001');
const SUBNET = id('5001');
const F_VISIBLE = id('f001');
const F_HIDDEN = id('f002');
const F_ARCHIVED = id('f003');
const F_GATEWAY = id('f004');
const A = { visible: id('b001'), hidden: id('b002'), archived: id('b003'), hiddenDuplicate: id('b004') };

function actor(role: 'OPERATOR' | 'CLIENT_USER'): AuthedUser {
  return {
    id: id(role === 'OPERATOR' ? 'a001' : 'a002'),
    email: `ipam-occupants-spec-${role.toLowerCase()}@example.com`,
    role,
    globalAccess: role === 'OPERATOR' ? 'FULL' : null,
    platformCapabilities: [],
    sessionId: id('a003'),
    mfaEnforcementCompletedAt: null,
    mfaPending: false,
    passwordAccess: FULL_PASSWORD_ACCESS,
  };
}

const OPERATOR = actor('OPERATOR');
const CLIENT = actor('CLIENT_USER');

describeIfDb('IPAM occupants for client users (DB integration)', () => {
  const prisma = new PrismaService();
  const ipam = new IpamService(prisma, { log: async () => undefined } as never);

  async function cleanup() {
    // `subnets` has no foreign key to `companies`: delete it by name, or a
    // second run on the same database fails on the subnet id.
    await prisma.subnet.deleteMany({ where: { id: SUBNET, companyId: COMPANY } });
    await prisma.asset.deleteMany({ where: { companyId: COMPANY } });
    await prisma.assetField.deleteMany({ where: { assetLayoutId: LAYOUT } });
    await prisma.assetLayout.deleteMany({ where: { id: LAYOUT } });
    await prisma.company.deleteMany({ where: { id: COMPANY } });
  }

  beforeAll(async () => {
    await prisma.$connect();
    await cleanup();
    await prisma.company.create({
      data: { id: COMPANY, name: 'IPAM Occupants Spec Co', slug: 'ipam-occupants-spec' },
    });
    await prisma.assetLayout.create({
      data: {
        id: LAYOUT,
        name: 'IPAM Occupants Spec',
        slug: 'ipam-occupants-spec',
        icon: 'dns',
        color: '#0d7d72',
        fields: {
          create: [
            { id: F_VISIBLE, name: 'IP', slug: 'ip', fieldType: 'IP_ADDRESS', position: 0 },
            {
              id: F_HIDDEN,
              name: 'Mgmt IP',
              slug: 'mgmt_ip',
              fieldType: 'IP_ADDRESS',
              position: 1,
              visibleToClients: false,
            },
            {
              id: F_ARCHIVED,
              name: 'Old IP',
              slug: 'old_ip',
              fieldType: 'IP_ADDRESS',
              position: 2,
              archivedAt: new Date('2026-01-01T00:00:00Z'),
            },
            {
              id: F_GATEWAY,
              name: 'Gateway',
              slug: 'gateway',
              fieldType: 'IP_ADDRESS',
              position: 3,
              options: { includeInIpam: false },
            },
          ],
        },
      },
    });
    await prisma.asset.createMany({
      data: [
        { id: A.visible, companyId: COMPANY, assetLayoutId: LAYOUT, name: 'Visible host' },
        { id: A.hidden, companyId: COMPANY, assetLayoutId: LAYOUT, name: 'Hidden host' },
        { id: A.archived, companyId: COMPANY, assetLayoutId: LAYOUT, name: 'Archived-field host' },
        { id: A.hiddenDuplicate, companyId: COMPANY, assetLayoutId: LAYOUT, name: 'Hidden duplicate' },
      ],
    });
    await prisma.assetFieldValue.createMany({
      data: [
        { companyId: COMPANY, assetId: A.visible, assetFieldId: F_VISIBLE, value: '10.99.0.5' },
        { companyId: COMPANY, assetId: A.visible, assetFieldId: F_GATEWAY, value: '10.99.0.1' },
        { companyId: COMPANY, assetId: A.hidden, assetFieldId: F_GATEWAY, value: '10.99.0.1' },
        { companyId: COMPANY, assetId: A.hidden, assetFieldId: F_HIDDEN, value: '10.99.0.6' },
        { companyId: COMPANY, assetId: A.archived, assetFieldId: F_ARCHIVED, value: '10.99.0.7' },
        // Same address as the visible host, but in a hidden field: a conflict
        // only staff can see.
        { companyId: COMPANY, assetId: A.hiddenDuplicate, assetFieldId: F_HIDDEN, value: '10.99.0.5' },
      ],
    });
    await prisma.subnet.create({
      data: { id: SUBNET, companyId: COMPANY, name: 'Spec LAN', cidr: '10.99.0.0/24', prefix: 24 },
    });
  });

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  it('staff see hidden and archived fields but no shared gateway references', async () => {
    const detail = await ipam.getSubnetDetail(OPERATOR, COMPANY, SUBNET);
    expect(detail.occupants.map((o) => `${o.ip}:${o.assetId}`).sort()).toEqual(
      [`10.99.0.5:${A.visible}`, `10.99.0.5:${A.hiddenDuplicate}`, `10.99.0.6:${A.hidden}`, `10.99.0.7:${A.archived}`].sort(),
    );
    expect(detail.utilization.claimed).toBe(3);
    expect(detail.utilization.conflictCount).toBe(1);
    expect(detail.conflicts.map((c) => c.ip)).toEqual(['10.99.0.5']);
  });

  it('a client sees only the occupant from the visible field', async () => {
    const detail = await ipam.getSubnetDetail(CLIENT, COMPANY, SUBNET);
    expect(detail.occupants.map((o) => `${o.ip}:${o.assetId}`)).toEqual([`10.99.0.5:${A.visible}`]);
  });

  it('a client\'s utilization and conflicts match the filtered set', async () => {
    const detail = await ipam.getSubnetDetail(CLIENT, COMPANY, SUBNET);
    expect(detail.utilization.claimed).toBe(1);
    expect(detail.utilization.conflictCount).toBe(0);
    expect(detail.conflicts).toEqual([]);
  });

  it('the list view agrees: staff full, client filtered', async () => {
    const staffRow = (await ipam.listSubnetsWithUtilization(OPERATOR, COMPANY, {})).find((s) => s.id === SUBNET);
    const clientRow = (await ipam.listSubnetsWithUtilization(CLIENT, COMPANY, {})).find((s) => s.id === SUBNET);
    expect(staffRow?.utilization.claimed).toBe(3);
    expect(staffRow?.conflictCount).toBe(1);
    expect(clientRow?.utilization.claimed).toBe(1);
    expect(clientRow?.conflictCount).toBe(0);
  });

  it('counts existing values again when the field is included', async () => {
    const where = { id: F_GATEWAY, assetLayoutId: LAYOUT };
    await prisma.assetField.update({ where, data: { options: { includeInIpam: true } } });
    try {
      const detail = await ipam.getSubnetDetail(CLIENT, COMPANY, SUBNET);
      expect(detail.utilization.claimed).toBe(2);
      expect(detail.conflicts.map((c) => c.ip)).toEqual(['10.99.0.1']);
    } finally {
      await prisma.assetField.update({ where, data: { options: { includeInIpam: false } } });
    }
  });
});
