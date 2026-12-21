'use client';

import { useId, useState, useTransition, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import {
  RACK_MAX_HEIGHT,
  createRackSchema,
  problemMessage,
  rackLabel,
  type RackDetail,
  type RackSummary,
} from '@weavestream/shared';
import {
  Btn,
  Checkbox,
  Dialog,
  ErrorBanner,
  Field,
  Icon,
  Input,
  RadioOption,
  Textarea,
  useToast,
} from '@/components/ui';
import { apiFetch } from '@/lib/api';
import { locationText } from './[rackId]/placement';

type Action = 'create' | 'edit' | 'archive' | 'restore';
type Props = { companyId: string; racks: RackSummary[]; rack?: RackDetail; canWrite: boolean };
const titles = {
  create: 'New rack',
  edit: 'Edit rack',
  archive: 'Archive rack',
  restore: 'Restore rack',
};
const submit = {
  create: 'Create rack',
  edit: 'Save changes',
  archive: 'Archive rack',
  restore: 'Restore rack',
};

export function RackActions(props: Props) {
  const [action, setAction] = useState<Action>();
  const { rack, canWrite } = props;
  if (!canWrite) return null;
  return (
    <>
      {!rack ? (
        <Btn kind="primary" size="md" icon={Icon.plus} onClick={() => setAction('create')}>
          New rack
        </Btn>
      ) : rack.archivedAt ? (
        <Btn size="md" onClick={() => setAction('restore')}>
          Restore rack
        </Btn>
      ) : (
        <>
          <Btn size="md" kind="outline" onClick={() => setAction('edit')}>
            Edit rack
          </Btn>
          <Btn size="md" kind="ghost" onClick={() => setAction('archive')}>
            Archive
          </Btn>
        </>
      )}
      {action && <RackDialog {...props} action={action} close={() => setAction(undefined)} />}
    </>
  );
}

function RackDialog({
  companyId,
  racks,
  rack,
  action,
  close,
}: Props & { action: Action; close: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const id = useId();
  const [initial] = useState(rack);
  const [busy, setBusy] = useState(false);
  const [refreshing, refresh] = useTransition();
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const [confirmedIds, setConfirmedIds] = useState<string[]>([]);
  const [draft, setDraft] = useState({
    name: rack?.name ?? '',
    height: String(rack?.height ?? 42),
    u1AtTop: rack?.u1AtTop ?? false,
    site: rack?.site ?? '',
    room: rack?.room ?? '',
    description: rack?.description ?? '',
  });
  const editing = action === 'create' || action === 'edit';
  const conflicts = rack?.placements.filter((p) => p.conflict) ?? [];
  const conflictIds = conflicts.map((p) => p.id).sort();
  const confirmed =
    confirmedIds.length === conflictIds.length &&
    conflictIds.every((id, index) => id === confirmedIds[index]);
  if (confirmedIds.length && !confirmed) setConfirmedIds([]);
  const minHeight = Math.max(
    1,
    ...(rack?.placements ?? []).map((p) => (p.bottom ?? 0) + (p.height ?? 0)),
  );
  const data = {
    name: draft.name.trim(),
    height: Number(draft.height),
    u1AtTop: draft.u1AtTop,
    site: draft.site.trim() || null,
    room: draft.room.trim() || null,
    description: draft.description.trim() || null,
  };
  const unchanged =
    action === 'edit' &&
    rack &&
    Object.entries(data).every(([k, v]) => rack[k as keyof typeof data] === v);
  const stale = rack?.revision !== initial?.revision;
  const needsConfirmation = action === 'restore' && conflicts.length > 0;
  const disabled = busy || refreshing || unchanged || stale || (needsConfirmation && !confirmed);
  const suggestions = (key: 'site' | 'room') =>
    [
      ...new Set(
        racks
          .filter((r) => key === 'site' || !data.site || r.site === data.site)
          .map((r) => r[key])
          .filter((v): v is string => !!v),
      ),
    ].sort();
  async function save(event: FormEvent) {
    event.preventDefault();
    if (disabled) return;
    const parsed = createRackSchema.safeParse(data);
    if (editing && !parsed.success) {
      setError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(' '));
      return;
    }
    const base = `/companies/${companyId}/racks`;
    const path = rack ? `${base}/${rack.id}${editing ? '' : '/' + action}` : base;
    const body = editing
      ? { ...data, revision: rack?.revision }
      : {
          revision: rack?.revision,
          detachIds: action === 'restore' ? confirmedIds : undefined,
        };
    setError(undefined);
    setConflict(false);
    setBusy(true);
    try {
      const result = await apiFetch<RackDetail>(path, {
        method: action === 'edit' ? 'PATCH' : 'POST',
        body: JSON.stringify(body),
      });
      if (!result.ok || !result.data) {
        setConflict(result.status === 409);
        if (result.status === 409) setConfirmedIds([]);
        setError(problemMessage(result.problem) ?? 'Unable to save the rack.');
        return;
      }
      toast.push(
        action === 'create'
          ? 'Rack created'
          : action === 'archive'
            ? 'Rack archived'
            : action === 'restore'
              ? 'Rack restored'
              : 'Rack updated',
        'ok',
      );
      close();
      if (action === 'create') router.push(`/admin${base}/${result.data.id}`);
      else router.refresh();
    } catch {
      setError('Unable to reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title={titles[action]}
      width={480}
      onClose={() => {
        if (!busy) close();
      }}
      footer={
        <>
          <Btn type="button" kind="ghost" disabled={busy} onClick={close}>
            Cancel
          </Btn>
          <Btn
            form={id}
            type="submit"
            kind={action === 'archive' ? 'danger' : 'primary'}
            disabled={disabled}
          >
            {busy ? 'Saving…' : submit[action]}
          </Btn>
        </>
      }
    >
      <form id={id} onSubmit={save} style={{ display: 'grid', gap: 14, minWidth: 0 }}>
        {editing ? (
          <>
            <Field label="Name" htmlFor={id + 'name'}>
              <Input
                id={id + 'name'}
                required
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </Field>
            <Field
              label="Height (U)"
              htmlFor={id + 'height'}
              help={
                minHeight > 1
                  ? `Equipment and reservations require at least ${minHeight}U.`
                  : undefined
              }
            >
              <Input
                id={id + 'height'}
                required
                type="number"
                list={id + 'sizes'}
                min={minHeight}
                max={RACK_MAX_HEIGHT}
                value={draft.height}
                onChange={(e) => setDraft({ ...draft, height: e.target.value })}
              />
              <datalist id={id + 'sizes'}>
                {[6, 9, 12, 18, 24, 42, 48]
                  .filter((n) => n >= minHeight)
                  .map((n) => (
                    <option key={n} value={n}>
                      {n}U
                    </option>
                  ))}
              </datalist>
            </Field>
            <fieldset
              style={{
                border: 0,
                padding: 0,
                margin: 0,
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit,minmax(145px,1fr))',
                gap: 8,
              }}
            >
              <legend style={{ marginBottom: 6 }}>Numbering</legend>
              {[false, true].map((top) => (
                <RadioOption
                  key={String(top)}
                  dense
                  name={id + 'direction'}
                  label={top ? 'U1 at top' : 'U1 at bottom'}
                  checked={draft.u1AtTop === top}
                  onChange={() => setDraft({ ...draft, u1AtTop: top })}
                />
              ))}
            </fieldset>
            {(['site', 'room'] as const).map((key) => (
              <Field key={key} label={key === 'site' ? 'Site' : 'Room'} htmlFor={id + key}>
                <Input
                  id={id + key}
                  list={id + key + 'list'}
                  value={draft[key]}
                  onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                />
                <datalist id={id + key + 'list'}>
                  {suggestions(key).map((s) => (
                    <option key={s} value={s} />
                  ))}
                </datalist>
              </Field>
            ))}
            <Field label="Description" htmlFor={id + 'description'}>
              <Textarea
                rows={3}
                id={id + 'description'}
                value={draft.description}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              />
            </Field>
          </>
        ) : action === 'archive' ? (
          <p>The layout will be preserved. Linked assets will become available for other racks.</p>
        ) : needsConfirmation && rack ? (
          <>
            <p>
              These assets are mounted elsewhere. Restoring this rack will keep their current
              locations and replace these links with labels.
            </p>
            {conflicts.map((p) => (
              <div
                key={p.id}
                title={p.asset?.name}
                style={{ overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}
              >
                {locationText(rack, p)} · {p.asset?.name ?? rackLabel(p)}
              </div>
            ))}
            <Checkbox
              label="Restore with these links converted to labels"
              checked={confirmed}
              onChange={(checked) => setConfirmedIds(checked ? conflictIds : [])}
            />
          </>
        ) : (
          <p>Restore this layout and its asset links to active use?</p>
        )}
        {stale ? (
          <ErrorBanner title="The rack changed. Review your draft and reopen the dialog before saving." />
        ) : (
          error && (
            <ErrorBanner title={error}>
              {conflict && (
                <Btn
                  type="button"
                  disabled={refreshing}
                  onClick={() => refresh(() => router.refresh())}
                >
                  Refresh rack
                </Btn>
              )}
            </ErrorBanner>
          )
        )}
      </form>
    </Dialog>
  );
}
