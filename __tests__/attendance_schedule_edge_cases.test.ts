import * as fc from 'fast-check';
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
const { ScheduleExceptionRepository } = require('../domains/calendar/exceptions');
const { DayRuleRepository } = require('../domains/calendar/dayRules');
const { reconcileAllMarks } = require('../domains/calendar/marks');

// Concrete week in Oct-Nov 2026:
// MON = 2026-10-26 (day 1), TUE = 2026-10-27 (day 2), WED = 2026-10-28 (day 3),
// THU = 2026-10-29 (day 4), FRI = 2026-10-30 (day 5), SAT = 2026-10-31 (day 6), SUN = 2026-11-01 (day 0)
const MON = '2026-10-26';
const TUE = '2026-10-27';
const THU = '2026-10-29';
const FRI = '2026-10-30';
const SAT = '2026-10-31';

function seedTimetable() {
  const h = createDeviceDb();
  mockDevice.db = h.db;
  mockDevice.expoDb = h.expoDb;
  h.sqlite.exec(`
    INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-07-01', 1);
    INSERT INTO workspaces (id, semester_id, name, color, target_attendance)
      VALUES (1, 1, 'OS', '#1D61E7', 75), (2, 1, 'CN', '#10B981', 75);
    INSERT INTO course_components (id, workspace_id, type, duration_minutes)
      VALUES (1, 1, 'theory', 60), (2, 2, 'theory', 60);
    -- Slot 1: OS on Monday (1) 09:00-10:00
    -- Slot 2: OS on Thursday (4) 09:00-10:00
    -- Slot 3: CN on Friday (5) 11:00-12:00
    INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES
      (1, 1, 1, '09:00', '10:00'),
      (2, 1, 4, '09:00', '10:00'),
      (3, 2, 5, '11:00', '12:00');
  `);
  return h;
}

describe('Branch 1: boundary dates, leap years, month/year rollovers, week start/end, and DST transitions', () => {
  it('normalizeDate handles leap years, non-leap/impossible dates, regional formats, UTC->IST rollover, and garbage', () => {
    expect(normalizeDate('2024-02-29')).toBe('2024-02-29');
    expect(normalizeDate('2000-02-29')).toBe('2000-02-29');
    expect(normalizeDate('2026-02-29')).toBeNull();
    expect(normalizeDate('1900-02-29')).toBeNull();
    expect(normalizeDate('2026-02-30')).toBeNull();
    expect(normalizeDate('2026-04-31')).toBeNull();
    expect(normalizeDate('2026-13-01')).toBeNull();
    expect(normalizeDate('2026-00-10')).toBeNull();

    expect(normalizeDate('2026-1-5')).toBe('2026-01-05');
    expect(normalizeDate('05/10/2026')).toBe('2026-10-05');
    expect(normalizeDate('5-10-2026')).toBe('2026-10-05');
    expect(normalizeDate('05.10.2026')).toBe('2026-10-05');
    // 20:00Z on Oct 1 is 01:30 on Oct 2 in Asia/Kolkata (UTC+5:30)
    expect(normalizeDate('2026-10-01T20:00:00Z')).toBe('2026-10-02');
    expect(normalizeDate('2026-10-01 23:45:00')).toBe('2026-10-01');

    const ms = Date.UTC(2026, 9, 1, 12, 0, 0);
    expect(normalizeDate(String(Math.floor(ms / 1000)))).toBe('2026-10-01');
    expect(normalizeDate(String(ms))).toBe('2026-10-01');

    for (const bad of [null, undefined, '', '   ', 'not-a-date']) {
      expect(normalizeDate(bad as any)).toBeNull();
    }
  });

  it('calendar arithmetic & getEffectiveSchedule stay exact across leap Feb, year rollover, week start/end, and DST', async () => {
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDays('2024-02-29', 1)).toBe('2024-03-01');
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');

    // DST spring-forward & fall-back
    expect(daysBetween('2026-03-07', '2026-03-09')).toBe(2);
    expect(daysBetween('2026-10-31', '2026-11-02')).toBe(2);
    expect(mondayOf('2026-03-08')).toBe('2026-03-02');
    expect(mondayOf('2026-11-01')).toBe('2026-10-26');
    expect(mondayOf('2026-10-26')).toBe('2026-10-26'); // week start
    expect(isoWeek('2026-12-31')).toBe(53);
    expect(isoWeek('2027-01-01')).toBe(53);

    const h = createDeviceDb();
    mockDevice.db = h.db;
    mockDevice.expoDb = h.expoDb;
    h.sqlite.exec(`
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-12-01', 1);
      INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#000', 75);
      INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 1, 'theory', 60);
      INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time, effective_start_date, effective_end_date)
        VALUES (1, 1, 4, '09:00', '10:00', '2026-12-31', '2027-01-07');
    `);
    const occs = await CalendarService.getEffectiveSchedule('2026-12-24', '2027-01-14');
    expect(occs.map((o: any) => o.id)).toEqual(['rec_1_2026-12-31', 'rec_1_2027-01-07']);
    h.sqlite.close();
  });
});

describe('Branch 2: empty/zero-class courses, duplicate marks, and invalid time/rule ranges', () => {
  it('computes zero-class/empty course stats and projections without NaN', () => {
    expect(countAttendance([])).toEqual({
      attended: 0, absent: 0, leave: 0, off: 0, total: 0, pct: null, pctWithLeave: null,
    });
    expect(countAttendance([{ status: 'cancelled' }, { status: 'holiday' }])).toEqual({
      attended: 0, absent: 0, leave: 0, off: 2, total: 0, pct: null, pctWithLeave: null,
    });
    expect(countAttendance([{ status: 'unknown' }, { status: '' }])).toEqual({
      attended: 0, absent: 0, leave: 0, off: 0, total: 0, pct: null, pctWithLeave: null,
    });
    expect(overall([])).toEqual({ attended: 0, absent: 0, leave: 0, off: 0, total: 0, pct: null, target: 75 });
    expect(projectChange({ attended: 0, total: 0 }, null, 'cancelled')).toBeNull();
    expect(projectChange({ attended: 0, total: 0 }, 'cancelled', null)).toBeNull();
    expect(projectChange({ attended: 0, total: 0 }, null, 'present')).toBe(100);
    expect(projectChange({ attended: 0, total: 0 }, null, 'absent')).toBe(0);
  });

  it('rejects invalid time ranges, invalid dates, day-off collisions, and malformed day rules without mutating DB', async () => {
    const h = seedTimetable();

    // Invalid time ranges on move() and extra()
    for (const [start, end] of [
      ['10:00', '10:00'], // equal
      ['11:00', '10:00'], // reversed
      ['9:00', '10:00'],  // missing leading zero
      ['abc', '10:00'],   // non-time
    ]) {
      await expect(ScheduleExceptionRepository.move(2, THU, start, end)).rejects.toThrow(/start time before the end time/);
      await expect(ScheduleExceptionRepository.extra(1, THU, start, end)).rejects.toThrow(/start time before the end time/);
    }

    // Invalid targetDate / date format
    await expect(ScheduleExceptionRepository.move(2, THU, '10:00', '11:00', undefined, { targetDate: 'not-a-date' }))
      .rejects.toThrow(/Pick the new date/);
    await expect(ScheduleExceptionRepository.extra(1, '2026/10/29', '10:00', '11:00'))
      .rejects.toThrow(/Pick a date/);

    // Invalid DayRuleRepository inputs
    await expect(DayRuleRepository.dayOff('bad', { reason: 'Holiday' })).rejects.toThrow(/Pick a date/);
    await expect(DayRuleRepository.dayOff(THU, { reason: '   ' })).rejects.toThrow(/Pick a reason/);
    await expect(DayRuleRepository.follow(THU, 4, { reason: 'Swap' })).rejects.toThrow(/already follows its own timetable/);
    await expect(DayRuleRepository.follow(THU, 7, { reason: 'Swap' })).rejects.toThrow(/Pick a weekday/);
    await expect(DayRuleRepository.follow(THU, 1, { reason: 'Swap', borrowed: { date: TUE, mode: 'holiday' } }))
      .rejects.toThrow(/isn't that weekday/);
    await expect(DayRuleRepository.follow(THU, 1, { reason: 'Swap', borrowed: { date: MON, mode: 'holiday' } }))
      .resolves.toBeDefined();

    // Refuses to move or add an extra class onto a day off (MON became a linked holiday)
    await expect(ScheduleExceptionRepository.move(2, THU, '14:00', '15:00', undefined, { targetDate: MON }))
      .rejects.toThrow(/day off/);
    await expect(ScheduleExceptionRepository.extra(1, MON, '14:00', '15:00'))
      .rejects.toThrow(/day off/);

    // Non-existent recurring schedule slot
    await expect(ScheduleExceptionRepository.cancel(999, THU)).rejects.toThrow(/no longer on the timetable/);

    expect((h.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_exceptions').get() as { n: number }).n).toBe(0);
    h.sqlite.close();
  });

  it('rejects forged/mismatched occurrence IDs, handles duplicate mark upserts, and allows editing after slot removal', async () => {
    const h = seedTimetable();
    const occId = `rec_2_${THU}`;

    // Duplicate mark upserts keep exactly one row
    await AttendanceRepository.markAttendance(1, THU, 'present', occId, 1, 'v1');
    await AttendanceRepository.markAttendance(1, THU, 'absent', occId, 1, 'v2');
    await AttendanceRepository.markAttendance(1, THU, 'exempt', occId, 1);
    expect(h.sqlite.prepare('SELECT occurrence_id, status, notes FROM attendance').all()).toEqual([
      { occurrence_id: occId, status: 'exempt', notes: null },
    ]);

    // Forged / mismatched / wrong-day occurrence IDs
    await expect(AttendanceRepository.markAttendance(1, THU, 'present', `rec_999_${THU}`, 1)).rejects.toThrow(/SECURITY_VIOLATION/);
    await expect(AttendanceRepository.markAttendance(2, THU, 'present', occId, 2)).rejects.toThrow(/SECURITY_VIOLATION/);
    await expect(AttendanceRepository.markAttendance(1, FRI, 'present', `rec_2_${FRI}`, 1)).rejects.toThrow(/SECURITY_VIOLATION/);

    // setOccurrenceStatus error mapping and missing componentId
    await expect(setOccurrenceStatus({ id: occId, workspaceId: 1, date: THU, componentId: null }, 'present'))
      .resolves.toBeUndefined(); // existing mark updates in place even without componentId
    await setOccurrenceStatus({ id: occId, workspaceId: 1, date: THU, componentId: 1 }, null); // unmark
    await expect(setOccurrenceStatus({ id: occId, workspaceId: 1, date: THU, componentId: null }, 'present'))
      .rejects.toThrow(/no course component to mark/);
    await expect(setOccurrenceStatus({ id: `rec_999_${THU}`, workspaceId: 1, date: THU, componentId: 1 }, 'present'))
      .rejects.toThrow(/isn't on your timetable for that day anymore/);

    // Editing an existing mark still works after the recurring slot is deleted
    await AttendanceRepository.markAttendance(1, THU, 'present', occId, 1);
    h.sqlite.exec('DELETE FROM recurring_schedules WHERE id = 2');
    expect(await AttendanceRepository.updateExistingStatus(occId, 'absent', 'after slot delete')).toBe(true);
    expect(await AttendanceRepository.updateExistingStatus('rec_999_2026-10-29', 'absent')).toBe(false);

    h.sqlite.close();
  });
});

describe('Branch 3: multi-step attendance & schedule state-transition decision tree and out-of-order operations', () => {
  it('traverses present -> absent -> exempt -> unmarked -> re-mark -> cancel -> restore -> reschedule -> follow-day -> holiday -> undo', async () => {
    const h = seedTimetable();
    const thuOcc = `rec_2_${THU}`;
    const monOcc = `rec_1_${MON}`;
    const getMark = (id: string) =>
      h.sqlite.prepare('SELECT status, notes FROM attendance WHERE occurrence_id = ?').get(id) as
        | { status: string; notes: string | null }
        | undefined;

    // 1. Mark present -> absent -> exempt -> unmarked -> re-mark present
    await setOccurrenceStatus({ id: thuOcc, workspaceId: 1, date: THU, componentId: 1 }, 'present');
    expect(getMark(thuOcc)).toEqual({ status: 'present', notes: null });
    await setOccurrenceStatus({ id: thuOcc, workspaceId: 1, date: THU, componentId: 1 }, 'absent');
    expect(getMark(thuOcc)).toEqual({ status: 'absent', notes: null });
    await setOccurrenceStatus({ id: thuOcc, workspaceId: 1, date: THU, componentId: 1 }, 'exempt');
    expect(getMark(thuOcc)).toEqual({ status: 'exempt', notes: null });
    await setOccurrenceStatus({ id: thuOcc, workspaceId: 1, date: THU, componentId: 1 }, null);
    expect(getMark(thuOcc)).toBeUndefined();
    await setOccurrenceStatus({ id: thuOcc, workspaceId: 1, date: THU, componentId: 1 }, 'present');
    expect(getMark(thuOcc)).toEqual({ status: 'present', notes: null });

    // 2. Cancel class -> mark is shadowed as cancelled (was:present); undo/restore -> mark returns to present
    await ScheduleExceptionRepository.cancel(2, THU, 'Faculty travel');
    expect(getMark(thuOcc)).toEqual({ status: 'cancelled', notes: 'was:present' });
    // Even while cancelled, re-marking the cancelled slot works (e.g., undo "Remove mark")
    await AttendanceRepository.markAttendance(1, THU, 'cancelled', thuOcc, 1, 'was:present');
    await ScheduleExceptionRepository.restore(2, THU);
    expect(getMark(thuOcc)).toEqual({ status: 'present', notes: null });

    // 3. Reschedule (move) same-day then cross-day THU -> SAT: occurrence keeps its id and mark stays counted
    await ScheduleExceptionRepository.move(2, THU, '14:00', '15:00', 'Room 204');
    let week = await CalendarService.getEffectiveSchedule(MON, SAT);
    expect(week.find((o: any) => o.id === thuOcc)).toMatchObject({ date: THU, startTime: '14:00', isException: true });
    expect(getMark(thuOcc)).toEqual({ status: 'present', notes: null });

    await ScheduleExceptionRepository.move(2, THU, '15:00', '16:00', undefined, { targetDate: SAT, reason: 'Makeup' });
    week = await CalendarService.getEffectiveSchedule(MON, SAT);
    expect(week.find((o: any) => o.id === thuOcc)).toMatchObject({ date: SAT, movedFromDate: THU, isException: true });
    expect(getMark(thuOcc)).toEqual({ status: 'present', notes: null });

    // 4. Out-of-order: mark SAT as holiday (dayOff) AFTER moving THU -> SAT: moved class is suppressed & mark shadowed!
    await DayRuleRepository.dayOff(SAT, { reason: 'Festival' });
    expect(getMark(thuOcc)).toEqual({ status: 'cancelled', notes: 'was:present' });
    // Undo holiday -> moved class runs again on SAT and mark is restored!
    await DayRuleRepository.removeOn(SAT);
    expect(getMark(thuOcc)).toEqual({ status: 'present', notes: null });
    await ScheduleExceptionRepository.restore(2, THU);

    // 5. Follow-day with borrowedMode = 'unsure', mark borrowed class, then settleBorrowed('holiday') -> undo
    await setOccurrenceStatus({ id: monOcc, workspaceId: 1, date: MON, componentId: 1 }, 'absent');
    const followRule = await DayRuleRepository.follow(TUE, 1, {
      reason: 'Monday timetable on Tuesday',
      borrowed: { date: MON, mode: 'unsure' },
    });
    // Borrowed class runs on TUE with id rec_1_2026-10-27; MON is marked unsure
    week = await CalendarService.getEffectiveSchedule(MON, TUE);
    const tueBorrowed = week.find((o: any) => o.date === TUE && o.followsWeekday === 1);
    expect(tueBorrowed?.id).toBe(`rec_1_${TUE}`);
    expect(week.find((o: any) => o.id === monOcc)?.unsure).toBe(true);

    await setOccurrenceStatus({ id: `rec_1_${TUE}`, workspaceId: 1, date: TUE, componentId: 1 }, 'present');
    expect(getMark(`rec_1_${TUE}`)).toEqual({ status: 'present', notes: null });

    // Settle MON as holiday -> MON mark becomes shadowed, TUE borrowed mark remains present
    await DayRuleRepository.settleBorrowed(followRule.id, 'holiday');
    expect(getMark(monOcc)).toEqual({ status: 'cancelled', notes: 'was:absent' });
    expect(getMark(`rec_1_${TUE}`)).toEqual({ status: 'present', notes: null });

    // Undo follow-day on TUE -> linked MON holiday is removed, MON mark returns to absent, TUE borrowed mark is shadowed!
    await DayRuleRepository.removeOn(TUE);
    expect(getMark(monOcc)).toEqual({ status: 'absent', notes: null });
    expect(getMark(`rec_1_${TUE}`)).toEqual({ status: 'cancelled', notes: 'was:present' });

    // Re-applying follow-day on TUE resurrects the TUE borrowed mark back to present
    await DayRuleRepository.follow(TUE, 1, { reason: 'Re-applied' });
    expect(getMark(`rec_1_${TUE}`)).toEqual({ status: 'present', notes: null });

    expect(h.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    h.sqlite.close();
  });

  it('reconcileAllMarks heals stale marks left out of sync by out-of-order or legacy writes', async () => {
    const h = seedTimetable();
    const thuOcc = `rec_2_${THU}`;

    // Inject a dayOff on THU, then manually insert a stale counted mark directly into SQLite (simulating legacy DB)
    await DayRuleRepository.dayOff(THU, { reason: 'Legacy holiday' });
    h.sqlite.exec(`
      INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status)
        VALUES (1, '${thuOcc}', 'resolved', '${THU}', 'present');
    `);

    reconcileAllMarks(h.db);
    expect(h.sqlite.prepare('SELECT status, notes FROM attendance WHERE occurrence_id = ?').get(thuOcc)).toEqual({
      status: 'cancelled',
      notes: 'was:present',
    });

    // Now delete day_rules directly and run reconcileAllMarks -> stale shadowed mark heals back to present
    h.sqlite.exec(`DELETE FROM day_rules WHERE date = '${THU}'`);
    reconcileAllMarks(h.db);
    expect(h.sqlite.prepare('SELECT status, notes FROM attendance WHERE occurrence_id = ?').get(thuOcc)).toEqual({
      status: 'present',
      notes: null,
    });
    h.sqlite.close();
  });
});

describe('Branch 4: fast-check randomized attendance & schedule state machine', () => {
  type Cmd =
    | { kind: 'mark'; status: 'present' | 'absent' | 'exempt' }
    | { kind: 'unmark' }
    | { kind: 'cancel' }
    | { kind: 'restore' }
    | { kind: 'move_same_day' }
    | { kind: 'move_cross_day' }
    | { kind: 'day_off_thu' }
    | { kind: 'day_off_sat' }
    | { kind: 'follow_thu_mon' }
    | { kind: 'clear_rules' }
    | { kind: 'add_and_remove_extra' }
    | { kind: 'invalid_move' }
    | { kind: 'reconcile_all' };

  it('maintains schedule-vs-mark invariants, uniqueness, and valid metrics across arbitrary transition sequences', async () => {
    const cmdArb = fc.oneof(
      fc.constantFrom<'present' | 'absent' | 'exempt'>('present', 'absent', 'exempt').map((status) => ({ kind: 'mark' as const, status })),
      fc.constant<Cmd>({ kind: 'unmark' }),
      fc.constant<Cmd>({ kind: 'cancel' }),
      fc.constant<Cmd>({ kind: 'restore' }),
      fc.constant<Cmd>({ kind: 'move_same_day' }),
      fc.constant<Cmd>({ kind: 'move_cross_day' }),
      fc.constant<Cmd>({ kind: 'day_off_thu' }),
      fc.constant<Cmd>({ kind: 'day_off_sat' }),
      fc.constant<Cmd>({ kind: 'follow_thu_mon' }),
      fc.constant<Cmd>({ kind: 'clear_rules' }),
      fc.constant<Cmd>({ kind: 'add_and_remove_extra' }),
      fc.constant<Cmd>({ kind: 'invalid_move' }),
      fc.constant<Cmd>({ kind: 'reconcile_all' }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(cmdArb, { minLength: 5, maxLength: 14 }), async (cmds) => {
        const h = seedTimetable();
        const thuOcc = `rec_2_${THU}`;

        try {
          for (const cmd of cmds) {
            const runningBefore = await CalendarService.getEffectiveSchedule(MON, SAT);
            const thuRunning = runningBefore.find((o: any) => o.id === thuOcc);

            if (cmd.kind === 'mark') {
              if (thuRunning) {
                await setOccurrenceStatus(
                  { id: thuOcc, workspaceId: 1, date: thuRunning.date, componentId: 1 },
                  cmd.status,
                );
              } else {
                // If not running and no existing mark, setOccurrenceStatus must either update existing or reject
                const existing = h.sqlite.prepare('SELECT id FROM attendance WHERE occurrence_id = ?').get(thuOcc);
                if (!existing) {
                  // Unless it's a cancelled regular slot (which AttendanceRepository permits re-marking), it throws
                  try {
                    await setOccurrenceStatus({ id: thuOcc, workspaceId: 1, date: THU, componentId: 1 }, cmd.status);
                  } catch (e: any) {
                    expect(e.message).toMatch(/isn't on your timetable/);
                  }
                }
              }
            } else if (cmd.kind === 'unmark') {
              await setOccurrenceStatus({ id: thuOcc, workspaceId: 1, date: THU, componentId: 1 }, null);
            } else if (cmd.kind === 'cancel') {
              await ScheduleExceptionRepository.cancel(2, THU, 'Random cancel');
            } else if (cmd.kind === 'restore') {
              await ScheduleExceptionRepository.restore(2, THU);
            } else if (cmd.kind === 'move_same_day') {
              const thuOff = await DayRuleRepository.forDate(THU);
              if (thuOff?.kind === 'off') {
                await expect(ScheduleExceptionRepository.move(2, THU, '14:00', '15:00')).rejects.toThrow(/day off/);
              } else {
                await ScheduleExceptionRepository.move(2, THU, '14:00', '15:00');
              }
            } else if (cmd.kind === 'move_cross_day') {
              const satOff = await DayRuleRepository.forDate(SAT);
              if (satOff?.kind === 'off') {
                await expect(ScheduleExceptionRepository.move(2, THU, '15:00', '16:00', undefined, { targetDate: SAT }))
                  .rejects.toThrow(/day off/);
              } else {
                await ScheduleExceptionRepository.move(2, THU, '15:00', '16:00', undefined, { targetDate: SAT });
              }
            } else if (cmd.kind === 'day_off_thu') {
              await DayRuleRepository.dayOff(THU, { reason: 'Holiday' });
            } else if (cmd.kind === 'day_off_sat') {
              await DayRuleRepository.dayOff(SAT, { reason: 'Holiday' });
            } else if (cmd.kind === 'follow_thu_mon') {
              await DayRuleRepository.follow(THU, 1, { reason: 'Follow Mon' });
            } else if (cmd.kind === 'clear_rules') {
              await DayRuleRepository.removeOn(THU);
              await DayRuleRepository.removeOn(SAT);
            } else if (cmd.kind === 'add_and_remove_extra') {
              const friOff = await DayRuleRepository.forDate(FRI);
              if (friOff?.kind !== 'off') {
                const ex = await ScheduleExceptionRepository.extra(1, FRI, '16:00', '17:00', { reason: 'Extra' });
                await setOccurrenceStatus({ id: `ex_${ex.id}`, workspaceId: 1, date: FRI, componentId: 1 }, 'present');
                await ScheduleExceptionRepository.removeExtra(ex.id);
                expect(h.sqlite.prepare('SELECT id FROM attendance WHERE occurrence_id = ?').get(`ex_${ex.id}`)).toBeUndefined();
              }
            } else if (cmd.kind === 'invalid_move') {
              await expect(ScheduleExceptionRepository.move(2, THU, '16:00', '15:00')).rejects.toThrow(/start time before the end time/);
            } else if (cmd.kind === 'reconcile_all') {
              reconcileAllMarks(h.db);
            }

            // Invariants after EVERY transition:
            const rows = h.sqlite.prepare('SELECT occurrence_id, status, notes FROM attendance').all() as Array<{
              occurrence_id: string;
              status: string;
              notes: string | null;
            }>;
            // 1. Unique occurrence_id
            expect(new Set(rows.map((r) => r.occurrence_id)).size).toBe(rows.length);

            // 2. Shadowed marks must never belong to a currently running class
            const runningIds = new Set((await CalendarService.getEffectiveSchedule(MON, SAT)).map((o: any) => o.id));
            for (const row of rows) {
              if (row.notes && /^was:(present|absent|exempt)$/.test(row.notes)) {
                expect(row.status).toBe('cancelled');
                expect(runningIds.has(row.occurrence_id)).toBe(false);
              }
            }

            // 3. Attendance metrics are always finite and well-bounded
            const stats = countAttendance(rows);
            if (stats.pct !== null) {
              expect(Number.isFinite(stats.pct)).toBe(true);
              expect(stats.pct).toBeGreaterThanOrEqual(0);
              expect(stats.pct).toBeLessThanOrEqual(100);
            }

            // 4. Foreign keys remain clean
            expect(h.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
          }
        } finally {
          h.sqlite.close();
        }
      }),
      { numRuns: 15 },
    );
  });
});
