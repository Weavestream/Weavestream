import type { IntegrationSection, IntegrationSectionGroup } from '@weavestream/shared';
import {
  badge,
  bool,
  datetime,
  enumLabel,
  fin,
  group,
  list,
  num,
  obj,
  str,
  text,
  type Lookup,
  type Row,
} from '../section-rows.js';

/**
 * Pure builders for the UniFi section on the asset page
 * (integrationSectionSchema). Read-only text: nothing here writes back.
 *
 * Console (Site Manager) devices get the Device and Site groups from the
 * list fields. Network site devices also carry a `details` state: the
 * detail and statistics reads, or a note that they were not loaded this
 * run. Every UniFi field is optional and tolerated: a missing value drops
 * its row, an unknown enum value shows as its raw text with a neutral tone.
 */

export const UNIFI_SECTION_TITLE = 'UniFi';
/** Shown when a device's details were not read this run (run cap or rate limit). */
export const UNIFI_NOT_LOADED_NOTE = 'Details not loaded this run (rate limit)';
/** Shown when a device's details were attempted and UniFi did not answer. */
export const UNIFI_DETAIL_FAILED_NOTE = 'Details not loaded this run (UniFi did not answer)';

type Obj = Record<string, unknown>;
type Tone = 'neutral' | 'success' | 'warning' | 'danger';

/**
 * What the driver read for a device on the Network site path.
 * - `none`: a console (Site Manager) device, which takes no extra call.
 * - `notLoaded`: skipped this run (the per-run cap, or a rate limit).
 * - `loaded`: the reads were attempted; each may have failed on its own.
 */
export type UniFiDetailsState =
  | { state: 'none' }
  | { state: 'notLoaded' }
  | { state: 'loaded'; detail: Lookup<Obj>; statistics: Lookup<Obj> };

/** Device states Weavestream knows, with the tone each one gets. */
const STATE_TONES: Readonly<Record<string, Tone>> = {
  ONLINE: 'success',
  OFFLINE: 'danger',
  UPDATING: 'warning',
  ADOPTING: 'warning',
  GETTING_READY: 'warning',
  PENDING_ADOPTION: 'warning',
  DELETING: 'neutral',
  CONNECTION_INTERRUPTED: 'neutral',
  ISOLATED: 'neutral',
  U5G_INCORRECT_TOPOLOGY: 'neutral',
};

const KIND_LABEL: Readonly<Record<string, string>> = {
  switch: 'Switch',
  accessPoint: 'Access point',
  gateway: 'Gateway',
  other: 'Other',
};

/** PoE standards as the short form operators read on a port. */
const POE_SHORT: Readonly<Record<string, string>> = {
  '802.3af': 'af',
  '802.3at': 'at',
  '802.3bt': 'bt',
};

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

/** Seconds of uptime as "1 day, 2 hours", "2 hours, 5 minutes" or "5 minutes". */
export function formatUptime(seconds: number | undefined): string | undefined {
  if (seconds === undefined || seconds < 0) return undefined;
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return `${plural(days, 'day')}, ${plural(hours, 'hour')}`;
  if (hours > 0) return `${plural(hours, 'hour')}, ${plural(minutes, 'minute')}`;
  return plural(minutes, 'minute');
}

const upper = (value: unknown): string | undefined => str(value)?.toUpperCase();

/** One port as a line: "Port 5: UP, 1000 of 10000 Mbps, RJ45, PoE af up". */
export function portLine(port: Obj): string | undefined {
  const idx = fin(port.idx);
  if (idx === undefined) return undefined;
  const parts: string[] = [str(port.state) ?? 'Unknown state'];
  const speed = fin(port.speedMbps);
  const max = fin(port.maxSpeedMbps);
  if (speed !== undefined && max !== undefined) parts.push(`${speed} of ${max} Mbps`);
  else if (max !== undefined) parts.push(`${max} Mbps max`);
  else if (speed !== undefined) parts.push(`${speed} Mbps`);
  const connector = str(port.connector);
  if (connector) parts.push(connector);
  const poe = obj(port.poe);
  if (poe?.enabled === false) {
    parts.push('PoE disabled');
  } else if (poe) {
    const standard = str(poe.standard);
    const poeState = str(poe.state)?.toLowerCase();
    if (standard || poeState) {
      const shown = standard ? (POE_SHORT[standard] ?? standard) : undefined;
      parts.push(['PoE', shown, poeState].filter(Boolean).join(' '));
    }
  }
  return `Port ${idx}: ${parts.join(', ')}`;
}

/** One line per radio: "5 GHz: ch 36, 80 MHz, 802.11ax, retries 3.2%". */
export function radioLines(radios: Obj[], statistics: Obj[]): string[] {
  const lines: string[] = [];
  for (const radio of radios) {
    const frequency = fin(radio.frequencyGHz);
    if (frequency === undefined) continue;
    const stats = statistics.find((s) => fin(s.frequencyGHz) === frequency);
    const retries = fin(stats?.txRetriesPct);
    const channel = fin(radio.channel);
    const width = fin(radio.channelWidthMHz);
    const parts = [
      channel !== undefined ? `ch ${channel}` : undefined,
      width !== undefined ? `${width} MHz` : undefined,
      str(radio.wlanStandard),
      retries !== undefined ? `retries ${retries.toFixed(1)}%` : undefined,
    ].filter((part): part is string => !!part);
    lines.push(`${frequency} GHz${parts.length > 0 ? `: ${parts.join(', ')}` : ''}`);
  }
  return lines;
}

/** Ports from a detail record, or none when the shape is not the one the spec names. */
function portsOf(detail: Obj): Obj[] {
  const ports = obj(detail.interfaces)?.ports;
  return Array.isArray(ports)
    ? ports.map(obj).filter((p): p is Obj => p !== undefined && fin(p.idx) !== undefined)
    : [];
}

function radiosOf(detail: Obj): Obj[] {
  const radios = obj(detail.interfaces)?.radios;
  return Array.isArray(radios) ? radios.map(obj).filter((r): r is Obj => r !== undefined) : [];
}

function statisticRadiosOf(statistics: Obj): Obj[] {
  const radios = obj(obj(statistics.interfaces))?.radios;
  return Array.isArray(radios) ? radios.map(obj).filter((r): r is Obj => r !== undefined) : [];
}

/** A value that may be an ISO string or an epoch number. */
const stamp = (value: unknown): string | number | undefined =>
  typeof value === 'string' || typeof value === 'number' ? value : undefined;

const asBool = (value: unknown): boolean | undefined => {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
};

/** "Update available": a boolean, the "true"/"false" text, or a version string as a warning. */
function updateRow(value: unknown): Row {
  const flag = asBool(value);
  if (flag !== undefined) return bool('Update available', flag);
  const version = str(value);
  return version ? badge('Update available', version, 'warning') : null;
}

function kindLabel(kind: unknown): string {
  return (typeof kind === 'string' && KIND_LABEL[kind]) || KIND_LABEL.other!;
}

function stateRow(status: string | undefined): Row {
  if (!status) return null;
  const key = status.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(STATE_TONES, key)) {
    return badge('State', enumLabel(key)!, STATE_TONES[key]!);
  }
  // An unknown state is shown as UniFi sent it, neutral.
  return badge('State', status, 'neutral');
}

function deviceRows(fields: Obj, details: UniFiDetailsState): Row[] {
  const detail = details.state === 'loaded' && details.detail.ok ? details.detail.value : {};
  const rows: Row[] = [
    text('Model', str(fields.model)),
    text('Device kind', kindLabel(fields.deviceKind)),
    stateRow(str(fields.status)),
    text('Firmware version', str(fields.version)),
    text('Firmware status', str(fields.firmwareStatus)),
    updateRow(fields.updateAvailable),
    text('MAC address', str(fields.mac)),
    text('IP address', str(fields.ip)),
    datetime('Adopted', stamp(fields.adoptionTime) ?? stamp(detail.adoptedAt)),
    datetime('Last restart', stamp(fields.startupTime)),
    bool('Managed', asBool(fields.isManaged)),
    text('Note', str(fields.note)),
  ];
  if (details.state === 'notLoaded') {
    rows.push(text('Details', UNIFI_NOT_LOADED_NOTE));
  } else if (details.state === 'loaded') {
    const reasons = [details.detail, details.statistics]
      .map((lookup) => (lookup.ok ? undefined : lookup.reason))
      .filter((reason): reason is string => !!reason);
    for (const reason of new Set(reasons)) rows.push(text('Details', reason));
  }
  return rows;
}

function siteRows(fields: Obj): Row[] {
  return [text('Site', str(fields.siteName)), text('Console', str(fields.hostName))];
}

const round1 = (value: number) => Math.round(value * 10) / 10;
const mbps = (bps: number) => (bps / 1_000_000).toFixed(1);

function healthRows(statistics: Obj): Row[] {
  const uplink = obj(statistics.uplink);
  const tx = fin(uplink?.txRateBps);
  const rx = fin(uplink?.rxRateBps);
  const loads = [fin(statistics.loadAverage1Min), fin(statistics.loadAverage5Min), fin(statistics.loadAverage15Min)];
  const throughput = [
    tx !== undefined ? `TX ${mbps(tx)} Mbps` : undefined,
    rx !== undefined ? `RX ${mbps(rx)} Mbps` : undefined,
  ].filter((part): part is string => !!part);
  const cpu = fin(statistics.cpuUtilizationPct);
  const memory = fin(statistics.memoryUtilizationPct);
  return [
    text('Uptime', formatUptime(fin(statistics.uptimeSec))),
    datetime('Last heartbeat', stamp(statistics.lastHeartbeatAt)),
    cpu !== undefined ? num('CPU utilization (%)', round1(cpu)) : null,
    memory !== undefined ? num('Memory utilization (%)', round1(memory)) : null,
    loads.some((v) => v !== undefined)
      ? text('Load average (1, 5, 15 min)', loads.map((v) => (v === undefined ? 'n/a' : v.toFixed(2))).join(', '))
      : null,
    throughput.length > 0 ? text('Uplink throughput', throughput.join(', ')) : null,
  ];
}

function portRows(detail: Obj): Row[] {
  const ports = portsOf(detail);
  if (ports.length === 0) return [];
  const up = ports.filter((p) => upper(p.state) === 'UP').length;
  const poeInUse = ports.filter((p) => upper(obj(p.poe)?.state) === 'UP').length;
  const lines = ports.map(portLine).filter((line): line is string => !!line);
  return [
    num('Total ports', ports.length),
    num('Ports up', up),
    num('PoE in use', poeInUse),
    lines.length > 0 ? list('Port status', lines) : null,
  ];
}

function radioRows(detail: Obj, statistics: Obj): Row[] {
  const lines = radioLines(radiosOf(detail), statisticRadiosOf(statistics));
  return lines.length > 0 ? [list('Radios', lines)] : [];
}

/** The fixed "Unavailable" row a failed lookup leaves in its group, so the group is never silently gone. */
const unavailable = (label: string): Row[] => [badge(label, 'Unavailable', 'neutral')];

export function buildUniFiSection({
  fields,
  details,
}: {
  fields: Obj;
  details: UniFiDetailsState;
}): IntegrationSection {
  const groups: IntegrationSectionGroup[] = [
    group('device', 'Device', undefined, deviceRows(fields, details)),
    group('site', 'Site', undefined, siteRows(fields)),
  ];

  if (details.state === 'loaded') {
    const kind = typeof fields.deviceKind === 'string' ? fields.deviceKind : 'other';
    const { detail, statistics } = details;

    groups.push(
      group(
        'health',
        'Health',
        undefined,
        statistics.ok ? healthRows(statistics.value) : unavailable('Health'),
      ),
    );
    groups.push(
      group(
        'ports',
        'Ports',
        undefined,
        detail.ok ? portRows(detail.value) : kind === 'accessPoint' ? [] : unavailable('Ports'),
      ),
    );
    groups.push(
      group(
        'radios',
        'Radios',
        undefined,
        detail.ok
          ? radioRows(detail.value, statistics.ok ? statistics.value : {})
          : kind === 'accessPoint'
            ? unavailable('Radios')
            : [],
      ),
    );
  }

  return {
    title: UNIFI_SECTION_TITLE,
    groups: groups.filter((g) => g.rows.length > 0),
  };
}
