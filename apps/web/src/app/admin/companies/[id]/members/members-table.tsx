'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { MembershipPasswordAccess, MembershipRole, UserRole } from '@weavestream/shared';
import { problemMessage } from '@weavestream/shared';
import type { CompanyMembership as Row } from '../../../../../lib/server-api/companies';
import { apiFetch } from '../../../../../lib/api';
import {
  Btn,
  DataTable,
  Dialog,
  Field,
  Icon,
  Input,
  MobileCardRow,
  Select,
  Tag,
  UserPicker,
  useToast,
  type DataColumn,
  type UserPickerValue,
} from '../../../../../components/ui';
import { membershipRoleLabel, roleLabel } from '../../../../../lib/roles';
import { CreateUserButton } from '../../../(global)/users/create-user-button';
import {
  PasswordAccessField,
  PasswordAccessTag,
} from '../../../../../components/memberships/password-access-field';
import {
  fromLocalInputValue,
  membershipPatch,
  toLocalInputValue,
  type MembershipDraft,
  type MembershipPatch,
} from '../../../../../components/memberships/membership-patch';

// RBAC v2: CLIENT_USER memberships are pinned to READONLY at the API
// tier; every other global role can pick either. The picker here
// already knows the target user's role, so we filter the options
// accordingly to avoid surfacing a value the API would reject.
const MEMBERSHIP_ROLES: MembershipRole[] = ['FULL', 'READONLY'];

function membershipRolesFor(userRole: UserRole | string | undefined): MembershipRole[] {
  return userRole === 'CLIENT_USER' ? ['READONLY'] : MEMBERSHIP_ROLES;
}

/**
 * The company roster. Lives on `/admin/companies/:id/members`; it used
 * to be a panel on company home, which made a quick overview carry a
 * full management surface.
 *
 * Two gates, because the toolbar and the row actions need different
 * capabilities. `canManage` is MEMBERSHIP_MANAGE and covers edit and
 * revoke. `canInvite` additionally requires USER_MANAGE, which both
 * toolbar buttons need: the picker reads `GET /users` and the invite
 * flow posts `POST /users`, and both routes carry
 * `@RequirePermission('user.manage')`.
 */
export function MembersTable({
  companyId,
  companyName,
  companySlug,
  companyArchivedAt,
  initial,
  canManage,
  canInvite,
}: {
  companyId: string;
  companyName: string;
  companySlug: string;
  companyArchivedAt: string | null;
  initial: Row[];
  canManage: boolean;
  canInvite: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [rows, setRows] = useState<Row[]>(initial);
  const [addOpen, setAddOpen] = useState(false);
  const [editing, setEditing] = useState<Row | null>(null);
  const [revoking, setRevoking] = useState<Row | null>(null);
  const [pending, setPending] = useState(false);

  // Active member ids so the picker can filter them out of search
  // results — the server still returns them, we just don't want them
  // clickable in this dialog.
  const excludeUserIds = useMemo(
    () => rows.map((r) => r.user.id),
    [rows],
  );

  async function refresh() {
    const res = await apiFetch<Row[]>(`/companies/${companyId}/memberships`);
    if (res.ok && res.data) setRows(res.data);
    router.refresh();
  }

  async function add(input: {
    userId: string;
    role: MembershipRole;
    expiresAt: string | null;
    passwordAccess: MembershipPasswordAccess;
  }) {
    setPending(true);
    const res = await apiFetch(`/companies/${companyId}/memberships`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
    setPending(false);
    if (!res.ok) {
      // A cancelled step-up (password access override) is the user's choice.
      if (!res.stepUpCancelled) {
        toast.push(problemMessage(res.problem) ?? 'Could not add member.', 'danger');
      }
      return false;
    }
    toast.push('Member added.', 'ok');
    setAddOpen(false);
    await refresh();
    return true;
  }

  async function update(row: Row, patch: MembershipPatch) {
    // Nothing changed: close without a request (the API refuses an empty body).
    if (Object.keys(patch).length === 0) {
      setEditing(null);
      return true;
    }
    setPending(true);
    const res = await apiFetch(`/memberships/${row.id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    setPending(false);
    if (!res.ok) {
      if (!res.stepUpCancelled) {
        toast.push(problemMessage(res.problem) ?? 'Update failed.', 'danger');
      }
      return false;
    }
    toast.push('Membership updated.', 'ok');
    setEditing(null);
    await refresh();
    return true;
  }

  async function revoke(row: Row) {
    setPending(true);
    const res = await apiFetch(`/memberships/${row.id}`, { method: 'DELETE' });
    setPending(false);
    if (!res.ok) {
      if (!res.stepUpCancelled) toast.push('Revoke failed.', 'danger');
      return;
    }
    toast.push('Membership revoked.', 'ok');
    setRevoking(null);
    await refresh();
  }

  const columns: DataColumn<Row>[] = [
    {
      id: 'user',
      header: 'Member',
      // Pinned column, so `DataTable` needs a real number here — it
      // otherwise warns and falls back to 220px, which crops the
      // longer addresses in the stacked name/email cell.
      width: 280,
      sortValue: (r) => r.user.name.toLowerCase(),
      render: (r) => (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span style={{ color: 'var(--text)', fontWeight: 500 }}>{r.user.name}</span>
          <span
            style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--dim)' }}
          >
            {r.user.email}
          </span>
        </div>
      ),
    },
    {
      id: 'role',
      header: 'Membership role',
      width: 170,
      sortValue: (r) => r.role.toLowerCase(),
      render: (r) => <Tag tone="accent">{membershipRoleLabel(r.role)}</Tag>,
    },
    {
      id: 'userRole',
      header: 'Global role',
      width: 160,
      sortValue: (r) => r.user.role.toLowerCase(),
      render: (r) => (
        <span style={{ color: 'var(--muted)', fontFamily: 'var(--font-mono)', fontSize: 11 }}>
          {roleLabel(r.user.role)}
        </span>
      ),
    },
    {
      id: 'passwordAccess',
      header: 'Password access',
      width: 150,
      sortValue: (r) => r.passwordAccess,
      render: (r) => <PasswordAccessTag value={r.passwordAccess} />,
    },
    {
      id: 'expires',
      header: 'Expires',
      width: 150,
      mono: true,
      sortValue: (r) => (r.expiresAt ? new Date(r.expiresAt) : null),
      render: (r) =>
        r.expiresAt ? (
          <ExpirationTag date={r.expiresAt} />
        ) : (
          <span style={{ color: 'var(--dim)' }}>—</span>
        ),
    },
  ];

  if (canManage) {
    columns.push({
      id: 'actions',
      header: '',
      width: 140,
      align: 'right',
      sortable: false,
      render: (r) => (
        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
          <Btn kind="ghost" size="sm" icon={Icon.edit} onClick={() => setEditing(r)}>
            Edit
          </Btn>
          <Btn kind="ghost" size="sm" icon={Icon.trash} onClick={() => setRevoking(r)}>
            Revoke
          </Btn>
        </div>
      ),
    });
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
      }}
    >
      {canInvite && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 6,
            padding: 10,
            borderBottom: '1px solid var(--line)',
          }}
        >
          <CreateUserButton
            canAttach={canManage}
            defaultCompany={{
              id: companyId,
              name: companyName,
              slug: companySlug,
              archivedAt: companyArchivedAt,
            }}
            triggerLabel="Invite new user"
            triggerKind="outline"
            triggerSize="sm"
            onCreated={() => void refresh()}
          />
          <Btn kind="primary" size="sm" icon={Icon.plus} onClick={() => setAddOpen(true)}>
            Add existing user
          </Btn>
        </div>
      )}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <DataTable
          fillHeight
          columns={columns}
          rows={rows}
          empty="Nobody here yet. Add your first member to give them access."
          renderMobileCard={(r) => (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div>
                <div
                  style={{ color: 'var(--text)', fontWeight: 600, fontSize: 14 }}
                >
                  {r.user.name}
                </div>
                <div
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 11.5,
                    color: 'var(--dim)',
                    wordBreak: 'break-all',
                  }}
                >
                  {r.user.email}
                </div>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <Tag tone="accent">{membershipRoleLabel(r.role)}</Tag>
                <span
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 11,
                    color: 'var(--muted)',
                    padding: '3px 6px',
                    border: '1px solid var(--line)',
                    borderRadius: 999,
                  }}
                >
                  global: {roleLabel(r.user.role)}
                </span>
              </div>
              <MobileCardRow label="Password access">
                <PasswordAccessTag value={r.passwordAccess} />
              </MobileCardRow>
              <MobileCardRow label="Expires" mono>
                {r.expiresAt ? (
                  <ExpirationTag date={r.expiresAt} />
                ) : (
                  <span style={{ color: 'var(--dim)' }}>—</span>
                )}
              </MobileCardRow>
              {canManage && (
                <div
                  style={{
                    display: 'flex',
                    gap: 6,
                    flexWrap: 'wrap',
                    paddingTop: 4,
                  }}
                >
                  <Btn
                    kind="outline"
                    size="sm"
                    icon={Icon.edit}
                    onClick={() => setEditing(r)}
                  >
                    Edit
                  </Btn>
                  <Btn
                    kind="ghost"
                    size="sm"
                    icon={Icon.trash}
                    onClick={() => setRevoking(r)}
                  >
                    Revoke
                  </Btn>
                </div>
              )}
            </div>
          )}
        />
      </div>

      <AddDialog
        open={addOpen}
        onClose={() => !pending && setAddOpen(false)}
        excludeUserIds={excludeUserIds}
        pending={pending}
        onSubmit={add}
      />

      <EditDialog
        row={editing}
        pending={pending}
        onClose={() => !pending && setEditing(null)}
        onSubmit={(input) => (editing ? update(editing, input) : Promise.resolve(false))}
      />

      <Dialog
        open={!!revoking}
        onClose={() => !pending && setRevoking(null)}
        title="Revoke membership?"
        footer={
          <>
            <Btn kind="ghost" onClick={() => setRevoking(null)} disabled={pending}>
              Cancel
            </Btn>
            <Btn
              kind="danger"
              loading={pending}
              onClick={() => revoking && revoke(revoking)}
            >
              Revoke access
            </Btn>
          </>
        }
      >
        <p style={{ margin: 0, fontSize: 13, color: 'var(--text-2)', lineHeight: 1.5 }}>
          {revoking?.user.name} will lose access to this company immediately. They can be
          re-added later — audit history is preserved.
          {revoking && revoking.passwordAccess !== 'inherit' && (
            <>
              {' '}
              Their password access override ({revoking.passwordAccess}) ends too, and the
              global policy applies again.
            </>
          )}
        </p>
      </Dialog>
    </div>
  );
}

function ExpirationTag({ date }: { date: string }) {
  const when = new Date(date);
  const ms = when.getTime() - Date.now();
  if (ms < 0) {
    return (
      <Tag tone="danger">
        expired
      </Tag>
    );
  }
  const days = Math.ceil(ms / 86_400_000);
  const tone = days < 14 ? 'warn' : 'info';
  return (
    <Tag tone={tone}>
      in {days}d
    </Tag>
  );
}

function AddDialog({
  open,
  onClose,
  excludeUserIds,
  pending,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  excludeUserIds: string[];
  pending: boolean;
  onSubmit: (input: {
    userId: string;
    role: MembershipRole;
    expiresAt: string | null;
    passwordAccess: MembershipPasswordAccess;
  }) => Promise<boolean>;
}) {
  const [picked, setPicked] = useState<UserPickerValue | null>(null);
  const [role, setRole] = useState<MembershipRole>('READONLY');
  const [expiresAt, setExpiresAt] = useState('');
  const [passwordAccess, setPasswordAccess] = useState<MembershipPasswordAccess>('inherit');

  // Reset local state when the dialog closes so re-opening starts
  // fresh; avoids a stale selection when an operator adds multiple
  // members back-to-back.
  useEffect(() => {
    if (!open) {
      setPicked(null);
      setRole('READONLY');
      setExpiresAt('');
      setPasswordAccess('inherit');
    }
  }, [open]);

  // CLIENT_USER members are READONLY-only at the API tier — collapse
  // the role select to a single option and force the value if the
  // operator picks a client user after first picking an operator.
  const allowedRoles = membershipRolesFor(picked?.role);
  const roleLocked = allowedRoles.length === 1;
  useEffect(() => {
    if (roleLocked && role !== allowedRoles[0]) {
      setRole(allowedRoles[0]!);
    }
  }, [roleLocked, allowedRoles, role]);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Add member"
      footer={
        <>
          <Btn kind="ghost" onClick={onClose} disabled={pending}>
            Cancel
          </Btn>
          <Btn
            kind="primary"
            disabled={!picked}
            loading={pending}
            onClick={async () => {
              if (!picked) return;
              const ok = await onSubmit({
                userId: picked.id,
                role,
                expiresAt: fromLocalInputValue(expiresAt),
                // Client users never carry an override (the field is hidden).
                passwordAccess: picked.role === 'CLIENT_USER' ? 'inherit' : passwordAccess,
              });
              if (ok) {
                setPicked(null);
                setRole('READONLY');
                setExpiresAt('');
                setPasswordAccess('inherit');
              }
            }}
          >
            Add member
          </Btn>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <Field
          label="User"
          htmlFor="m-user"
          help="Type to search across every active user."
        >
          <UserPicker
            id="m-user"
            value={picked}
            onChange={setPicked}
            excludeUserIds={excludeUserIds}
            autoFocus
          />
        </Field>
        <Field
          label="Membership role"
          htmlFor="m-role"
          help={
            roleLocked
              ? 'Client users always join companies as read-only.'
              : undefined
          }
        >
          <Select
            id="m-role"
            value={role}
            onChange={(e) => setRole(e.target.value as MembershipRole)}
            disabled={roleLocked}
          >
            {allowedRoles.map((r) => (
              <option key={r} value={r}>
                {membershipRoleLabel(r)}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Expires"
          htmlFor="m-expires"
          help="Required for contractors. Leave blank for indefinite access."
        >
          <Input
            id="m-expires"
            type="datetime-local"
            value={expiresAt}
            onChange={(e) => setExpiresAt(e.target.value)}
          />
        </Field>
        <PasswordAccessField
          id="m-password-access"
          value={passwordAccess}
          onChange={setPasswordAccess}
          userRole={picked?.role}
          expiresAtLocal={expiresAt}
        />
      </div>
    </Dialog>
  );
}

function EditDialog({
  row,
  pending,
  onClose,
  onSubmit,
}: {
  row: Row | null;
  pending: boolean;
  onClose: () => void;
  onSubmit: (patch: MembershipPatch) => Promise<boolean>;
}) {
  const [role, setRole] = useState<MembershipRole>('READONLY');
  const [expiresAt, setExpiresAt] = useState('');
  const [passwordAccess, setPasswordAccess] = useState<MembershipPasswordAccess>('inherit');

  // The values the dialog opened with; only changed fields are sent.
  const initial: MembershipDraft | null = row
    ? {
        role: row.role,
        expiresAtLocal: toLocalInputValue(row.expiresAt),
        passwordAccess: row.passwordAccess,
      }
    : null;

  // Re-sync local draft whenever the dialog reopens on a new row. The
  // previous version kept stale local state across rows, so editing a
  // second membership would start with the first one's values filled
  // in.
  useEffect(() => {
    if (!row) return;
    setRole(row.role);
    setExpiresAt(toLocalInputValue(row.expiresAt));
    setPasswordAccess(row.passwordAccess);
  }, [row?.id]);

  const allowedRoles = membershipRolesFor(row?.user.role);
  const roleLocked = allowedRoles.length === 1;

  if (!row) {
    return (
      <Dialog open={false} onClose={onClose} title="Edit">
        <></>
      </Dialog>
    );
  }

  return (
    <Dialog
      open={!!row}
      onClose={onClose}
      title={`Edit ${row.user.name}`}
      footer={
        <>
          <Btn kind="ghost" onClick={onClose} disabled={pending}>
            Cancel
          </Btn>
          <Btn
            kind="primary"
            loading={pending}
            onClick={() =>
              initial &&
              onSubmit(
                membershipPatch(initial, { role, expiresAtLocal: expiresAt, passwordAccess }),
              )
            }
          >
            Save
          </Btn>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <Field
          label="Membership role"
          help={
            roleLocked
              ? 'Client users always join companies as read-only.'
              : undefined
          }
        >
          <Select
            value={role}
            onChange={(e) => setRole(e.target.value as MembershipRole)}
            disabled={roleLocked}
          >
            {allowedRoles.map((r) => (
              <option key={r} value={r}>
                {membershipRoleLabel(r)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Expires">
          <Input
            type="datetime-local"
            value={expiresAt}
            onChange={(e) => setExpiresAt(e.target.value)}
          />
        </Field>
        <PasswordAccessField
          id="m-edit-password-access"
          value={passwordAccess}
          onChange={setPasswordAccess}
          userRole={row.user.role}
          expiresAtLocal={expiresAt}
        />
      </div>
    </Dialog>
  );
}
