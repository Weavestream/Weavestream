import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  problemMessage,
  RACK_MAX_POSITIONS,
  rackLabel,
  type RackDetail,
  type RackMutationInput,
  type RackPlacement,
  type RackSummary,
} from '@weavestream/shared';
import {
  Btn,
  ErrorBanner,
  Field,
  Icon,
  Input,
  LinkBtn,
  Sheet,
  Tag,
  useToast,
} from '@/components/ui';
import { apiFetch } from '@/lib/api';
import {
  draftFor,
  locationText,
  needsReview,
  shelfContents,
  shelfSummary,
  type Selection,
} from './placement';
import { PlacementForm } from './placement-form';
import styles from './rack.module.css';

type Props = {
  rack: RackDetail;
  racks: RackSummary[];
  selection: Selection;
  canWrite: boolean;
  /** Company base path, admin or portal. */
  baseHref: string;
  select: (next: Selection) => void;
  close: () => void;
  onSaved: (rack: RackDetail, keep?: Selection) => void;
};
export type SavePlacement = (
  mutation: RackMutationInput,
  source?: string,
  keep?: Selection,
) => Promise<void>;

export function PlacementSheet({
  rack,
  racks,
  selection,
  canWrite,
  baseHref,
  select,
  close,
  onSaved,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; conflict: boolean }>();
  const [retry, setRetry] = useState(0);
  const [refreshing, startRefresh] = useTransition();
  const [positions, setPositions] = useState(2);
  const heading = useRef<HTMLHeadingElement>(null);
  const toast = useToast();
  const router = useRouter();
  const item = rack.placements.find((p) => p.id === selection.id);
  const unavailable = (!!selection.id && !item) || (!canWrite && selection.mode !== 'inspect');
  const title =
    selection.mode === 'inspect'
      ? 'Placement details'
      : selection.mode === 'remove'
        ? 'Remove placement'
        : selection.mode === 'convert'
          ? 'Convert to shared shelf'
          : !item
            ? 'Add to rack'
            : item.kind === 'reservation' && selection.initial.kind === 'equipment'
              ? 'Install in reserved position'
              : 'Edit placement';
  useEffect(() => {
    const prior = document.activeElement;
    heading.current?.focus();
    return () => {
      if (prior instanceof HTMLElement && prior.isConnected) prior.focus({ preventScroll: true });
    };
  }, [selection]);
  function navigate(next: Selection) {
    setError(undefined);
    select(next);
  }
  const save: SavePlacement = async (mutation, source = rack.id, keep) => {
    if (!canWrite || busy || refreshing) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await apiFetch<RackDetail>(
        `/companies/${rack.companyId}/racks/${source}/placements`,
        {
          method: 'POST',
          body: JSON.stringify(mutation),
        },
      );
      if (!res.ok || !res.data) {
        setError({
          message:
            problemMessage(res.problem) ??
            'Could not update the rack. Check your connection and try again.',
          conflict: res.status === 409,
        });
        return;
      }
      toast.push(
        mutation.action === 'remove'
          ? 'Placement removed'
          : mutation.action === 'convert'
            ? 'Shared shelf created'
            : 'Rack updated',
        'ok',
      );
      onSaved(res.data, keep);
    } catch {
      setError({
        message: 'Could not confirm the change. Refresh the rack before retrying.',
        conflict: true,
      });
    } finally {
      setBusy(false);
    }
  };
  const disabled = busy || refreshing;
  const cancel = () => (item ? navigate({ mode: 'inspect', id: item.id }) : close());
  return (
    <Sheet
      side="right"
      open
      width="min(100vw, 478px)"
      onClose={() => {
        if (!disabled) close();
      }}
      ariaLabel={title}
    >
      <header className={styles.sheetHeader}>
        <h2 ref={heading} tabIndex={-1}>
          {title}
        </h2>
        <Btn kind="outline" disabled={disabled} onClick={close}>
          Close
        </Btn>
      </header>
      <div className={styles.sheetBody} key={selection.mode + selection.id} inert={disabled}>
        {unavailable ? (
          <ErrorBanner title="This placement or rack is no longer available for this action." />
        ) : selection.mode === 'inspect' && item ? (
          <PlacementDetails
            rack={rack}
            item={item}
            canWrite={canWrite}
            baseHref={baseHref}
            select={navigate}
            save={save}
            disabled={disabled}
          />
        ) : selection.mode === 'edit' ? (
          <PlacementForm
            rack={rack}
            racks={racks}
            item={item}
            initial={selection.initial}
            pick={selection.pick}
            retry={retry}
            save={save}
            cancel={cancel}
            disabled={disabled}
          />
        ) : (
          item && (
            <div className={styles.stack}>
              <b className={styles.clip} title={rackLabel(item)}>
                {rackLabel(item)}
              </b>
              <div>{locationText(rack, item)}</div>
              {selection.mode === 'convert' ? (
                <>
                  <Field label="Shelf positions" htmlFor="convert-count">
                    <Input
                      id="convert-count"
                      type="number"
                      min={2}
                      max={RACK_MAX_POSITIONS}
                      value={positions || ''}
                      onChange={(e) => setPositions(Number(e.target.value))}
                    />
                  </Field>
                  <p>
                    The device will keep its asset, label and notes in position 1. The shelf will
                    occupy the same space.
                  </p>
                  <div className={styles.row}>
                    <Btn kind="outline" disabled={disabled} onClick={cancel}>
                      Cancel
                    </Btn>
                    <Btn
                      kind="primary"
                      disabled={
                        disabled ||
                        !Number.isInteger(positions) ||
                        positions < 2 ||
                        positions > RACK_MAX_POSITIONS
                      }
                      onClick={() =>
                        save({ action: 'convert', id: item.id, revision: rack.revision, positions })
                      }
                    >
                      Confirm conversion
                    </Btn>
                  </div>
                </>
              ) : (
                <>
                  <p>
                    {item.asset ? 'The linked asset stays in Weavestream. ' : ''}This will free the
                    position and discard its placement notes.
                  </p>
                  <div className={styles.row}>
                    <Btn kind="outline" disabled={disabled} onClick={cancel}>
                      Cancel
                    </Btn>
                    <Btn
                      kind="danger"
                      disabled={disabled}
                      onClick={() =>
                        save({ action: 'remove', id: item.id, revision: rack.revision })
                      }
                    >
                      Confirm removal
                    </Btn>
                  </div>
                </>
              )}
            </div>
          )
        )}
        {error && (
          <ErrorBanner title="Could not save placement" detail={error.message}>
            {error.conflict && (
              <Btn
                kind="outline"
                disabled={disabled}
                onClick={() => {
                  startRefresh(() => {
                    router.refresh();
                    setRetry((n) => n + 1);
                    setError(undefined);
                  });
                }}
              >
                Refresh and keep draft
              </Btn>
            )}
          </ErrorBanner>
        )}
      </div>
    </Sheet>
  );
}

function PlacementDetails({
  rack,
  item,
  canWrite,
  baseHref,
  select,
  disabled,
  save,
}: Pick<Props, 'rack' | 'canWrite' | 'baseHref' | 'select'> & {
  item: RackPlacement;
  disabled: boolean;
  save: SavePlacement;
}) {
  const slots = shelfContents(rack, item);
  const vacancies = slots.indexOf(undefined);
  const shelf = item.kind === 'shelf';
  const add = (i: number) =>
    select({ mode: 'edit', initial: draftFor({ parentId: item.id, position: i + 1 }) });
  const inspect = (id: string) => select({ mode: 'inspect', id });
  const edit = () => select({ mode: 'edit', id: item.id, initial: draftFor(item) });
  return (
    <div className={styles.stack}>
      <div className={styles.stackSmall}>
        <div className={styles.row}>
          <strong className={styles.clip} title={rackLabel(item)}>
            {rackLabel(item)}
          </strong>
          {item.kind === 'reservation' && <Tag tone="warn">Reserved</Tag>}
        </div>
        <span className={styles.clip} title={locationText(rack, item)}>
          {locationText(rack, item)}
        </span>
        {needsReview(item) && (
          <ErrorBanner
            tone="warn"
            title={item.asset?.archivedAt ? 'Archived asset' : 'Review this equipment'}
            detail="Confirm the physical location before freeing this space."
          />
        )}
        {item.asset && (
          <div className={styles.row}>
            <span className={styles.clip} title={item.asset.name}>
              {item.asset.layoutName} · {item.asset.name}
            </span>
            <LinkBtn
              kind="outline"
              href={`${baseHref}/assets/${item.asset.id}`}
            >
              Open asset
            </LinkBtn>
          </div>
        )}
        {item.notes && <p className={styles.notes}>{item.notes}</p>}
      </div>
      {item.parentId && (
        <Btn kind="outline" onClick={() => inspect(item.parentId!)}>
          View shelf
        </Btn>
      )}
      {shelf && (
        <>
          <div className={styles.between}>
            <span className={styles.meta}>{shelfSummary(slots)}</span>
            {canWrite && (
              <div className={styles.row}>
                {vacancies !== -1 && (
                  <Btn kind="primary" icon={Icon.plus} onClick={() => add(vacancies)}>
                    Add to shelf
                  </Btn>
                )}
                {slots.length < RACK_MAX_POSITIONS && (
                  <Btn
                    kind={vacancies === -1 ? 'primary' : 'outline'}
                    disabled={disabled}
                    onClick={() =>
                      save(
                        {
                          action: 'save',
                          revision: rack.revision,
                          id: item.id,
                          placement: { ...draftFor(item), positions: slots.length + 1 },
                        },
                        rack.id,
                        vacancies === -1
                          ? {
                              mode: 'edit',
                              initial: draftFor({ parentId: item.id, position: slots.length + 1 }),
                            }
                          : { mode: 'inspect', id: item.id },
                      )
                    }
                  >
                    {vacancies === -1 ? 'Add to shelf · Add position' : 'Add position'}
                  </Btn>
                )}
              </div>
            )}
          </div>
          <ol className={styles.shelfList}>
            {slots.map((p, i) => (
              <li key={i}>
                <span>{i + 1}</span>
                {p ? (
                  <button type="button" className={styles.child} onClick={() => inspect(p.id)}>
                    <span className={styles.clip} title={rackLabel(p)}>
                      {rackLabel(p)}
                    </span>
                    {needsReview(p) && <Tag tone="warn">Review</Tag>}
                    <span className={styles.meta}>
                      {p.kind === 'reservation' ? 'Reserved' : 'Details'} ›
                    </span>
                  </button>
                ) : (
                  <>
                    <span className={styles.meta}>Free</span>
                    {canWrite && (
                      <Btn
                        kind="outline"
                        aria-label={`Add to position ${i + 1}`}
                        onClick={() => add(i)}
                      >
                        Add
                      </Btn>
                    )}
                  </>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
      {canWrite && (
        <div className={styles.row}>
          {item.kind === 'reservation' && (
            <Btn
              kind="primary"
              disabled={disabled}
              onClick={() =>
                select({
                  mode: 'edit',
                  id: item.id,
                  initial: { ...draftFor(item), kind: 'equipment', label: null },
                })
              }
            >
              Install in reserved position
            </Btn>
          )}
          <Btn kind="outline" disabled={disabled} onClick={edit}>
            Edit / Move
          </Btn>
          {item.kind === 'equipment' && (
            <Btn
              kind="outline"
              disabled={disabled}
              onClick={() =>
                select({ mode: 'edit', id: item.id, initial: draftFor(item), pick: true })
              }
            >
              {item.asset ? 'Replace device' : 'Link existing asset'}
            </Btn>
          )}
          {item.kind === 'equipment' && item.face && (
            <Btn
              kind="outline"
              disabled={disabled}
              onClick={() => select({ mode: 'convert', id: item.id })}
            >
              Convert to shared shelf
            </Btn>
          )}
          {!slots.some(Boolean) && (
            <Btn
              kind="danger"
              disabled={disabled}
              onClick={() => select({ mode: 'remove', id: item.id })}
            >
              {item.kind === 'reservation' ? 'Release reservation' : 'Remove'}
            </Btn>
          )}
        </div>
      )}
    </div>
  );
}
