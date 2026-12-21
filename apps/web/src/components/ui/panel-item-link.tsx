import Link from 'next/link';
import type { CSSProperties, ReactNode } from 'react';
import type { IconComponent } from './icon';

export function PanelItemLink({
  href,
  title,
  icon: ItemIcon,
  iconColor = 'var(--accent)',
  className,
  style,
  children,
}: {
  href: string;
  title: string;
  icon: IconComponent;
  iconColor?: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      className={className}
      style={{
        flex: 1,
        minWidth: 0,
        display: 'grid',
        gridTemplateColumns: '20px minmax(0, 1fr)',
        gap: '1px 8px',
        color: 'var(--text)',
        textDecoration: 'none',
        ...style,
      }}
    >
      <span
        aria-hidden
        style={{
          gridRow: '1 / span 2',
          alignSelf: 'center',
          height: 20,
          display: 'grid',
          placeItems: 'center',
          color: iconColor,
        }}
      >
        <ItemIcon size={13} />
      </span>
      <span
        title={title}
        style={{
          fontSize: 12.5,
          fontWeight: 500,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {title}
      </span>
      <span
        style={{
          fontSize: 10.5,
          color: 'var(--muted)',
          fontFamily: 'var(--font-mono)',
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexWrap: 'wrap',
          minWidth: 0,
        }}
      >
        {children}
      </span>
    </Link>
  );
}
