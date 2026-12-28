import { createDeviceDb } from '../testing/expoSqliteHarness';
import {
  addDays,
  countAttendance,
  daysBetween,
  isoWeek,
  mondayOf,
  normalizeDate,
  projectChange,
} from '../domains/academic/logic';
import { overall } from '../domains/academic/derive';

const mockDevice: { db?: any; expoDb?: any } = {};
jest.mock('../core/db/client', () => ({
  get db() { return mockDevice.db; },
  get expoDb() { return mockDevice.expoDb; },
}));

const { CalendarService } = require('../domains/calendar/service');
const { AttendanceRepository } = require('../domains/attendance/repository');
const { setOccurrenceStatus } = require('../domains/academic/actions');

describe('date and DST boundary handling', () => {
  describe('normalizeDate', () => {
    it('accepts valid leap-year dates and rejects non-leap or impossible calendar dates', () => {
      expect(normalizeDate('2024-02-29')).toBe('2024-02-29');
      expect(normalizeDate('2000-02-29')).toBe('2000-02-29');
      expect(normalizeDate('2026-02-29')).toBeNull();
      expect(normalizeDate('1900-02-29')).toBeNull();
      expect(normalizeDate('2026-02-30')).toBeNull();
      expect(normalizeDate('2026-04-31')).toBeNull();
      expect(normalizeDate('2026-13-01')).toBeNull();
      expect(normalizeDate('2026-00-10')).toBeNull();
    });

    it('normalizes single-digit ISO dates, Indian DD/MM/YYYY formats, UTC timestamps, and epoch seconds/ms', () => {
      expect(normalizeDate('2026-1-5')).toBe('2026-01-05');
      expect(normalizeDate('05/10/2026')).toBe('2026-10-05');
      expect(normalizeDate('5-10-2026')).toBe('2026-10-05');
      expect(normalizeDate('05.10.2026')).toBe('2026-10-05');
      // 20:00Z on Oct 1 is 01:30 on Oct 2 in Asia/Kolkata (UTC+5:30)
      expect(normalizeDate('2026-10-01T20:00:00Z')).toBe('2026-10-02');
      // Naive wall time without zone keeps calendar date
      expect(normalizeDate('2026-10-01 23:45:00')).toBe('2026-10-01');
      // 10-digit seconds & 13-digit milliseconds for 2026-10-01T12:00:00Z (17:30 IST)
      const ms = Date.UTC(2026, 9, 1, 12, 0, 0);
      expect(normalizeDate(String(Math.floor(ms / 1000)))).toBe('2026-10-01');
      expect(normalizeDate(String(ms))).toBe('2026-10-01');
    });

    it('returns null for empty, whitespace, null, undefined, and garbage strings', () => {
      expect(normalizeDate(null)).toBeNull();
      expect(normalizeDate(undefined)).toBeNull();
      expect(normalizeDate('')).toBeNull();
      expect(normalizeDate('   ')).toBeNull();
      expect(normalizeDate('not-a-date')).toBeNull();
    });
  });

  describe('calendar arithmetic across month, leap-year, year, and DST transitions', () => {
    it('steps accurately across leap and non-leap February and year boundaries', () => {
      expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
      expect(addDays('2024-02-29', 1)).toBe('2024-03-01');
      expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
      expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
      expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
    });

    it('computes exact integer daysBetween and week boundaries across DST transition dates', () => {
      // US spring-forward (2026-03-08) and fall-back (2026-11-01)
      expect(daysBetween('2026-03-07', '2026-03-09')).toBe(2);
      expect(daysBetween('2026-10-31', '2026-11-02')).toBe(2);
      expect(addDays('2026-03-07', 2)).toBe('2026-03-09');
      expect(addDays('2026-10-31', 2)).toBe('2026-11-02');
      // Sunday maps back to Monday of the same ISO week
      expect(mondayOf('2026-03-08')).toBe('2026-03-02');
      expect(mondayOf('2026-11-01')).toBe('2026-10-26');
      expect(isoWeek('2026-12-31')).toBe(53);
      expect(isoWeek('2027-01-01')).toBe(53);
    });
  });

  it('CalendarService.getEffectiveSchedule respects month/year boundaries and effectiveStartDate/effectiveEndDate', async () => {
    const h = createDeviceDb();
    mockDevice.db = h.db;
    mockDevice.expoDb = h.expoDb;

    h.sqlite.exec(`
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-12-01', 1);
      INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#000', 75);
      INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 1, 'theory', 60);
      -- Thursday (day_of_week = 4): 2026-12-24, 2026-12-31, 2027-01-07, 2027-01-14
      INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time, effective_start_date, effective_end_date)
        VALUES (1, 1, 4, '09:00', '10:00', '2026-12-31', '2027-01-07');
    `);

    const occs = await CalendarService.getEffectiveSchedule('2026-12-24', '2027-01-14');
    expect(occs.map((o: any) => o.date)).toEqual(['2026-12-31', '2027-01-07']);
    expect(occs.map((o: any) => o.id)).toEqual(['rec_1_2026-12-31', 'rec_1_2027-01-07']);

    h.sqlite.close();
  });
});

describe('empty and zero-class course attendance edge cases', () => {
  it('returns null percentages and zero totals for empty, off-only, or unknown-status records', () => {
    expect(countAttendance([])).toEqual({
      attended: 0,
      absent: 0,
      leave: 0,
      off: 0,
      total: 0,
      pct: null,
      pctWithLeave: null,
    });

    expect(countAttendance([{ status: 'cancelled' }, { status: 'holiday' }])).toEqual({
      attended: 0,
      absent: 0,
      leave: 0,
      off: 2,
      total: 0,
      pct: null,
      pctWithLeave: null,
    });

    expect(countAttendance([{ status: 'unexpected_status' }, { status: '' }])).toEqual({
      attended: 0,
      absent: 0,
      leave: 0,
      off: 0,
      total: 0,
      pct: null,
      pctWithLeave: null,
    });
  });

  it('computes overall attendance safely when there are no courses or only zero-class courses', () => {
    expect(overall([])).toEqual({
      attended: 0,
      absent: 0,
      leave: 0,
      off: 0,
      total: 0,
      pct: null,
      target: 75,
    });

    expect(
      overall([
        { att: { attended: 0, absent: 0, leave: 0, off: 2, total: 0, pct: null, pctWithLeave: null }, target: 80 } as any,
      ]),
    ).toEqual({
      attended: 0,
      absent: 0,
      leave: 0,
      off: 2,
      total: 0,
      pct: null,
      target: 80,
    });
  });

  it('projectChange handles zero-class transitions without NaN', () => {
    expect(projectChange({ attended: 0, total: 0 }, null, 'cancelled')).toBeNull();
    expect(projectChange({ attended: 0, total: 0 }, 'cancelled', null)).toBeNull();
    expect(projectChange({ attended: 0, total: 0 }, null, 'present')).toBe(100);
    expect(projectChange({ attended: 0, total: 0 }, null, 'absent')).toBe(0);
  });
});

describe('duplicate marks and invalid inputs in attendance writes', () => {
  const THU = '2026-10-29';

  function seedSingleCourse() {
    const h = createDeviceDb();
    mockDevice.db = h.db;
    mockDevice.expoDb = h.expoDb;
    h.sqlite.exec(`
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-07-01', 1);
      INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#000', 75), (2, 1, 'CN', '#000', 75);
      INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 1, 'theory', 60), (2, 2, 'theory', 60);
      INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES (1, 1, 4, '09:00', '10:00');
    `);
    return h;
  }

  it('upserts duplicate marks on the same occurrence without creating duplicate rows', async () => {
    const h = seedSingleCourse();
    const occId = `rec_1_${THU}`;

    await AttendanceRepository.markAttendance(1, THU, 'present', occId, 1, 'first note');
    await AttendanceRepository.markAttendance(1, THU, 'absent', occId, 1, 'updated note');
    await AttendanceRepository.markAttendance(1, THU, 'exempt', occId, 1);

    const rows = h.sqlite.prepare('SELECT occurrence_id, status, notes FROM attendance').all();
    expect(rows).toEqual([{ occurrence_id: occId, status: 'exempt', notes: null }]);
    h.sqlite.close();
  });

  it('rejects forged occurrence IDs, mismatched componentId, and wrong dates with SECURITY_VIOLATION', async () => {
    const h = seedSingleCourse();

    // Non-existent occurrence ID
    await expect(
      AttendanceRepository.markAttendance(1, THU, 'present', `rec_999_${THU}`, 1),
    ).rejects.toThrow(/SECURITY_VIOLATION/);

    // Valid occurrence ID, but wrong componentId (component 2 instead of 1)
    await expect(
      AttendanceRepository.markAttendance(2, THU, 'present', `rec_1_${THU}`, 2),
    ).rejects.toThrow(/SECURITY_VIOLATION/);

    // Valid slot 1 is on Thursday (2026-10-29), not Friday (2026-10-30)
    await expect(
      AttendanceRepository.markAttendance(1, '2026-10-30', 'present', 'rec_1_2026-10-30', 1),
    ).rejects.toThrow(/SECURITY_VIOLATION/);

    expect((h.sqlite.prepare('SELECT COUNT(*) AS n FROM attendance').get() as { n: number }).n).toBe(0);
    h.sqlite.close();
  });

  it('setOccurrenceStatus handles missing componentId, invalid slot errors, and idempotent clear', async () => {
    const h = seedSingleCourse();

    // Missing componentId on a new mark
    await expect(
      setOccurrenceStatus({ id: `rec_1_${THU}`, workspaceId: 1, date: THU, componentId: null }, 'present'),
    ).rejects.toThrow(/no course component to mark/);

    // Unscheduled occurrence surfaces user-friendly message instead of raw SECURITY_VIOLATION
    await expect(
      setOccurrenceStatus({ id: `rec_999_${THU}`, workspaceId: 1, date: THU, componentId: 1 }, 'present'),
    ).rejects.toThrow(/isn't on your timetable for that day anymore/);

    // Clearing a non-existent mark is a safe no-op
    await expect(
      setOccurrenceStatus({ id: `rec_1_${THU}`, workspaceId: 1, date: THU, componentId: 1 }, null),
    ).resolves.toBeUndefined();

    // Mark, update, then clear
    await setOccurrenceStatus({ id: `rec_1_${THU}`, workspaceId: 1, date: THU, componentId: 1 }, 'present');
    expect((h.sqlite.prepare('SELECT status FROM attendance WHERE occurrence_id = ?').get(`rec_1_${THU}`) as any).status).toBe('present');

    await setOccurrenceStatus({ id: `rec_1_${THU}`, workspaceId: 1, date: THU, componentId: 1 }, null);
    expect((h.sqlite.prepare('SELECT COUNT(*) AS n FROM attendance').get() as { n: number }).n).toBe(0);
    h.sqlite.close();
  });

  it('updateExistingStatus returns false when no mark exists and true even after schedule slot is deleted', async () => {
    const h = seedSingleCourse();
    const occId = `rec_1_${THU}`;

    expect(await AttendanceRepository.updateExistingStatus(occId, 'absent')).toBe(false);

    await AttendanceRepository.markAttendance(1, THU, 'present', occId, 1);
    // Delete the recurring schedule slot; existing mark must still remain editable
    h.sqlite.exec('DELETE FROM recurring_schedules WHERE id = 1');

    expect(await AttendanceRepository.updateExistingStatus(occId, 'absent', 'edited later')).toBe(true);
    expect(h.sqlite.prepare('SELECT status, notes FROM attendance WHERE occurrence_id = ?').get(occId)).toEqual({
      status: 'absent',
      notes: 'edited later',
    });
    h.sqlite.close();
  });
});
