'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Btn, Dialog, ErrorBanner, Field, Input } from '../ui';
import { MentionList, type MentionListHandle } from './mention-list';
import { queryMentions, type MentionSuggestionItem } from './mention-search';

export function MarkdownLinkDialog({
  companyId,
  onPick,
  onClose,
}: {
  companyId: string;
  onPick: (item: MentionSuggestionItem) => void;
  onClose: () => void;
}) {
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<MentionListHandle>(null);
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<MentionSuggestionItem[] | 'loading' | 'error'>([]);
  const needle = query.trim();

  useEffect(() => {
    input.current?.focus();
  }, []);

  useEffect(() => {
    if (!needle) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const results = await queryMentions(needle, companyId, controller.signal);
      if (!controller.signal.aborted) setItems(results ?? 'error');
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [needle, companyId]);

  return (
    <Dialog
      open
      title="Insert link"
      width={460}
      onClose={onClose}
      footer={
        <Btn kind="ghost" onClick={onClose}>
          Cancel
        </Btn>
      }
    >
      <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'minmax(0, 1fr)' }}>
        <Field
          label="Search this company"
          htmlFor={inputId}
          help="Anyone who can read this article can see the link text. Opening the record requires access."
        >
          <Input
            id={inputId}
            ref={input}
            type="text"
            placeholder="Search assets, articles, or passwords…"
            autoComplete="off"
            value={query}
            onChange={(event) => {
              const next = event.target.value;
              setQuery(next);
              if (next.trim() !== needle) setItems(next.trim() ? 'loading' : []);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (list.current?.onKeyDown(event.nativeEvent) || event.key === 'Enter') {
                event.preventDefault();
              }
            }}
          />
        </Field>
        {items === 'loading' ? (
          <span role="status">Searching…</span>
        ) : items === 'error' ? (
          <ErrorBanner title="Search failed. Try again." />
        ) : needle ? (
          <MentionList ref={list} items={items} command={onPick} />
        ) : null}
      </div>
    </Dialog>
  );
}
