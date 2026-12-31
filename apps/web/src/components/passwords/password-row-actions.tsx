'use client';

import { useState, type ReactNode } from 'react';
import { apiFetch } from '../../lib/api';
import { copyToClipboard, copyWithPromise } from '@weavestream/shared/browser';
import { problemMessage } from '@weavestream/shared';
import { Btn, Icon, useToast } from '../ui';

export interface PasswordRowActionsProps {
  companyId: string;
  passwordId: string;
  username: string | null;
  url: string | null;
  requiresReason?: boolean;
  hasTotp?: boolean;
  fixedSlots?: boolean;
  /**
   * Opt-in table treatment: the icons rest at `--faint` and lift as the
   * pointer enters the row, so three glyphs per row stop competing with
   * the data they sit beside.
   *
   * Off everywhere by default. The detail sidebar has no row to hover,
   * so it must keep the strength it has today — which is exactly why
   * this is a prop rather than a change to how the component paints.
   */
  recessive?: boolean;
}

export function PasswordRowActions({
  companyId,
  passwordId,
  username,
  url,
  requiresReason,
  hasTotp = false,
  fixedSlots = false,
  recessive,
}: PasswordRowActionsProps) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [promptOpen, setPromptOpen] = useState(false);
  const [reason, setReason] = useState('');

  async function copyUsername() {
    if (!username) return;
    const ok = await copyToClipboard(username);
    toast.push(ok ? 'Username copied' : 'Clipboard unavailable', ok ? 'ok' : 'danger');
  }

  async function copyUrl() {
    if (!url) return;
    const ok = await copyToClipboard(url);
    toast.push(ok ? 'URL copied' : 'Clipboard unavailable', ok ? 'ok' : 'danger');
  }

  function copyTotp() {
    setBusy(true);
    let codePromise: Promise<string> | null = null;
    void copyWithPromise(() => {
      codePromise ??= (async () => {
        const res = await apiFetch<{ code: string }>(
          `/companies/${companyId}/passwords/${passwordId}/totp`,
          { method: 'POST' },
        );
        if (!res.ok || !res.data) {
          throw new Error(problemMessage(res.problem) ?? 'Failed to generate TOTP');
        }
        return res.data.code;
      })();
      return codePromise;
    }).then((ok) => {
      setBusy(false);
      toast.push(
        ok ? 'One-time code copied' : 'Could not copy one-time code',
        ok ? 'ok' : 'danger',
      );
    });
  }

  function copyPassword(withReason?: string) {
    // MUST stay synchronous up to the `copyWithPromise` call: the
    // browser binds the clipboard write to *this* click's gesture
    // token, and any `await` before that strips the token away, which
    // is exactly what produced the earlier "Clipboard unavailable"
    // errors. Side-effects happen in the `.then` callback instead.
    setBusy(true);
    let needsReason = false;
    void copyWithPromise(async () => {
      const body: Record<string, unknown> = {};
      if (withReason) body.reason = withReason;
      const res = await apiFetch<{ password: string }>(
        `/companies/${companyId}/passwords/${passwordId}/reveal`,
        { method: 'POST', body: JSON.stringify(body) },
      );
      if (!res.ok || !res.data) {
        const problem = res.problem as { error?: string } | undefined;
        if (problem?.error === 'ReasonRequired') needsReason = true;
        throw new Error(problemMessage(problem) ?? 'Failed to reveal password');
      }
      return res.data.password;
    }).then((ok) => {
      setBusy(false);
      if (needsReason) {
        setPromptOpen(true);
        return;
      }
      toast.push(ok ? 'Password copied' : 'Clipboard unavailable', ok ? 'ok' : 'danger');
    });
  }

  function handleCopyPassword() {
    if (requiresReason) {
      setPromptOpen(true);
      return;
    }
    copyPassword(undefined);
  }

  if (promptOpen) {
    return (
      <div
        style={{
          display: 'inline-flex',
          gap: 4,
          alignItems: 'center',
          minWidth: 0,
        }}
      >
        <input
          autoFocus
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Reason…"
          style={{
            minWidth: 0,
            width: 140,
            padding: '4px 6px',
            border: '1px solid var(--line)',
            borderRadius: 5,
            fontSize: 12,
            background: 'var(--panel)',
            color: 'var(--text)',
          }}
        />
        <Btn
          size="sm"
          kind="primary"
          disabled={!reason.trim() || busy}
          onClick={() => {
            const r = reason.trim();
            setReason('');
            setPromptOpen(false);
            copyPassword(r);
          }}
        >
          OK
        </Btn>
        <Btn
          size="sm"
          onClick={() => {
            setPromptOpen(false);
            setReason('');
          }}
          iconOnly
        >
          <Icon.x size={12} />
        </Btn>
      </div>
    );
  }

  // `Btn` writes `color` into the inline style, which no stylesheet rule
  // can outrank without `!important`. So the buttons resolve their ink
  // from a custom property instead and `.row-actions` in globals.css
  // moves that property per state — the one hook a parent row's `:hover`
  // can actually reach.
  const ink = recessive ? { color: 'var(--row-action-ink, var(--text-2))' } : undefined;

  const slot = (button: ReactNode, key: string) =>
    fixedSlots ? (
      <span key={key} style={{ width: 26, height: 26, display: 'inline-flex' }}>
        {button}
      </span>
    ) : (
      button
    );

  return (
    <div
      className={recessive ? 'row-actions' : undefined}
      style={{
        display: fixedSlots ? 'inline-grid' : 'inline-flex',
        gridTemplateColumns: fixedSlots ? 'repeat(4, 26px)' : undefined,
        alignItems: 'center',
        gap: 4,
        flexWrap: 'nowrap',
      }}
    >
      {slot(
        hasTotp ? (
          <Btn
            size="sm"
            disabled={busy}
            onClick={copyTotp}
            title="Copy one-time code"
            aria-label="Copy one-time code"
            style={ink}
            iconOnly
          >
            <Icon.clock size={12} stroke={2} />
          </Btn>
        ) : null,
        'totp',
      )}
      {slot(
        url ? (
          <Btn
            size="sm"
            disabled={busy}
            onClick={() => void copyUrl()}
            title="Copy URL"
            aria-label="Copy URL"
            style={ink}
            iconOnly
          >
            <Icon.link size={12} stroke={2} />
          </Btn>
        ) : null,
        'url',
      )}
      {slot(
        username ? (
          <Btn
            size="sm"
            disabled={busy}
            onClick={() => void copyUsername()}
            title="Copy username"
            aria-label="Copy username"
            style={ink}
            iconOnly
          >
            <Icon.person size={12} stroke={2} />
          </Btn>
        ) : null,
        'username',
      )}
      {slot(
        <Btn
          size="sm"
          disabled={busy}
          onClick={handleCopyPassword}
          title="Copy password"
          aria-label="Copy password"
          style={ink}
          iconOnly
        >
          <Icon.copy size={12} stroke={2} />
        </Btn>,
        'password',
      )}
    </div>
  );
}
