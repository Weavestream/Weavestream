'use client';

import { useEffect, useRef, type CSSProperties } from 'react';

/**
 * Plain inline checkbox with a label and optional hint line — the
 * dialog-form boolean control. Distinct from `CheckboxOption`, the card-styled
 * option control in `choice-option.tsx`: this one is bare,
 * for stacking inside dialog forms.
 *
 * Lifted out of the alerts and backups admin clients, which each carried
 * an identical local copy (`Checkbox` / `CheckboxRow`).
 */
/** Keeps the label as the accessible name while showing only the box (table row selection). */
const VISUALLY_HIDDEN: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
};

export function Checkbox({
  label,
  checked,
  onChange,
  hint,
  disabled = false,
  labelHidden = false,
  indeterminate = false,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  hint?: string;
  disabled?: boolean;
  /** Show only the box; the label stays the accessible name. */
  labelHidden?: boolean;
  /** Some but not all of a group are on (a header select-all). Shown on the box; `checked` should be false then. */
  indeterminate?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <label
      style={{
        display: 'flex',
        gap: 8,
        alignItems: 'flex-start',
        fontSize: 13,
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.6 : 1,
      }}
    >
      <input
        ref={inputRef}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        style={{ marginTop: 3, accentColor: 'var(--accent)' }}
      />
      <span style={labelHidden ? VISUALLY_HIDDEN : { flex: 1 }}>
        {label}
        {hint && (
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
            {hint}
          </div>
        )}
      </span>
    </label>
  );
}
