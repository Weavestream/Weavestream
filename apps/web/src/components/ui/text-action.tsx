import type { ReactNode } from 'react';

/**
 * A small accent-coloured text button for secondary row actions ("Show
 * changes", "Restore this field"), where a bordered `Btn` would be too
 * heavy. The padding gives a touch-friendly hit area without changing the
 * text size.
 */
export function TextAction({
  children,
  disabled,
  onClick,
  label,
}: {
  children: ReactNode;
  disabled?: boolean;
  onClick: () => void;
  /** Accessible name when the visible text alone is ambiguous. */
  label?: string;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      aria-label={label}
      style={{
        border: 0,
        background: 'transparent',
        padding: '6px 0',
        minHeight: 32,
        color: disabled ? 'var(--muted)' : 'var(--accent)',
        fontSize: 11.5,
        cursor: disabled ? 'default' : 'pointer',
        whiteSpace: 'nowrap',
      }}
    >
      {children}
    </button>
  );
}
