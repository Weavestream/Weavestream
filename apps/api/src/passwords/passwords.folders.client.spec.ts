import { PasswordsService } from './passwords.service.js';
import { FULL_PASSWORD_ACCESS } from './password-access-policy.js';
import type { AuthedUser } from '../common/current-user.decorator.js';

/**
 * A client user is shown only the password folders that hold a
 * password they may see (client-visible, not archived), plus the
 * ancestors needed to reach them. Folder names are information too.
 * Staff keep the full list.
 */

const CO = 'co-1';

interface FolderRow {
  id: string;
  companyId: string;
  parentId: string | null;
  name: string;
  icon: string | null;
  color: string | null;
  position: number;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
interface PwRow {
  id: string;
  companyId: string;
  folderId: string | null;
  archivedAt: Date | null;
  visibleToClients: boolean;
}

function folder(id: string, name: string, parentId: string | null, over: Partial<FolderRow> = {}): FolderRow {
  return {
    id,
    companyId: CO,
    parentId,
    name,
    icon: null,
    color: null,
    position: 0,
    archivedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  };
}
function pw(id: string, folderId: string | null, over: Partial<PwRow> = {}): PwRow {
  return { id, companyId: CO, folderId, archivedAt: null, visibleToClients: true, ...over };
}

function build(folders: FolderRow[], passwords: PwRow[]) {
  const prisma = {
    passwordFolder: {
      findMany: jest.fn(async (a: { where: { companyId: string; archivedAt: null } }) =>
        folders.filter((f) => f.companyId === a.where.companyId && f.archivedAt === null),
      ),
    },
    password: {
      groupBy: jest.fn(
        async (a: {
          where: {
            companyId: string;
            archivedAt: null;
            visibleToClients: true;
            folderId: { not: null };
          };
        }) => {
          const w = a.where;
          const ids = new Set(
            passwords
              .filter(
                (p) =>
                  p.companyId === w.companyId &&
                  p.archivedAt === null &&
                  p.visibleToClients === w.visibleToClients &&
                  p.folderId !== null,
              )
              .map((p) => p.folderId as string),
          );
          return [...ids].map((folderId) => ({ folderId }));
        },
      ),
    },
  };
  const svc = new PasswordsService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { svc, prisma };
}

function actorOf(role: 'CLIENT_USER' | 'OPERATOR'): AuthedUser {
  return {
    id: `${role}-1`,
    email: 'x@example.com',
    role,
    globalAccess: role === 'OPERATOR' ? 'FULL' : null,
    platformCapabilities: [],
    sessionId: 's',
    mfaEnforcementCompletedAt: null,
    mfaPending: false,
    passwordAccess: FULL_PASSWORD_ACCESS,
  };
}

const FOLDERS = [
  folder('root', 'Network', null),
  folder('leaf', 'Firewalls', 'root'),
  folder('deep', 'Edge', 'leaf'),
  folder('internal-only', 'Internal only', null),
  folder('hidden-pw', 'Has only hidden passwords', 'root'),
  folder('archived-pw', 'Has only archived passwords', null),
  folder('empty', 'Empty', null),
  folder('archived-folder', 'Archived folder', 'root', { archivedAt: new Date(1) }),
  folder('under-archived', 'Under an archived folder', 'archived-folder'),
  folder('cycle-a', 'Cycle A', 'cycle-b'),
  folder('cycle-b', 'Cycle B', 'cycle-a'),
];
const PASSWORDS = [
  pw('p1', 'deep'),
  pw('p2', 'hidden-pw', { visibleToClients: false }),
  pw('p3', 'internal-only', { visibleToClients: false }),
  pw('p4', 'archived-pw', { archivedAt: new Date(1) }),
  pw('p5', 'under-archived'),
  pw('p6', 'cycle-a'),
  pw('p7', null),
];

describe('PasswordsService.listFolders for client users', () => {
  it('serves only folders holding a visible password, plus their ancestors', async () => {
    const { svc } = build(FOLDERS, PASSWORDS);
    const out = await svc.listFolders(actorOf('CLIENT_USER'), CO);
    // 'under-archived' holds a visible password itself, so it stays; the
    // chain above it ends at the archived folder, as in the article tree.
    // The cycle is served once each and terminates.
    expect(out.map((f) => f.id).sort()).toEqual(
      ['cycle-a', 'cycle-b', 'deep', 'leaf', 'root', 'under-archived'],
    );
  });

  it('keeps the response shape', async () => {
    const { svc } = build(FOLDERS, PASSWORDS);
    const [first] = await svc.listFolders(actorOf('CLIENT_USER'), CO);
    expect(Object.keys(first!).sort()).toEqual(
      ['archivedAt', 'color', 'companyId', 'createdAt', 'icon', 'id', 'name', 'parentId', 'position', 'updatedAt'],
    );
  });

  it('uses two tenant-scoped queries however many folders there are', async () => {
    const { svc, prisma } = build(FOLDERS, PASSWORDS);
    await svc.listFolders(actorOf('CLIENT_USER'), CO);
    expect(prisma.passwordFolder.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.password.groupBy).toHaveBeenCalledTimes(1);
    expect(prisma.password.groupBy.mock.calls[0]![0].where).toMatchObject({ companyId: CO });
  });

  it('a client with nothing visible gets an empty list', async () => {
    const { svc } = build(FOLDERS, [pw('x', 'internal-only', { visibleToClients: false })]);
    expect(await svc.listFolders(actorOf('CLIENT_USER'), CO)).toEqual([]);
  });

  it('staff still get every non-archived folder, with no password lookup', async () => {
    const { svc, prisma } = build(FOLDERS, PASSWORDS);
    const out = await svc.listFolders(actorOf('OPERATOR'), CO);
    expect(out).toHaveLength(FOLDERS.filter((f) => f.archivedAt === null).length);
    expect(prisma.password.groupBy).not.toHaveBeenCalled();
  });
});
