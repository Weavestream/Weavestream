/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  SYNC_SCHEDULE_PRESETS,
  SyncScheduleSelect,
  dailySyncCron,
  describeSyncCron,
  parseDailySyncCron,
  syncCronSortMinutes,
  syncScheduleHelp,
} from './sync-schedule';

describe('sync schedule helpers', () => {
  it('describes every preset cron and rejects unknown expressions', () => {
    for (const preset of SYNC_SCHEDULE_PRESETS) {
      expect(describeSyncCron(preset.cron)).toBe(preset.label);
    }
    expect(describeSyncCron('  */15 * * * *  ')).toBe('Every 15 minutes');
    expect(describeSyncCron('7 3 * * 2')).toBeNull();
    expect(describeSyncCron(null)).toBeNull();
    expect(describeSyncCron(undefined)).toBeNull();
  });

  it('sorts presets by interval with custom crons last and missing schedules as null', () => {
    const five = syncCronSortMinutes('*/5 * * * *');
    const daily = syncCronSortMinutes('0 0 * * *');
    const custom = syncCronSortMinutes('7 3 * * 2');
    expect(five).toBe(5);
    expect(daily).toBe(1440);
    expect(custom).toBeGreaterThan(daily as number);
    expect(syncCronSortMinutes(null)).toBeNull();
  });

  it('keeps preset intervals strictly ascending so the picker reads top-down', () => {
    const minutes = SYNC_SCHEDULE_PRESETS.map((p) => p.minutes);
    expect([...minutes].sort((a, b) => a - b)).toEqual(minutes);
    expect(new Set(SYNC_SCHEDULE_PRESETS.map((p) => p.cron)).size).toBe(
      SYNC_SCHEDULE_PRESETS.length,
    );
  });

  it('explains inheritance when empty and shows the exact cron once chosen', () => {
    expect(syncScheduleHelp('pull', '')).toMatch(/inherits the global default/i);
    expect(syncScheduleHelp('pull', '')).toMatch(/'off'/);
    expect(syncScheduleHelp('pull', '0 */6 * * *')).toContain('0 */6 * * *');
    expect(syncScheduleHelp('security', '')).toMatch(/drift/i);
  });
});

describe('SyncScheduleSelect', () => {
  it('offers inherit + every preset and reports the picked cron', () => {
    const onChange = jest.fn();
    render(<SyncScheduleSelect id="s" value="" onChange={onChange} />);
    const select = screen.getByRole('combobox');
    expect(select).toHaveValue('');
    expect(screen.getByRole('option', { name: 'Inherit global default' })).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(SYNC_SCHEDULE_PRESETS.length + 2);
    expect(screen.queryByLabelText('Daily sync time (UTC)')).not.toBeInTheDocument();

    fireEvent.change(select, { target: { value: '*/15 * * * *' } });
    expect(onChange).toHaveBeenCalledWith('*/15 * * * *');
  });

  it('preserves a non-preset cron as an explicit Custom option', () => {
    render(<SyncScheduleSelect id="s" value="7 3 * * 2" onChange={jest.fn()} />);
    expect(screen.getByRole('combobox')).toHaveValue('7 3 * * 2');
    expect(
      screen.getByRole('option', { name: 'Custom — 7 3 * * 2 (UTC cron)' }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(SYNC_SCHEDULE_PRESETS.length + 3);
  });

  it('shows a stored daily cron as the daily mode with its time', () => {
    const onChange = jest.fn();
    render(<SyncScheduleSelect id="s" value="5 0 * * *" onChange={onChange} />);
    expect(screen.getByRole('combobox')).toHaveValue('__daily__');
    const time = screen.getByLabelText('Daily sync time (UTC)');
    expect(time).toHaveValue('00:05');
    expect(screen.queryByRole('option', { name: /^Custom/ })).not.toBeInTheDocument();

    fireEvent.change(time, { target: { value: '00:35' } });
    expect(onChange).toHaveBeenLastCalledWith('35 0 * * *');
  });

  it('starts the daily mode at 00:00 and keeps it when 00:00 matches the 24-hour preset', () => {
    const onChange = jest.fn();
    const { rerender } = render(<SyncScheduleSelect id="s" value="" onChange={onChange} />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '__daily__' } });
    expect(onChange).toHaveBeenLastCalledWith('0 0 * * *');

    rerender(<SyncScheduleSelect id="s" value="0 0 * * *" onChange={onChange} />);
    expect(screen.getByRole('combobox')).toHaveValue('__daily__');
    expect(screen.getByLabelText('Daily sync time (UTC)')).toHaveValue('00:00');
  });

  it('opens a saved daily cron with extra spaces in daily mode, not as Custom', () => {
    render(<SyncScheduleSelect id="s" value="5   3 * * *" onChange={jest.fn()} />);
    expect(screen.getByRole('combobox')).toHaveValue('__daily__');
    expect(screen.getByLabelText('Daily sync time (UTC)')).toHaveValue('03:05');
  });

  it('ignores an incomplete time and leaves the daily mode on a preset pick', () => {
    const onChange = jest.fn();
    const { rerender } = render(<SyncScheduleSelect id="s" value="10 1 * * *" onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Daily sync time (UTC)'), { target: { value: '' } });
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole('combobox'), { target: { value: '0 0 * * *' } });
    expect(onChange).toHaveBeenLastCalledWith('0 0 * * *');
    rerender(<SyncScheduleSelect id="s" value="0 0 * * *" onChange={onChange} />);
    expect(screen.getByRole('combobox')).toHaveValue('0 0 * * *');
    expect(screen.queryByLabelText('Daily sync time (UTC)')).not.toBeInTheDocument();
  });
});

describe('daily sync time helpers', () => {
  it('parses only a valid once-a-day cron', () => {
    expect(parseDailySyncCron('5 0 * * *')).toEqual({ hour: 0, minute: 5 });
    expect(parseDailySyncCron(' 59 23 * * * ')).toEqual({ hour: 23, minute: 59 });
    expect(parseDailySyncCron('5   3 * * *')).toEqual({ hour: 3, minute: 5 });
    expect(parseDailySyncCron('60 0 * * *')).toBeNull();
    expect(parseDailySyncCron('0 24 * * *')).toBeNull();
    expect(parseDailySyncCron('0 */6 * * *')).toBeNull();
    expect(parseDailySyncCron('7 3 * * 2')).toBeNull();
    expect(parseDailySyncCron(null)).toBeNull();
  });

  it('builds the cron from an HH:MM time', () => {
    expect(dailySyncCron('00:05')).toBe('5 0 * * *');
    expect(dailySyncCron('23:59')).toBe('59 23 * * *');
    expect(dailySyncCron('')).toBeNull();
    expect(dailySyncCron('24:00')).toBeNull();
  });

  it('labels, sorts, and explains a daily time', () => {
    expect(describeSyncCron('5 0 * * *')).toBe('Daily at 00:05 UTC');
    expect(describeSyncCron('0 0 * * *')).toBe('Every 24 hours (00:00 UTC)');
    expect(syncCronSortMinutes('5 0 * * *')).toBe(1440);
    expect(syncScheduleHelp('pull', '5 0 * * *')).toMatch(/once a day at 00:05 UTC/);
    expect(syncScheduleHelp('pull', '0 */6 * * *')).toMatch(/00:00 UTC/);
    expect(syncScheduleHelp('pull', '*/15 * * * *')).not.toMatch(/00:00/);
    expect(syncScheduleHelp('pull', '7 3 * * 2')).not.toMatch(/00:00/);
  });
});
