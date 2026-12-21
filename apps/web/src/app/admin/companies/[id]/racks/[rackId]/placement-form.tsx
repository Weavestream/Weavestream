import { useEffect, useState } from 'react';
import {
  rackLabel,
  rackOverlaps,
  rackPlacementSchema,
  RACK_MAX_POSITIONS,
  type RackDetail,
  type RackLocation,
  type RackPlacement,
  type RackPlacementInput,
  type RackSummary,
} from '@weavestream/shared';
import {
  Btn,
  Checkbox,
  ErrorBanner,
  Field,
  Input,
  LinkBtn,
  Select,
  Textarea,
} from '@/components/ui';
import { apiFetch } from '@/lib/api';
import { companyBaseHref } from '@/lib/company-crumbs';
import { AssetReferencePicker } from '../../assets/asset-reference-picker';
import { atStart, draftFor, locationText, shelfContents, unitStart } from './placement';
import type { SavePlacement } from './placement-sheet';
import styles from './rack.module.css';

function useLookup<T>(path: string | null, retry: number) {
  const [state, setState] = useState<{ path: string; retry: number; result: T | null }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    void apiFetch<T>(path, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setState({ path, retry, result: res.ok ? res.data : null });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ path, retry, result: null });
      });
    return () => controller.abort();
  }, [path, retry]);
  return state && state.path === path && state.retry === retry ? state.result : undefined;
}

type Props = {
  rack: RackDetail;
  racks: RackSummary[];
  item?: RackPlacement;
  initial: RackPlacementInput;
  retry: number;
  pick?: boolean;
  save: SavePlacement;
  cancel: () => void;
  disabled: boolean;
};

function placeError(
  rack: RackDetail,
  source: RackDetail,
  item: RackPlacement | undefined,
  placement: RackPlacementInput,
) {
  if (rack.archivedAt) return 'This rack is archived.';
  if (placement.bottom !== null && placement.height !== null) {
    if (placement.bottom < 0 || placement.bottom + placement.height > rack.height)
      return 'This range extends beyond the rack.';
    const conflict = rack.placements.find((p) => p.id !== item?.id && rackOverlaps(p, placement));
    if (conflict) return `Blocked by ${rackLabel(conflict)} · ${locationText(rack, conflict)}`;
  }
  if (placement.parentId) {
    const parent = rack.placements.find((p) => p.id === placement.parentId);
    if (!parent || !placement.position || (parent.positions ?? 0) < placement.position)
      return 'Choose an available shelf position.';
    const occupant = shelfContents(rack, parent)[placement.position - 1];
    if (occupant && occupant.id !== item?.id) return 'This shelf position is occupied.';
  }
  if (
    item &&
    placement.kind === 'shelf' &&
    shelfContents(source, item).some((p, i) => p && i >= (placement.positions ?? 0))
  )
    return 'Move items and reservations before reducing the position count.';
  return null;
}

function rackName(rack: RackSummary) {
  return [rack.site, rack.room, rack.name].filter(Boolean).join(' · ');
}

export function PlacementForm({
  rack,
  racks,
  item,
  initial,
  retry,
  pick,
  save,
  cancel,
  disabled,
}: Props) {
  const [draft, setDraft] = useState(pick ? { ...initial, assetId: null } : initial);
  const [original] = useState(item);
  const [targetId, setTargetId] = useState(rack.id);
  const [attempt, setAttempt] = useState(0);
  const [link, setLink] = useState(!!initial.assetId || !!pick);
  const [start, setStart] = useState(
    initial.bottom === null ? 1 : unitStart(rack, initial.bottom, initial.height ?? 1),
  );
  const [validation, setValidation] = useState<string>();
  const path = `/companies/${rack.companyId}`;
  const targetResult = useLookup<RackDetail>(
    targetId !== rack.id ? `${path}/racks/${targetId}` : null,
    retry + attempt,
  );
  const target = targetId === rack.id ? rack : targetResult;
  const check = !!draft.assetId && draft.assetId !== item?.assetId;
  const lookup = useLookup<{ location: RackLocation | null }>(
    check ? `${path}/assets/${draft.assetId}/rack-location` : null,
    retry + attempt,
  );
  const elsewhere = lookup?.location;
  const sourceResult = useLookup<RackDetail>(
    elsewhere && elsewhere.rackId !== rack.id && !item ? `${path}/racks/${elsewhere.rackId}` : null,
    retry + attempt,
  );
  const source = elsewhere && elsewhere.rackId !== rack.id && !item ? sourceResult : rack;
  const mounted =
    elsewhere && !item
      ? source?.placements.find(
          (p) => p.id === elsewhere.placementId && p.assetId === draft.assetId,
        )
      : undefined;
  const existing = item ?? mounted;
  const lookupError =
    target === null ||
    source === null ||
    (check && lookup === null) ||
    !!(elsewhere && !item && source && !mounted);
  const pending = target === undefined || source === undefined || (check && lookup === undefined);
  const install = item?.kind === 'reservation' && initial.kind === 'equipment';
  const keepSize = !!(mounted?.face && draft.face);
  const height = keepSize ? mounted.height : draft.height;
  const placement = {
    ...draft,
    bottom: target && height !== null ? atStart(target, start, height) : null,
    height,
    fullDepth: keepSize ? mounted.fullDepth : draft.fullDepth,
    label: draft.label?.trim() || mounted?.label || null,
    color: draft.color ?? mounted?.color ?? null,
    notes: draft.notes?.trim() || mounted?.notes || null,
  };
  const stale =
    original && item && JSON.stringify(draftFor(original)) !== JSON.stringify(draftFor(item));
  const block = stale
    ? 'This item changed while you were editing. Review the current placement before editing again.'
    : target && source
      ? placeError(target, source, existing, placement)
      : null;
  const unchanged =
    existing &&
    targetId === source?.id &&
    JSON.stringify(draftFor(existing)) === JSON.stringify(placement);
  const available = racks.filter((r) => !r.archivedAt);
  const shelves = target?.placements.filter((p) => p.kind === 'shelf') ?? [];
  const parent = shelves.find((p) => p.id === placement.parentId);
  const type = draft.kind === 'equipment' && link ? 'link' : draft.kind;
  const patch = (p: Partial<RackPlacementInput>) => {
    setDraft({ ...draft, ...p });
    setValidation(undefined);
  };
  function reposition(value: string) {
    const mount = {
      bottom: null,
      height: null,
      face: null,
      fullDepth: false,
      parentId: null,
      position: null,
      rail: null,
      railOrder: null,
    };
    if (value === 'mount') {
      setStart(1);
      patch({ ...mount, bottom: 0, height: 1, face: 'front' });
    } else if (value === 'left' || value === 'right') {
      patch({ ...mount, rail: value, railOrder: 1 });
    } else {
      const p = shelves.find((s) => s.id === value);
      if (!p || !target) return;
      const pos = shelfContents(target, p).findIndex((c) => !c || c.id === item?.id);
      patch({ ...mount, parentId: p.id, position: pos === -1 ? null : pos + 1 });
    }
  }
  function submit() {
    if (
      !target ||
      !source ||
      pending ||
      lookupError ||
      block ||
      disabled ||
      unchanged ||
      !!(item && elsewhere)
    )
      return;
    const result = rackPlacementSchema.safeParse(placement);
    if (!result.success) {
      setValidation(result.error.issues[0]?.message ?? 'Check the placement details.');
      return;
    }
    void save(
      {
        action: 'save',
        revision: source.revision,
        id: existing?.id,
        placement: result.data,
        destination:
          target.id !== source.id ? { rackId: target.id, revision: target.revision } : undefined,
      },
      source.id,
    );
  }
  const from =
    source && existing
      ? [rackName(source), locationText(source, existing), existing.asset?.name]
          .filter(Boolean)
          .join(' · ')
      : null;
  const to =
    target && !block ? [rackName(target), locationText(target, placement)].join(' · ') : null;
  return (
    <div className={styles.stack}>
      {!item && (
        <Field label="What to add" htmlFor="placement-type">
          <Select
            id="placement-type"
            value={type}
            onChange={(e) => {
              const kind = e.target.value as typeof type;
              setLink(kind === 'link');
              patch({
                kind: kind === 'link' ? 'equipment' : kind,
                assetId: null,
                positions: kind === 'shelf' ? 2 : null,
              });
            }}
          >
            <option value="equipment">Add equipment</option>
            <option value="link">Link existing asset</option>
            <option value="reservation">Reserve space</option>
            {draft.face && <option value="shelf">Add shelf</option>}
          </Select>
        </Field>
      )}
      {draft.kind === 'equipment' && (
        <>
          {item && (
            <Checkbox
              label="Link existing asset"
              checked={link}
              onChange={(on) => {
                setLink(on);
                if (!on) patch({ assetId: null });
              }}
            />
          )}
          {link && (
            <Field label="Asset">
              <AssetReferencePicker
                companyId={rack.companyId}
                targetLayoutId={null}
                allLayouts
                multiple={false}
                value={draft.assetId}
                onChange={(value) => patch({ assetId: typeof value === 'string' ? value : null })}
                disabled={disabled}
                controlStyle={{
                  borderRadius: 5,
                  border: '1px solid var(--line-2)',
                  background: 'var(--panel-2)',
                  width: '100%',
                }}
              />
            </Field>
          )}
          {item && elsewhere && (
            <ErrorBanner
              title="Already placed"
              detail={`${elsewhere.rackName} · ${elsewhere.unit} · ${elsewhere.face ?? elsewhere.rail}`}
            >
              <LinkBtn
                href={`${companyBaseHref({ id: rack.companyId })}/racks/${elsewhere.rackId}?placement=${elsewhere.placementId}`}
                kind="outline"
              >
                View current placement
              </LinkBtn>
            </ErrorBanner>
          )}
        </>
      )}
      <Field
        label={link ? 'Label override' : draft.kind === 'equipment' ? 'Label (required)' : 'Label'}
        htmlFor="placement-label"
      >
        <Input
          id="placement-label"
          value={draft.label ?? ''}
          onChange={(e) => patch({ label: e.target.value })}
          placeholder={mounted?.label ?? (link ? 'Use asset name' : undefined)}
        />
      </Field>
      {item && !install && available.length > 1 && (
        <Field label="Destination rack" htmlFor="placement-rack">
          <Select
            id="placement-rack"
            value={targetId}
            onChange={(e) => {
              setTargetId(e.target.value);
              if (draft.parentId) reposition('mount');
            }}
          >
            {available.map((r) => (
              <option key={r.id} value={r.id}>
                {rackName(r)}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {lookupError ? (
        <ErrorBanner title="Location unavailable" detail="Could not check the asset or rack.">
          <Btn kind="outline" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </Btn>
        </ErrorBanner>
      ) : pending ? (
        <span role="status">Checking location…</span>
      ) : null}
      {target && !install && (
        <>
          {draft.kind !== 'shelf' && (
            <Field label="Placement" htmlFor="placement-mount">
              <Select
                id="placement-mount"
                value={draft.parentId ?? draft.rail ?? 'mount'}
                onChange={(e) => reposition(e.target.value)}
              >
                <option value="mount">Rack units</option>
                <option value="left">0U · Left rail</option>
                <option value="right">0U · Right rail</option>
                {shelves.map((s) => (
                  <option key={s.id} value={s.id}>
                    {locationText(target, s)} · {rackLabel(s)}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {draft.face && (
            <>
              <div className={styles.fields}>
                <Field label="Mounting face" htmlFor="placement-face">
                  <Select
                    id="placement-face"
                    value={draft.face}
                    onChange={(e) => patch({ face: e.target.value === 'front' ? 'front' : 'rear' })}
                  >
                    <option value="front">Front</option>
                    <option value="rear">Rear</option>
                  </Select>
                </Field>
                <Field label="Starting U" htmlFor="placement-start">
                  <Input
                    type="number"
                    id="placement-start"
                    min={1}
                    max={target.height}
                    value={start || ''}
                    onChange={(e) => {
                      setStart(Number(e.target.value));
                      setValidation(undefined);
                    }}
                  />
                </Field>
                <Field label="Height (U)" htmlFor="placement-height">
                  <Input
                    type="number"
                    id="placement-height"
                    min={1}
                    max={target.height}
                    value={height || ''}
                    disabled={keepSize}
                    onChange={(e) => patch({ height: Number(e.target.value) })}
                  />
                </Field>
              </div>
              <Checkbox
                label="Full depth"
                hint={
                  keepSize
                    ? 'Preserving the existing device height and depth'
                    : 'Occupies both faces of the rack'
                }
                checked={placement.fullDepth}
                disabled={keepSize}
                onChange={(fullDepth) => patch({ fullDepth })}
              />
            </>
          )}
          {draft.rail && (
            <Field label="Rail order" htmlFor="rail-order">
              <Input
                type="number"
                id="rail-order"
                value={draft.railOrder || ''}
                min={1}
                max={10000}
                onChange={(e) => patch({ railOrder: Number(e.target.value) })}
              />
            </Field>
          )}
          {draft.kind === 'shelf' && (
            <Field label="Shelf positions" htmlFor="placement-size">
              <Input
                type="number"
                id="placement-size"
                min={2}
                max={RACK_MAX_POSITIONS}
                value={draft.positions || ''}
                onChange={(e) => patch({ positions: Number(e.target.value) })}
              />
            </Field>
          )}
          {parent && (
            <Field label="Position" htmlFor="placement-position">
              <Select
                id="placement-position"
                value={draft.position ?? ''}
                onChange={(e) => patch({ position: Number(e.target.value) })}
              >
                {draft.position === null && <option value="">Shelf full</option>}
                {shelfContents(target, parent).map((p, i) => (
                  <option key={i} disabled={!!p && p.id !== existing?.id} value={i + 1}>
                    {i + 1} · {p ? rackLabel(p) : 'Free'}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </>
      )}
      <div className={styles.row}>
        <Field label="Colour" htmlFor="placement-color">
          <Input
            type="color"
            id="placement-color"
            value={placement.color ?? '#7799bb'}
            onChange={(e) => patch({ color: e.target.value })}
            style={{ padding: 2, width: 56 }}
          />
        </Field>
        {draft.color ? (
          <Btn kind="outline" onClick={() => patch({ color: null })}>
            Use default colour
          </Btn>
        ) : (
          <span className={styles.meta}>
            {mounted?.color ? 'Keeping current colour' : 'Using default colour'}
          </span>
        )}
      </div>
      <Field label="Notes" htmlFor="placement-notes">
        <Textarea
          id="placement-notes"
          value={draft.notes ?? ''}
          placeholder={mounted?.notes ?? undefined}
          onChange={(e) => patch({ notes: e.target.value })}
        />
      </Field>
      <div className={styles.stackSmall} aria-live="polite">
        {from && (
          <span className={styles.clip} title={from}>
            From · {from}
          </span>
        )}
        {to && (
          <span className={styles.clip} title={to}>
            To · {to}
          </span>
        )}
        {retry > 0 && !stale && (
          <span className={styles.meta}>
            Review your draft against the refreshed locations before saving.
          </span>
        )}
        {mounted && <span>This will move the existing device and free its original position.</span>}
        {(block || validation) && <ErrorBanner title={block || validation!} tone="warn" />}
      </div>
      <div className={styles.row}>
        <Btn kind="outline" disabled={disabled} onClick={cancel}>
          Cancel
        </Btn>
        <Btn
          kind="primary"
          disabled={
            disabled ||
            pending ||
            lookupError ||
            !!block ||
            unchanged ||
            !!(item && elsewhere) ||
            (link && !draft.assetId)
          }
          onClick={submit}
        >
          {install
            ? 'Install'
            : mounted || targetId !== rack.id
              ? 'Move'
              : item
                ? 'Save changes'
                : 'Add to rack'}
        </Btn>
      </div>
    </div>
  );
}
