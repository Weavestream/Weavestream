import { integrationSectionSchema, type IntegrationSection } from '@weavestream/shared';
import type { Lookup } from '../section-rows.js';
import {
  UNIFI_DETAIL_FAILED_NOTE,
  UNIFI_NOT_LOADED_NOTE,
  buildUniFiSection,
  formatUptime,
  portLine,
  radioLines,
  type UniFiDetailsState,
} from './unifi.sections.js';

type Obj = Record<string, unknown>;

const ok = (value: Obj): Lookup<Obj> => ({ ok: true, value });
const failed = (reason: string): Lookup<Obj> => ({ ok: false, reason });

/** A console (Site Manager) device, as the record fields carry it. */
function consoleFields(overrides: Obj = {}): Obj {
  return {
    id: 'dev-1',
    name: 'Core switch',
    model: 'USW-24-POE',
    shortname: 'USW',
    status: 'online',
    version: '7.1.68',
    firmwareStatus: 'upToDate',
    updateAvailable: 'false',
    isManaged: true,
    startupTime: '2026-12-01T10:00:00Z',
    adoptionTime: '2025-03-04T09:30:00Z',
    note: 'Rack B',
    ip: '10.0.0.2',
    mac: 'aa:bb:cc:dd:ee:ff',
    hostId: 'host-1',
    hostName: 'Main console',
    deviceKind: 'switch',
    ...overrides,
  };
}

/** A Network site device, as the record fields carry it after renaming. */
function siteFields(overrides: Obj = {}): Obj {
  return {
    id: 'dev-2',
    name: 'Lobby AP',
    model: 'U6-Pro',
    status: 'ONLINE',
    version: '6.6.55',
    updateAvailable: true,
    mac: '11:22:33:44:55:66',
    ip: '10.0.1.20',
    siteName: 'Head office',
    deviceKind: 'accessPoint',
    ...overrides,
  };
}

const detailPorts = [
  { idx: 1, state: 'UP', connector: 'RJ45', maxSpeedMbps: 1000, speedMbps: 1000, poe: { standard: '802.3at', type: 1, enabled: true, state: 'UP' } },
  { idx: 2, state: 'DOWN', connector: 'SFP+', maxSpeedMbps: 10000 },
];

const detail = (overrides: Obj = {}): Obj => ({
  id: 'dev-1',
  macAddress: 'aa:bb:cc:dd:ee:ff',
  ipAddress: '10.0.0.2',
  name: 'Core switch',
  model: 'USW-24-POE',
  state: 'ONLINE',
  firmwareVersion: '7.1.68',
  firmwareUpdatable: false,
  adoptedAt: '2025-03-04T09:30:00Z',
  features: { switching: {} },
  interfaces: { ports: detailPorts },
  ...overrides,
});

const statistics = (overrides: Obj = {}): Obj => ({
  uptimeSec: 93_784,
  lastHeartbeatAt: '2026-12-20T10:00:00Z',
  nextHeartbeatAt: '2026-12-20T10:00:30Z',
  loadAverage1Min: 0.52,
  loadAverage5Min: 0.4,
  loadAverage15Min: 0.33,
  cpuUtilizationPct: 12.345,
  memoryUtilizationPct: 48.06,
  uplink: { txRateBps: 12_300_000, rxRateBps: 4_500_000 },
  interfaces: { radios: [] },
  ...overrides,
});

const loaded = (d: Obj = detail(), s: Obj = statistics()): UniFiDetailsState => ({
  state: 'loaded',
  detail: ok(d),
  statistics: ok(s),
});

function groupsOf(section: IntegrationSection): Record<string, IntegrationSection['groups'][number]> {
  return Object.fromEntries(section.groups.map((g) => [g.key, g]));
}

function rowOf(section: IntegrationSection, groupKey: string, label: string): Obj | undefined {
  return groupsOf(section)[groupKey]?.rows.find((row) => row.label === label) as Obj | undefined;
}

function validates(section: IntegrationSection): boolean {
  return integrationSectionSchema.safeParse(section).success;
}

describe('buildUniFiSection: the section as a whole', () => {
  it('is titled UniFi, names no icon (the driver logo shows), and validates', () => {
    const section = buildUniFiSection({ fields: consoleFields(), details: { state: 'none' } });
    expect(section.title).toBe('UniFi');
    expect(section.icon).toBeUndefined();
    expect(validates(section)).toBe(true);
  });

  it('a console device has Device and Site groups only: no Health, Ports or Radios', () => {
    const section = buildUniFiSection({ fields: consoleFields(), details: { state: 'none' } });
    expect(section.groups.map((g) => g.key)).toEqual(['device', 'site']);
  });

  it('drops an empty group, but a bare record still has a Device group', () => {
    const section = buildUniFiSection({ fields: { deviceKind: 'other' }, details: { state: 'none' } });
    expect(section.groups.map((g) => g.key)).toEqual(['device']);
    expect(rowOf(section, 'device', 'Device kind')).toMatchObject({ kind: 'text', value: 'Other' });
    expect(validates(section)).toBe(true);
  });

  it('never throws on an empty record', () => {
    expect(() => buildUniFiSection({ fields: {}, details: { state: 'none' } })).not.toThrow();
    expect(validates(buildUniFiSection({ fields: {}, details: { state: 'none' } }))).toBe(true);
  });
});

describe('buildUniFiSection: Device group', () => {
  it('shows model, kind, firmware, MAC, IP, adopted date, last restart, managed and note', () => {
    const section = buildUniFiSection({ fields: consoleFields(), details: { state: 'none' } });
    expect(rowOf(section, 'device', 'Model')).toMatchObject({ kind: 'text', value: 'USW-24-POE' });
    expect(rowOf(section, 'device', 'Device kind')).toMatchObject({ kind: 'text', value: 'Switch' });
    expect(rowOf(section, 'device', 'Firmware version')).toMatchObject({ kind: 'text', value: '7.1.68' });
    expect(rowOf(section, 'device', 'MAC address')).toMatchObject({ kind: 'text', value: 'aa:bb:cc:dd:ee:ff' });
    expect(rowOf(section, 'device', 'IP address')).toMatchObject({ kind: 'text', value: '10.0.0.2' });
    expect(rowOf(section, 'device', 'Adopted')).toMatchObject({ kind: 'datetime', value: '2025-03-04T09:30:00.000Z' });
    expect(rowOf(section, 'device', 'Last restart')).toMatchObject({ kind: 'datetime', value: '2026-12-01T10:00:00.000Z' });
    expect(rowOf(section, 'device', 'Managed')).toMatchObject({ kind: 'boolean', value: true });
    expect(rowOf(section, 'device', 'Note')).toMatchObject({ kind: 'text', value: 'Rack B' });
  });

  it('takes the adopted date from the detail when the record has none (Network path)', () => {
    const section = buildUniFiSection({ fields: siteFields(), details: loaded() });
    expect(rowOf(section, 'device', 'Adopted')).toMatchObject({ kind: 'datetime', value: '2025-03-04T09:30:00.000Z' });
  });

  it('gives an Update available boolean from the Network path and a badge for a version string', () => {
    const network = buildUniFiSection({ fields: siteFields({ updateAvailable: true }), details: { state: 'none' } });
    expect(rowOf(network, 'device', 'Update available')).toMatchObject({ kind: 'boolean', value: true });

    const console = buildUniFiSection({
      fields: consoleFields({ updateAvailable: '7.2.1' }),
      details: { state: 'none' },
    });
    expect(rowOf(console, 'device', 'Update available')).toMatchObject({
      kind: 'badge',
      value: '7.2.1',
      tone: 'warning',
    });

    const none = buildUniFiSection({ fields: consoleFields({ updateAvailable: 'false' }), details: { state: 'none' } });
    expect(rowOf(none, 'device', 'Update available')).toMatchObject({ kind: 'boolean', value: false });
  });

  it.each([
    ['ONLINE', 'success'],
    ['online', 'success'],
    ['OFFLINE', 'danger'],
    ['UPDATING', 'warning'],
    ['ADOPTING', 'warning'],
    ['GETTING_READY', 'warning'],
    ['PENDING_ADOPTION', 'warning'],
    ['DELETING', 'neutral'],
    ['CONNECTION_INTERRUPTED', 'neutral'],
    ['ISOLATED', 'neutral'],
    ['U5G_INCORRECT_TOPOLOGY', 'neutral'],
  ])('state %s gets a %s badge', (state, tone) => {
    const section = buildUniFiSection({ fields: consoleFields({ status: state }), details: { state: 'none' } });
    expect(rowOf(section, 'device', 'State')).toMatchObject({ kind: 'badge', tone });
  });

  it('shows the state as a word, and an unknown state as its raw text with a neutral tone', () => {
    const known = buildUniFiSection({ fields: consoleFields({ status: 'GETTING_READY' }), details: { state: 'none' } });
    expect(rowOf(known, 'device', 'State')).toMatchObject({ value: 'Getting ready' });

    const unknown = buildUniFiSection({
      fields: consoleFields({ status: 'SOME_NEW_STATE' }),
      details: { state: 'none' },
    });
    expect(rowOf(unknown, 'device', 'State')).toMatchObject({
      kind: 'badge',
      value: 'SOME_NEW_STATE',
      tone: 'neutral',
    });
    expect(validates(unknown)).toBe(true);
  });

  it('skips missing fields rather than inventing them', () => {
    const section = buildUniFiSection({ fields: { deviceKind: 'gateway', name: 'UDM' }, details: { state: 'none' } });
    expect(rowOf(section, 'device', 'MAC address')).toBeUndefined();
    expect(rowOf(section, 'device', 'Managed')).toBeUndefined();
    expect(rowOf(section, 'device', 'State')).toBeUndefined();
  });
});

describe('buildUniFiSection: Site group', () => {
  it('shows the site and the console name, with no link row', () => {
    const section = buildUniFiSection({
      fields: { ...consoleFields(), siteName: 'Head office' },
      details: { state: 'none' },
    });
    expect(groupsOf(section).site!.rows).toEqual([
      { kind: 'text', label: 'Site', value: 'Head office' },
      { kind: 'text', label: 'Console', value: 'Main console' },
    ]);
    expect(section.groups.flatMap((g) => g.rows).some((r) => r.kind === 'link')).toBe(false);
  });
});

describe('buildUniFiSection: Health group (Network path)', () => {
  it('shows uptime, last heartbeat, CPU and memory to one decimal, load averages and uplink Mbps', () => {
    const section = buildUniFiSection({ fields: siteFields(), details: loaded() });
    const rows = groupsOf(section).health!.rows;
    expect(rows).toContainEqual({ kind: 'text', label: 'Uptime', value: '1 day, 2 hours' });
    expect(rows).toContainEqual({ kind: 'datetime', label: 'Last heartbeat', value: '2026-12-20T10:00:00.000Z' });
    expect(rows).toContainEqual({ kind: 'number', label: 'CPU utilization (%)', value: 12.3 });
    expect(rows).toContainEqual({ kind: 'number', label: 'Memory utilization (%)', value: 48.1 });
    expect(rows).toContainEqual({ kind: 'text', label: 'Load average (1, 5, 15 min)', value: '0.52, 0.40, 0.33' });
    expect(rows).toContainEqual({ kind: 'text', label: 'Uplink throughput', value: 'TX 12.3 Mbps, RX 4.5 Mbps' });
  });

  it('has no Health group when the statistics carry none of the fields (an offline device)', () => {
    const section = buildUniFiSection({
      fields: siteFields(),
      details: loaded(detail({ state: 'OFFLINE' }), {}),
    });
    expect(groupsOf(section).health).toBeUndefined();
  });

  it('shows a fixed Unavailable badge when the statistics lookup failed', () => {
    const section = buildUniFiSection({
      fields: siteFields(),
      details: { state: 'loaded', detail: ok(detail()), statistics: failed(UNIFI_DETAIL_FAILED_NOTE) },
    });
    expect(groupsOf(section).health!.rows).toEqual([
      { kind: 'badge', label: 'Health', value: 'Unavailable', tone: 'neutral' },
    ]);
    expect(rowOf(section, 'device', 'Details')).toEqual({ kind: 'text', label: 'Details', value: UNIFI_DETAIL_FAILED_NOTE });
    expect(validates(section)).toBe(true);
  });

  it('ignores malformed statistics values without throwing', () => {
    const section = buildUniFiSection({
      fields: siteFields(),
      details: loaded(detail(), statistics({ uptimeSec: 'soon', cpuUtilizationPct: NaN, uplink: 'none' })),
    });
    const rows = groupsOf(section).health!.rows;
    expect(rows.map((r) => r.label)).toEqual([
      'Last heartbeat',
      'Memory utilization (%)',
      'Load average (1, 5, 15 min)',
    ]);
  });
});

describe('formatUptime', () => {
  it.each([
    [0, '0 minutes'],
    [59, '0 minutes'],
    [60, '1 minute'],
    [3_600, '1 hour, 0 minutes'],
    [7_500, '2 hours, 5 minutes'],
    [86_400, '1 day, 0 hours'],
    [93_784, '1 day, 2 hours'],
    [864_000, '10 days, 0 hours'],
  ])('%i seconds reads as %s', (seconds, text) => {
    expect(formatUptime(seconds)).toBe(text);
  });

  it('returns nothing for a missing or negative value', () => {
    expect(formatUptime(undefined)).toBeUndefined();
    expect(formatUptime(-5)).toBeUndefined();
  });
});

describe('portLine', () => {
  it('reads as the port, its state, speed, connector and PoE', () => {
    expect(
      portLine({
        idx: 5,
        state: 'UP',
        connector: 'RJ45',
        maxSpeedMbps: 10000,
        speedMbps: 1000,
        poe: { standard: '802.3af', enabled: true, state: 'UP' },
      }),
    ).toBe('Port 5: UP, 1000 of 10000 Mbps, RJ45, PoE af up');
  });

  it('shows the maximum alone when no current speed is reported', () => {
    expect(portLine({ idx: 2, state: 'DOWN', connector: 'SFP+', maxSpeedMbps: 10000 })).toBe(
      'Port 2: DOWN, 10000 Mbps max, SFP+',
    );
  });

  it('keeps an unknown PoE standard and state as raw text, and an unknown port state too', () => {
    expect(
      portLine({ idx: 3, state: 'FLAPPING', maxSpeedMbps: 1000, poe: { standard: '802.3zz', state: 'LIMITED' } }),
    ).toBe('Port 3: FLAPPING, 1000 Mbps max, PoE 802.3zz limited');
  });

  it('says PoE is disabled when the port has it switched off', () => {
    expect(portLine({ idx: 4, state: 'UP', maxSpeedMbps: 1000, poe: { standard: '802.3at', enabled: false } })).toBe(
      'Port 4: UP, 1000 Mbps max, PoE disabled',
    );
  });

  it('returns nothing for a port without a numeric index', () => {
    expect(portLine({ state: 'UP' })).toBeUndefined();
  });
});

describe('buildUniFiSection: Ports group', () => {
  it('shows totals, ports up, PoE in use and one line per port', () => {
    const section = buildUniFiSection({ fields: consoleFields(), details: loaded() });
    const rows = groupsOf(section).ports!.rows;
    expect(rows).toContainEqual({ kind: 'number', label: 'Total ports', value: 2 });
    expect(rows).toContainEqual({ kind: 'number', label: 'Ports up', value: 1 });
    expect(rows).toContainEqual({ kind: 'number', label: 'PoE in use', value: 1 });
    expect(rows).toContainEqual({
      kind: 'list',
      label: 'Port status',
      value: ['Port 1: UP, 1000 of 1000 Mbps, RJ45, PoE at up', 'Port 2: DOWN, 10000 Mbps max, SFP+'],
    });
  });

  it('caps the port list at 50 lines', () => {
    const ports = Array.from({ length: 60 }, (_, i) => ({ idx: i + 1, state: 'UP', maxSpeedMbps: 1000 }));
    const section = buildUniFiSection({
      fields: consoleFields(),
      details: loaded(detail({ interfaces: { ports } })),
    });
    const list = groupsOf(section).ports!.rows.find((r) => r.label === 'Port status') as { value: string[] };
    expect(list.value).toHaveLength(50);
    expect(list.value[0]).toBe('Port 1: UP, 1000 Mbps max');
  });

  it('skips ports that are not objects, and omits the group when there are none', () => {
    const section = buildUniFiSection({
      fields: consoleFields(),
      details: loaded(detail({ interfaces: { ports: ['junk', null, 42] } })),
    });
    expect(groupsOf(section).ports).toBeUndefined();
  });

  it('shows a fixed Unavailable badge on a non-AP device when the detail lookup failed', () => {
    const section = buildUniFiSection({
      fields: consoleFields(),
      details: { state: 'loaded', detail: failed(UNIFI_DETAIL_FAILED_NOTE), statistics: failed(UNIFI_DETAIL_FAILED_NOTE) },
    });
    expect(groupsOf(section).ports!.rows).toEqual([
      { kind: 'badge', label: 'Ports', value: 'Unavailable', tone: 'neutral' },
    ]);
    expect(validates(section)).toBe(true);
  });
});

describe('radioLines and the Radios group', () => {
  it('joins each detail radio to its statistics by frequency', () => {
    const lines = radioLines(
      [
        { frequencyGHz: 5, wlanStandard: '802.11ax', channelWidthMHz: 80, channel: 36 },
        { frequencyGHz: 2.4, wlanStandard: '802.11ax', channelWidthMHz: 20, channel: 6 },
      ],
      [{ frequencyGHz: 5, txRetriesPct: 3.2 }],
    );
    expect(lines).toEqual([
      '5 GHz: ch 36, 80 MHz, 802.11ax, retries 3.2%',
      '2.4 GHz: ch 6, 20 MHz, 802.11ax',
    ]);
  });

  it('shows a radio without a channel or statistics with what is reported', () => {
    expect(radioLines([{ frequencyGHz: 6, wlanStandard: '802.11be', channelWidthMHz: 160 }], [])).toEqual([
      '6 GHz: 160 MHz, 802.11be',
    ]);
  });

  it('is an AP group only: a radio list builds the Radios group, and a failed detail shows Unavailable on an AP', () => {
    const ap = buildUniFiSection({
      fields: siteFields(),
      details: loaded(detail({ interfaces: { radios: [{ frequencyGHz: 5, wlanStandard: '802.11ax', channelWidthMHz: 80, channel: 36 }] } }), statistics({ interfaces: { radios: [{ frequencyGHz: 5, txRetriesPct: 3.2 }] } })),
    });
    expect(groupsOf(ap).radios!.rows).toEqual([
      { kind: 'list', label: 'Radios', value: ['5 GHz: ch 36, 80 MHz, 802.11ax, retries 3.2%'] },
    ]);

    const failedAp = buildUniFiSection({
      fields: siteFields(),
      details: { state: 'loaded', detail: failed(UNIFI_DETAIL_FAILED_NOTE), statistics: ok(statistics()) },
    });
    expect(groupsOf(failedAp).radios!.rows).toEqual([
      { kind: 'badge', label: 'Radios', value: 'Unavailable', tone: 'neutral' },
    ]);
    expect(groupsOf(failedAp).ports).toBeUndefined();
  });
});

describe('buildUniFiSection: the not-loaded and none states', () => {
  it('not loaded (cap or rate limit): Device and Site stay, with the visible not-loaded row and nothing else', () => {
    const section = buildUniFiSection({ fields: siteFields(), details: { state: 'notLoaded' } });
    expect(section.groups.map((g) => g.key)).toEqual(['device', 'site']);
    expect(rowOf(section, 'device', 'Details')).toEqual({
      kind: 'text',
      label: 'Details',
      value: UNIFI_NOT_LOADED_NOTE,
    });
    expect(UNIFI_NOT_LOADED_NOTE).toBe('Details not loaded this run (rate limit)');
    expect(validates(section)).toBe(true);
  });

  it('none (console device): no note and no extra groups', () => {
    const section = buildUniFiSection({ fields: consoleFields(), details: { state: 'none' } });
    expect(rowOf(section, 'device', 'Details')).toBeUndefined();
  });
});

describe('buildUniFiSection: tolerant reading', () => {
  it('cleans markup and control characters from upstream text rather than failing', () => {
    const section = buildUniFiSection({
      fields: consoleFields({ model: '<b>USW</b>\u0007', note: 'fine <script>x</script>' }),
      details: { state: 'none' },
    });
    expect(validates(section)).toBe(true);
    expect(rowOf(section, 'device', 'Model')).toMatchObject({ value: '< b>USW< /b>' });
  });

  it.each([
    ['unknown state, unknown port states and an unknown kind', loaded(detail({ state: 'NEW_THING', interfaces: { ports: [{ idx: 1, state: 'WEIRD', maxSpeedMbps: 1000 }] } }))],
    ['detail with wrong shapes', loaded(detail({ interfaces: 'none', features: ['switching'] }), statistics({ interfaces: 'x', uplink: { txRateBps: 'fast' } }))],
  ])('a section still validates with %s', (_label, details) => {
    const section = buildUniFiSection({ fields: siteFields({ status: 'NEW_THING' }), details });
    expect(validates(section)).toBe(true);
  });

  it('caps a very long radio list without invalidating the section', () => {
    const radios = Array.from({ length: 60 }, (_, i) => ({ frequencyGHz: 5, wlanStandard: `ax-${i}`, channel: i }));
    const section = buildUniFiSection({
      fields: siteFields(),
      details: loaded(detail({ interfaces: { radios } }), statistics()),
    });
    expect(validates(section)).toBe(true);
  });
});
