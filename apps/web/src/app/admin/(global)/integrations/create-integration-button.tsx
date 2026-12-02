'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import type {
  DriverDescriptor,
  DriverFieldDescriptor,
  IntegrationDto,
} from '@weavestream/shared';
import { apiFetch } from '../../../../lib/api';
import {
  Btn,
  Dialog,
  Field,
  Icon,
  Input,
  Select,
  Tag,
  useToast,
} from '../../../../components/ui';
import {
  SyncScheduleSelect,
  syncScheduleHelp,
} from '../../../../components/integrations/sync-schedule';
import { DriverFieldsEditor } from './driver-fields-editor';
import { safeIntegrationProblemMessage } from './integration-feedback';
import { CustomApiCreateFields } from './custom-api/create-fields';
import {
  bundleComplete,
  customApiCreatePayload,
  issuesOf,
  newDefinition,
  secretKeysFor,
  type CustomApiDraft,
} from './custom-api/definition-draft';

const newCustomApiDraft = () => newDefinition('', { method: 'bearer' });

/**
 * Phase 11 — "New integration" button + dialog.
 *
 * The dialog is driver-aware: picking a driver dynamically renders the
 * config + secret fields the driver advertises in `DriverDescriptor`.
 * No driver-specific code lives here — the descriptors carry every
 * label, hint, and required flag.
 */
export function CreateIntegrationButton({
  drivers,
  existing = [],
}: {
  drivers: DriverDescriptor[];
  /** Existing integrations: an OAuth provider (Google, Microsoft) is added once; the API refuses a second. */
  existing?: Array<Pick<IntegrationDto, 'driver'>>;
}) {
  const router = useRouter();
  // The picker lists drivers by name; the API returns them in registration order.
  const sortedDrivers = useMemo(
    () => [...drivers].sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' })),
    [drivers],
  );
  const takenProviders = useMemo(
    () => new Set(existing.map((i) => drivers.find((d) => d.key === i.driver)?.oauth?.provider).filter(Boolean)),
    [existing, drivers],
  );
  const isTaken = (d: DriverDescriptor) => Boolean(d.oauth && takenProviders.has(d.oauth.provider));
  const firstFree = sortedDrivers.find((d) => !isTaken(d))?.key ?? '';
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [driverKey, setDriverKey] = useState<string>(firstFree);
  const [name, setName] = useState('');
  const [config, setConfig] = useState<Record<string, unknown>>({});
  const [secret, setSecret] = useState<Record<string, unknown>>({});
  const [syncCron, setSyncCron] = useState<string>('');
  // Drivers configured by an API definition (Custom API).
  const [draft, setDraft] = useState<CustomApiDraft>(newCustomApiDraft);
  const [imported, setImported] = useState(false);

  const driver = useMemo(
    () => drivers.find((d) => d.key === driverKey) ?? null,
    [drivers, driverKey],
  );

  function reset() {
    setDriverKey(firstFree);
    setName('');
    setConfig({});
    setSecret({});
    setSyncCron('');
    setDraft(newCustomApiDraft());
    setImported(false);
    setError(null);
  }

  function close() {
    if (pending) return;
    setOpen(false);
    reset();
  }

  const apiDefinition = driver?.capabilities.apiDefinition === true;

  const requiredOk = useMemo(() => {
    if (!driver || !name.trim()) return false;
    if (apiDefinition) return issuesOf(draft).size === 0 && bundleComplete(secretKeysFor(draft), secret);
    for (const f of driver.configFields) {
      if (f.required && (config[f.key] === undefined || config[f.key] === '')) {
        return false;
      }
    }
    for (const f of driver.secretFields) {
      if (f.required && (secret[f.key] === undefined || secret[f.key] === '')) {
        return false;
      }
    }
    return true;
  }, [driver, name, config, secret, apiDefinition, draft]);

  async function submit() {
    if (!driver) return;
    setError(null);
    setPending(true);
    // An API definition is sent whole, with exactly the secret keys it
    // needs; descriptor fields do not list them (secret headers).
    const payload = apiDefinition
      ? customApiCreatePayload(draft, secret)
      : {
          config: stripEmpty(config, driver.configFields),
          ...(Object.keys(secret).length > 0
            ? { secret: stripEmpty(secret, driver.secretFields) }
            : {}),
        };
    const body = {
      driver: driver.key,
      name: name.trim(),
      ...payload,
      ...(syncCron.trim() ? { syncCron: syncCron.trim() } : {}),
      status: 'PAUSED' as const,
    };
    const res = await apiFetch<IntegrationDto>('/admin/integrations', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    setPending(false);
    if (!res.ok || !res.data) {
      const message = safeIntegrationProblemMessage(
        res.problem,
        'Could not create integration.',
        secret,
      );
      setError(message);
      toast.push(message, 'danger');
      return;
    }
    toast.push('Integration created.', 'ok');
    setOpen(false);
    reset();
    router.push(`/admin/integrations/${res.data.id}`);
    router.refresh();
  }

  if (drivers.length === 0) {
    return (
      <Tag tone="warn">No drivers registered — rebuild the API to install drivers.</Tag>
    );
  }

  return (
    <>
      <Btn kind="primary" icon={Icon.plus} onClick={() => setOpen(true)}>
        New integration
      </Btn>
      <Dialog
        open={open}
        onClose={close}
        title="Create integration"
        width={560}
        footer={
          <>
            <Btn kind="ghost" onClick={close} disabled={pending}>
              Cancel
            </Btn>
            <Btn
              kind="primary"
              onClick={submit}
              loading={pending}
              disabled={!requiredOk}
            >
              Create integration
            </Btn>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <Field label="Driver" htmlFor="i-driver">
            <Select
              id="i-driver"
              value={driverKey}
              onChange={(e) => {
                setDriverKey(e.target.value);
                setConfig({});
                setSecret({});
                setDraft(newCustomApiDraft());
                setImported(false);
              }}
            >
              {sortedDrivers.map((d) => (
                <option key={d.key} value={d.key} disabled={isTaken(d)}>
                  {isTaken(d) ? `${d.label} (already added: connect more clients on it)` : d.label}
                </option>
              ))}
            </Select>
          </Field>
          {driver?.description && (
            <p
              style={{
                margin: 0,
                fontSize: 12.5,
                color: 'var(--muted)',
                lineHeight: 1.5,
              }}
            >
              {driver.description}
            </p>
          )}
          <Field
            label="Display name"
            htmlFor="i-name"
            help="Operator-facing label. Pick something specific — you can host more than one of the same driver."
          >
            <Input
              id="i-name"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={driver ? `${driver.label} (production)` : 'Action1 (production)'}
              maxLength={100}
            />
          </Field>
          {driver && apiDefinition && (
            <CustomApiCreateFields
              draft={draft}
              onDraftChange={setDraft}
              secret={secret}
              onSecretChange={setSecret}
              imported={imported}
              onImportedChange={setImported}
            />
          )}
          {driver && !apiDefinition && driver.configFields.length > 0 && (
            <DriverFieldsEditor
              title="Configuration"
              fields={driver.configFields}
              values={config}
              onChange={setConfig}
            />
          )}
          {driver && !apiDefinition && driver.secretFields.length > 0 && (
            <DriverFieldsEditor
              title="Credentials"
              help="Encrypted at rest with the workspace integration key."
              fields={driver.secretFields}
              values={secret}
              onChange={setSecret}
              isSecret
            />
          )}
          <Field
            label="Sync schedule"
            htmlFor="i-cron"
            help={syncScheduleHelp(
              driver?.capabilities.kind === 'security' ? 'security' : 'pull',
              syncCron,
            )}
          >
            <SyncScheduleSelect
              id="i-cron"
              value={syncCron}
              onChange={setSyncCron}
            />
          </Field>
          {error && <Tag tone="danger">{error}</Tag>}
          <Tag tone="info">
            New integrations start <strong>paused</strong>. Finish setup,
            then activate.
          </Tag>
        </div>
      </Dialog>
    </>
  );
}

function stripEmpty(
  values: Record<string, unknown>,
  fields: DriverFieldDescriptor[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = values[f.key];
    if (v === undefined || v === '' || v === null) continue;
    out[f.key] = v;
  }
  return out;
}
