'use client';

import { Btn, LinkBtn } from '@/components/ui';
import styles from './print.module.css';

export function PrintActions({ href }: { href: string }) {
  return (
    <div className={styles.actions}>
      <LinkBtn href={href} kind="outline" size="md">
        Back to rack
      </LinkBtn>
      <Btn kind="primary" size="md" onClick={() => window.print()}>
        Print / Save as PDF
      </Btn>
    </div>
  );
}
