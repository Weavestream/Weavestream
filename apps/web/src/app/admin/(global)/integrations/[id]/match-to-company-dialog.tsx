'use client';

import { useRef, useState } from 'react';
import { Btn, CompanyPicker, Dialog, Field, Tag, type CompanyPickerValue } from '../../../../../components/ui';
import type { BatchOutcome } from './mapping-requests';

/**
 * Matches one unmatched upstream organization to a company the operator
 * picks. Nothing is saved until "Match" is pressed; the screen owns the
 * request and its messages through `onSubmit`.
 */
export function MatchToCompanyDialog({
  organization,
  onSubmit,
  onClose,
}: {
  organization: { externalId: string; name: string };
  onSubmit: (companyId: string) => Promise<BatchOutcome>;
  onClose: () => void;
}) {
  const [company, setCompany] = useState<CompanyPickerValue | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set before the first await: a second press in the same tick is not a second request.
  const inFlight = useRef(false);

  async function submit() {
    if (!company || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      const outcome = await onSubmit(company.id);
      if (outcome.cancelled) return;
      if (outcome.failed) {
        setError(outcome.failed);
        return;
      }
      // Refused without a failure (already mapped, for example): stay open and say why.
      if (outcome.saved.size === 0) {
        setError(outcome.missed.map((m) => m.reason).join(' ') || 'The match was not saved.');
        return;
      }
      onClose();
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title="Match to a company"
      width={480}
      footer={
        <>
          <Btn kind="ghost" onClick={onClose} disabled={pending}>
            Cancel
          </Btn>
          <Btn kind="primary" onClick={() => void submit()} loading={pending} disabled={!company}>
            Match
          </Btn>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <p style={{ margin: 0, fontSize: 13 }}>
          Upstream organization: <strong>{organization.name}</strong>{' '}
          <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--muted)' }}>({organization.externalId})</span>
        </p>
        <Field label="Weavestream company" help="Synced records will be inserted into this company.">
          <CompanyPicker value={company} onChange={setCompany} />
        </Field>
        {error && <Tag tone="danger">{error}</Tag>}
      </div>
    </Dialog>
  );
}
