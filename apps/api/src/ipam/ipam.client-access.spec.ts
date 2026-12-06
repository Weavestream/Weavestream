import { Prisma } from '@prisma/client';
import { IpamService } from './ipam.service.js';
import { IpamController } from './ipam.controller.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { FULL_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

function actorOf(role: 'OPERATOR' | 'CLIENT_USER', id: string): AuthedUser {
  return {
    id,
    email: `ipam-spec-${role.toLowerCase()}@example.com`,
    role,
    globalAccess: role === 'OPERATOR' ? 'FULL' : null,
    platformCapabilities: [],
    sessionId: '00000000-0000-4000-8000-0000000000e2',
    mfaEnforcementCompletedAt: null,
    mfaPending: false,
    passwordAccess: FULL_PASSWORD_ACCESS,
  };
}

const CO = '00000000-0000-4000-8000-0000000000c0';
const SUBNET = '00000000-0000-4000-8000-0000000000a1';

const subnetRow = {
  id: SUBNET,
  companyId: CO,
  name: 'LAN',
  cidr: '10.0.0.0/24',
  prefix: 24,
  archivedAt: null,
};

function occupantRow(raw: string, assetId: string) {
  return {
    raw,
    assetId,
    assetName: `asset-${assetId}`,
    assetLayoutId: 'layout-1',
    assetLayoutName: 'Servers',
    assetLayoutColor: '#000',
    assetLayoutIcon: 'server',
    assetFieldId: 'field-1',
    fieldName: 'IP',
  };
}

function build(rows = [occupantRow('10.0.0.5', 'a1')]) {
  const queries: string[] = [];
  const prisma = {
    subnet: {
      findMany: jest.fn().mockResolvedValue([subnetRow]),
      findFirst: jest.fn().mockResolvedValue(subnetRow),
    },
    ipReservation: {
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    integrationSyncRecord: { findMany: jest.fn().mockResolvedValue([]) },
    $queryRaw: jest.fn().mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      queries.push(Prisma.sql(strings, ...values).sql);
      return rows;
    }),
  };
  const service = new IpamService(prisma as never, { log: jest.fn() } as never);
  return { service, prisma, queries };
}

const client: AuthedUser = actorOf('CLIENT_USER', '00000000-0000-4000-8000-0000000000b1');
const staff: AuthedUser = actorOf('OPERATOR', '00000000-0000-4000-8000-0000000000b2');

const HIDDEN_FILTER = /af\.visible_to_clients = TRUE\s+AND af\.archived_at IS NULL/;

describe('IPAM in the client portal stays read-only and works', () => {
  it('still returns the subnet list with utilization to a CLIENT_USER', async () => {
    const { service } = build();
    const list = await service.listSubnetsWithUtilization(client, CO, {});
    expect(list).toHaveLength(1);
    expect(list[0]!.utilization.claimed).toBe(1);
  });

  it('still returns subnet detail and reservations to a CLIENT_USER', async () => {
    const { service } = build();
    const detail = await service.getSubnetDetail(client, CO, SUBNET);
    expect(detail.subnet.id).toBe(SUBNET);
    expect(detail.occupants.map((o) => o.ip)).toEqual(['10.0.0.5']);
    expect(detail.reservations).toEqual([]);
  });
});

describe('IPAM occupants: hidden IP_ADDRESS fields are filtered in SQL for clients', () => {
  it('detail adds the visible-and-not-archived field filter for a client', async () => {
    const { service, queries } = build();
    await service.getSubnetDetail(client, CO, SUBNET);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(HIDDEN_FILTER);
  });

  it('the list adds the same filter for a client', async () => {
    const { service, queries } = build();
    await service.listSubnetsWithUtilization(client, CO, {});
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(HIDDEN_FILTER);
  });

  it('staff queries are unchanged: no client filter', async () => {
    const { service, queries } = build();
    await service.getSubnetDetail(staff, CO, SUBNET);
    await service.listSubnetsWithUtilization(staff, CO, {});
    expect(queries).toHaveLength(2);
    for (const q of queries) expect(q).not.toMatch(/visible_to_clients/);
  });

  it('utilization and conflicts come from the filtered rows', async () => {
    // The SQL filter is what removes a hidden row; the service must compute
    // everything from what the query returned. One visible occupant, no conflict.
    const { service } = build([occupantRow('10.0.0.5', 'a1')]);
    const detail = await service.getSubnetDetail(client, CO, SUBNET);
    expect(detail.utilization.claimed).toBe(1);
    expect(detail.utilization.conflictCount).toBe(0);
    expect(detail.conflicts).toEqual([]);
  });

  it('listOccupants called without options still sees everything (internal callers)', async () => {
    const { service, queries } = build();
    await service.listOccupants(CO, '10.0.0.0/24');
    expect(queries[0]).not.toMatch(/visible_to_clients/);
  });
});

describe('IPAM hides staff-only detail from client users', () => {
  const STAFF_ID = '00000000-0000-4000-8000-0000000000d1';
  const reservation = {
    id: '00000000-0000-4000-8000-0000000000f1',
    companyId: CO,
    subnetId: SUBNET,
    ipAddress: '10.0.0.9',
    label: 'Printer',
    notes: 'Internal: admin password is on the label',
    createdBy: STAFF_ID,
    updatedBy: STAFF_ID,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const provenanceRow = { marker: 'sync-record' };

  function seeded() {
    const built = build();
    const { prisma } = built;
    const withStaff = { ...subnetRow, createdBy: STAFF_ID, updatedBy: STAFF_ID };
    prisma.subnet.findMany.mockResolvedValue([withStaff]);
    prisma.subnet.findFirst.mockResolvedValue(withStaff);
    prisma.ipReservation.findMany.mockResolvedValue([reservation]);
    prisma.ipReservation.groupBy.mockResolvedValue([{ subnetId: SUBNET, _count: 1 }]);
    prisma.integrationSyncRecord.findMany.mockResolvedValue([provenanceRow]);
    return built;
  }

  it('detail: a client gets reservations without notes or staff ids, and no provenance', async () => {
    const { service, prisma } = seeded();
    const detail = await service.getSubnetDetail(client, CO, SUBNET);
    expect(detail.reservations).toHaveLength(1);
    expect(detail.reservations[0]).toMatchObject({
      ipAddress: '10.0.0.9',
      label: 'Printer',
      notes: null,
      createdBy: null,
      updatedBy: null,
    });
    expect(detail.subnet).toMatchObject({ createdBy: null, updatedBy: null });
    expect(detail.provenance).toEqual([]);
    expect(prisma.integrationSyncRecord.findMany).not.toHaveBeenCalled();
  });

  it('detail: staff responses are unchanged', async () => {
    const { service, prisma } = seeded();
    const detail = await service.getSubnetDetail(staff, CO, SUBNET);
    expect(detail.reservations[0]).toMatchObject({
      notes: reservation.notes,
      createdBy: STAFF_ID,
    });
    expect(detail.subnet).toMatchObject({ createdBy: STAFF_ID });
    expect(prisma.integrationSyncRecord.findMany).toHaveBeenCalledTimes(1);
  });

  it('GET :id/reservations (controller): a client gets stripped rows, staff the full rows', async () => {
    const { service } = seeded();
    const controller = new IpamController(service);
    const clientRows = await controller.listReservations(client, CO, SUBNET);
    expect(clientRows).toHaveLength(1);
    expect(clientRows[0]).toMatchObject({
      ipAddress: '10.0.0.9',
      label: 'Printer',
      notes: null,
      createdBy: null,
      updatedBy: null,
    });
    expect(JSON.stringify(clientRows)).not.toContain(STAFF_ID);
    expect(JSON.stringify(clientRows)).not.toContain('admin password');
    const staffRows = await controller.listReservations(staff, CO, SUBNET);
    expect(staffRows[0]).toMatchObject({ notes: reservation.notes, createdBy: STAFF_ID });
  });

  it('list: a client gets subnet rows without staff ids; staff keep them', async () => {
    const { service } = seeded();
    const [c] = await service.listSubnetsWithUtilization(client, CO, {});
    expect(c).toMatchObject({ name: 'LAN', createdBy: null, updatedBy: null });
    const [s] = await service.listSubnetsWithUtilization(staff, CO, {});
    expect(s).toMatchObject({ createdBy: STAFF_ID, updatedBy: STAFF_ID });
  });
});
