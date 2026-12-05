'use client';

import { useState } from 'react';
import { Input, Select } from '../ui';

/**
 * Sync-schedule interval picker shared by every integration surface
 * (create dialog + credentials tab, all drivers).
 *
 * Operators pick a human interval; the wire/storage format stays the
 * 5-field UTC cron the scheduler already consumes, so the API contract
 * and existing rows are untouched. A stored cron that matches no preset
 * (hand-entered before this picker existed, or set via the API) is
 * surfaced as a "Custom" option holding the exact value — it is never
 * silently rewritten.
 */
export interface SyncSchedulePreset {
  /** Exact cron persisted on `Integration.syncCron`. */
  cron: string;
  label: string;
  /** Interval length, for ordering in tables. */
  minutes: number;
}

export const SYNC_SCHEDULE_PRESETS: SyncSchedulePreset[] = [
  { cron: '*/5 * * * *', label: 'Every 5 minutes', minutes: 5 },
  { cron: '*/10 * * * *', label: 'Every 10 minutes', minutes: 10 },
  { cron: '*/15 * * * *', label: 'Every 15 minutes', minutes: 15 },
  { cron: '*/30 * * * *', label: 'Every 30 minutes', minutes: 30 },
  { cron: '0 * * * *', label: 'Every hour', minutes: 60 },
  { cron: '0 */2 * * *', label: 'Every 2 hours', minutes: 120 },
  { cron: '0 */3 * * *', label: 'Every 3 hours', minutes: 180 },
  { cron: '0 */4 * * *', label: 'Every 4 hours', minutes: 240 },
  { cron: '0 */6 * * *', label: 'Every 6 hours', minutes: 360 },
  { cron: '0 */8 * * *', label: 'Every 8 hours', minutes: 480 },
  { cron: '0 */12 * * *', label: 'Every 12 hours', minutes: 720 },
  { cron: '0 0 * * *', label: 'Every 24 hours (00:00 UTC)', minutes: 1440 },
];

function findPreset(cron: string): SyncSchedulePreset | undefined {
  const trimmed = cron.trim();
  return SYNC_SCHEDULE_PRESETS.find((p) => p.cron === trimmed);
}

/**
 * A once-a-day cron (`M H * * *`), so operators can stagger integrations
 * across the night instead of every interval preset firing at 00:00 UTC.
 */
export interface DailySyncTime {
  hour: number;
  minute: number;
}

/** Select value for the daily mode; never stored. */
const DAILY_OPTION = '__daily__';
const DEFAULT_DAILY_CRON = '0 0 * * *';
// Any whitespace between fields, as the scheduler's cron parser accepts.
const DAILY_CRON = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/;

/** The UTC time of a once-a-day cron, or `null` for any other cron. */
export function parseDailySyncCron(cron: string | null | undefined): DailySyncTime | null {
  const match = DAILY_CRON.exec((cron ?? '').trim());
  if (!match) return null;
  const minute = Number(match[1]);
  const hour = Number(match[2]);
  if (minute > 59 || hour > 23) return null;
  return { hour, minute };
}

/** The cron for a daily run at `HH:MM` UTC, or `null` for an invalid time. */
export function dailySyncCron(time: string): string | null {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return `${minute} ${hour} * * *`;
}

function formatDailyTime({ hour, minute }: DailySyncTime): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** Preset label for a stored cron, a daily-time label, or `null`. */
export function describeSyncCron(cron: string | null | undefined): string | null {
  if (!cron) return null;
  const preset = findPreset(cron);
  if (preset) return preset.label;
  const daily = parseDailySyncCron(cron);
  return daily ? `Daily at ${formatDailyTime(daily)} UTC` : null;
}

/**
 * Table sort key: preset interval in minutes (a daily time counts as 24
 * hours); other custom crons sort after every preset (their true cadence
 * is unknown without a parser).
 */
export function syncCronSortMinutes(cron: string | null | undefined): number | null {
  if (!cron) return null;
  const preset = findPreset(cron);
  if (preset) return preset.minutes;
  return parseDailySyncCron(cron) ? 1440 : Number.MAX_SAFE_INTEGER;
}

/**
 * Field help matching the current selection. Keeps the exact cron
 * visible once an interval is chosen so operators can correlate with
 * scheduler logs, without asking anyone to write cron themselves.
 */
export function syncScheduleHelp(kind: 'security' | 'pull', value: string): string {
  const trimmed = value.trim();
  const preset = findPreset(trimmed);
  const daily = preset ? null : parseDailySyncCron(trimmed);
  let base: string;
  if (trimmed === '') {
    base =
      "Inherits the global default schedule; administrators can set that default to 'off' to disable scheduled runs.";
  } else if (daily) {
    base = `Runs once a day at ${formatDailyTime(daily)} UTC (cron ${trimmed}). Give each integration its own time to spread the load.`;
  } else if (preset && preset.minutes >= 60) {
    base = `Runs on UTC cron ${trimmed}. Every interval of an hour or more also runs at 00:00 UTC, so integrations on different intervals still start together; pick a daily time to spread them out.`;
  } else {
    base = `Runs on UTC cron ${trimmed}.`;
  }
  return kind === 'security'
    ? `Each run checks registered Cloudflare lists and repairs drift, then syncs domains when domain sync is on. ${base}`
    : base;
}

export function SyncScheduleSelect({
  id,
  value,
  onChange,
}: {
  id?: string;
  /** Stored cron, or `''` to inherit the global default. */
  value: string;
  onChange: (next: string) => void;
}) {
  const trimmed = value.trim();
  const preset = findPreset(trimmed);
  const daily = parseDailySyncCron(trimmed);
  // Daily mode is sticky once chosen: picking 00:00 stores the same cron
  // as the 24-hour preset, and the time field must not vanish mid-edit.
  const [dailyChosen, setDailyChosen] = useState(() => daily !== null && !preset);
  const showDaily = daily !== null && (dailyChosen || !preset);
  const isCustom = trimmed !== '' && !preset && !daily;
  const selectValue = showDaily ? DAILY_OPTION : trimmed;
  return (
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <Select
        id={id}
        value={selectValue}
        style={{ flex: '1 1 220px' }}
        onChange={(e) => {
          const next = e.target.value;
          if (next === DAILY_OPTION) {
            setDailyChosen(true);
            if (!daily) onChange(DEFAULT_DAILY_CRON);
            return;
          }
          setDailyChosen(false);
          onChange(next);
        }}
      >
        <option value="">Inherit global default</option>
        {SYNC_SCHEDULE_PRESETS.map((p) => (
          <option key={p.cron} value={p.cron}>
            {p.label}
          </option>
        ))}
        <option value={DAILY_OPTION}>Daily at a set time (UTC)</option>
        {isCustom && (
          <option value={trimmed}>{`Custom — ${trimmed} (UTC cron)`}</option>
        )}
      </Select>
      {showDaily && daily && (
        <Input
          type="time"
          aria-label="Daily sync time (UTC)"
          value={formatDailyTime(daily)}
          style={{ flex: '0 0 120px' }}
          onChange={(e) => {
            // An incomplete time reads as ''; keep the last valid one.
            const cron = dailySyncCron(e.target.value);
            if (cron) onChange(cron);
          }}
        />
      )}
    </div>
  );
}
