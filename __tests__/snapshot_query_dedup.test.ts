import { createDeviceDb } from '../testing/expoSqliteHarness';

const device = createDeviceDb();
let sqlLog: string[] = [];
const origPrepare = device.expoDb.prepareSync.bind(device.expoDb);
device.expoDb.prepareSync = (sql: string) => {
  sqlLog.push(sql);
  return origPrepare(sql);
};

jest.mock('../core/db/client', () => ({ db: device.db, expoDb: device.expoDb }));

const {
  loadSnapshot,
  loadWindow,
  loadTodaySuggestion,
  courseComponentsOf,
} = require('../domains/academic/snapshot');
const { suggestion } = require('../domains/academic/derive');
const { CalendarService } = require('../domains/calendar/service');
const { CourseListService } = require('../domains/workspace/CourseListService');
const { CourseOverviewService } = require('../domains/workspace/CourseOverviewService');
const { NotificationService } = require('../domains/notification/service');
const { NotificationRepository } = require('../domains/notification/repository');

// Thursday 1 Oct 2026
const TODAY = '2026-10-01';

const ALL_SNAPSHOT_TABLES = [
  'workspaces',
  'course_components',
  'attendance',
  'day_rules',
  'recurring_schedules',
  'schedule_exceptions',
  'venues',
  'faculty',
  'component_venue_assignments',
  'component_faculty_assignments',
  'tasks',
  'resources',
  'portal_attendance',
  'semesters',
  'notifications',
] as const;

const UNRELATED_WINDOW_TABLES = [
  'tasks',
  'resources',
  'portal_attendance',
  'notifications',
] as const;

function countTableScans(queries: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const q of queries) {
    const matches = q.matchAll(/\b(?:from|join)\s+"?([a-z_]+)"?/gi);
    for (const m of matches) {
      const table = m[1].toLowerCase();
      counts[table] = (counts[table] ?? 0) + 1;
    }
  }
  return counts;
}

function clearAllTables() {
  const s = device.sqlite;
  s.pragma('foreign_keys = OFF');
  s.exec(`
    DELETE FROM attendance;
    DELETE FROM schedule_exceptions;
    DELETE FROM day_rules;
    DELETE FROM recurring_schedules;
    DELETE FROM component_faculty_assignments;
    DELETE FROM component_venue_assignments;
    DELETE FROM course_components;
    DELETE FROM tasks;
    DELETE FROM resources;
    DELETE FROM portal_attendance;
    DELETE FROM notifications;
    DELETE FROM workspaces;
    DELETE FROM faculty;
    DELETE FROM venues;
    DELETE FROM semesters;
  `);
  s.pragma('foreign_keys = ON');
}

/**
 * Reference baseline for loadWindow matching the previous implementation:
 * `loadSnapshot({ from, to, today }).occurrences` (filtered by workspaceId if provided).
 */
async function baselineLoadWindow(from: string, to: string, today?: string, workspaceId?: number) {
  if (from > to) return [];
  const snap = await loadSnapshot({ from, to, today });
  return workspaceId != null
    ? snap.occurrences.filter((o: any) => o.workspaceId === workspaceId)
    : snap.occurrences;
}

/**
 * Seeds a rich, multi-semester database exercising:
 * - Active semester (id=1) + archived semester (id=2)
 * - Course 1 (OS): Theory + Lab + Tutorial (3 components)
 * - Course 2 (CN): Tutorial + Theory (tests theory preference over component ID order)
 * - Course 3 (HW): Lab only (tests fallback to first component)
 * - Course 4 (OA): Archived semester course (must be excluded when semester 1 is active)
 * - Course 5 (EL): Active semester course with 0 components
 * - Historical faculty/venue assignments with effective_from BEFORE, ON, and AFTER TODAY
 * - Recurring slots (including effective_start_date / effective_end_date)
 * - Follow-days (holiday borrowed mode, unsure borrowed mode, with/without reason)
 * - Standalone holiday + linked holiday
 * - Same-day move, cross-day move (in-window & cross-boundary), cancel (with & without reason), extra class
 * - Attendance marks (present, absent, exempt, cancelled)
 * - Tasks (active, archived, general/null workspace), resources, portal attendance, notifications
 */
function seedRichTwoSemesterDb() {
  clearAllTables();
  const s = device.sqlite;
  s.exec(`
    INSERT INTO semesters (id, number, name, start_date, is_active) VALUES
      (1, 5, 'Semester 5', '2026-07-20', 1),
      (2, 4, 'Semester 4', '2026-01-15', 0);

    INSERT INTO faculty (id, name, email) VALUES
      (1, 'Dr. Sharma', 'sharma@uni.edu'),
      (2, 'Prof. Gupta', 'gupta@uni.edu'),
      (3, 'Dr. Rao', 'rao@uni.edu'),
      (4, 'Ms. Verma', 'verma@uni.edu'),
      (5, 'Dr. Nair', 'nair@uni.edu');

    INSERT INTO venues (id, name) VALUES
      (1, 'Room 101'),
      (2, 'Room 204'),
      (3, 'Lab A'),
      (4, 'Seminar Hall'),
      (5, 'Auditorium');

    INSERT INTO workspaces (id, semester_id, name, short_name, code, credits, color, target_attendance) VALUES
      (1, 1, 'Operating Systems', 'OS', 'CS501', 4, '#8B5CF6', 75),
      (2, 1, 'Computer Networks', 'CN', 'CS502', 3, '#EF4444', 75),
      (3, 1, 'Hardware Workshop', 'HW', 'CS503', 2, '#10B981', 75),
      (4, 2, 'Old Algorithms', 'OA', 'CS401', 4, '#64748B', 75),
      (5, 1, 'Open Elective', 'EL', 'CS599', 2, '#F59E0B', 75);

    INSERT INTO course_components (id, workspace_id, type, faculty_id, duration_minutes) VALUES
      (1, 1, 'theory', 1, 60),
      (2, 1, 'lab', 2, 120),
      (7, 1, 'tutorial', 5, 60),
      (3, 2, 'tutorial', 3, 60),
      (4, 2, 'theory', 2, 60),
      (5, 3, 'lab', 4, 120),
      (6, 4, 'theory', 1, 60);

    -- Historical assignments with effective_from BEFORE, ON, and AFTER TODAY (2026-10-01):
    -- Component 1 (OS Theory):
    --   Dr. Rao:    2026-01-01 .. 2026-06-30 (past)
    --   Dr. Sharma: 2026-07-20 .. 2026-09-30 (before TODAY)
    --   Dr. Nair:   2026-10-01T00:00:00Z .. NULL (ON TODAY with ISO timestamp!)
    --   Ms. Verma:  2026-12-01 .. NULL (AFTER TODAY)
    INSERT INTO component_faculty_assignments (component_id, faculty_id, effective_from, effective_until) VALUES
      (1, 3, '2026-01-01', '2026-06-30'),
      (1, 1, '2026-07-20', '2026-09-30'),
      (1, 5, '2026-10-01T00:00:00Z', NULL),
      (1, 4, '2026-12-01', NULL),
      (2, 2, '2026-07-20', NULL),
      (7, 5, '2026-07-20', NULL),
      (3, 3, '2026-07-20', NULL),
      (4, 2, '2026-07-20', NULL),
      (5, 4, '2026-07-20', NULL);

    -- Venue assignments for Component 1 (OS Theory):
    --   Room 204:     2026-01-01 .. 2026-06-30 (past)
    --   Room 101:     2026-07-20 .. 2026-09-30 (before TODAY)
    --   Auditorium:   2026-10-01 .. NULL (ON TODAY)
    --   Seminar Hall: 2026-12-01 .. NULL (AFTER TODAY)
    INSERT INTO component_venue_assignments (component_id, venue_id, effective_from, effective_until) VALUES
      (1, 2, '2026-01-01', '2026-06-30'),
      (1, 1, '2026-07-20', '2026-09-30'),
      (1, 5, '2026-10-01', NULL),
      (1, 4, '2026-12-01', NULL),
      (2, 3, '2026-07-20', NULL),
      (7, 1, '2026-07-20', NULL),
      (3, 2, '2026-07-20', NULL),
      (4, 2, '2026-07-20', NULL),
      (5, 3, '2026-07-20', NULL);

    -- Recurring slots:
    -- 1: OS Theory   Thu (4) 09:00-10:00
    -- 2: OS Lab      Fri (5) 14:00-16:00
    -- 7: OS Tutorial Mon (1) 11:00-12:00 (effective_start_date = 2026-09-01)
    -- 3: CN Theory   Thu (4) 11:00-12:00
    -- 4: CN Tutorial Fri (5) 10:00-11:00
    -- 5: HW Lab      Tue (2) 13:00-15:00
    -- 6: Old Course  Thu (4) 10:00-11:00 (archived semester)
    INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time, effective_start_date) VALUES
      (1, 1, 4, '09:00', '10:00', NULL),
      (2, 2, 5, '14:00', '16:00', NULL),
      (7, 7, 1, '11:00', '12:00', '2026-09-01'),
      (3, 4, 4, '11:00', '12:00', NULL),
      (4, 3, 5, '10:00', '11:00', NULL),
      (5, 5, 2, '13:00', '15:00', NULL),
      (6, 6, 4, '10:00', '11:00', NULL);

    -- Whole-day rules:
    -- Tue 2026-10-06: standalone holiday
    -- Thu 2026-10-08: follows Friday (borrowed Fri 2026-10-09 is linked holiday)
    -- Thu 2026-10-15: follows Friday (borrowed Fri 2026-10-16 is 'unsure')
    INSERT INTO day_rules (id, date, kind, follows_weekday, borrowed_date, borrowed_mode, linked_rule_id, reason, note) VALUES
      (1, '2026-10-08', 'follow', 5, '2026-10-09', 'holiday', NULL, 'Techfest', 'Annual fest'),
      (2, '2026-10-09', 'off', NULL, NULL, NULL, 1, 'Holiday', 'Its timetable ran on Thu 8 Oct'),
      (3, '2026-10-06', 'off', NULL, NULL, NULL, NULL, 'Gazetted Holiday', 'Gandhi Jayanti'),
      (4, '2026-10-15', 'follow', 5, '2026-10-16', 'unsure', NULL, 'Convocation', NULL);

    -- Schedule exceptions:
    -- 1: Same-day move: CN Theory on Thu 2026-10-01 moved 11:00 -> 15:00 in Seminar Hall with Dr. Rao
    -- 2: Cross-day move: OS Lab on Fri 2026-10-02 moved to Sat 2026-10-03 10:00-12:00
    -- 3: Cancel with reason: CN Tutorial on Fri 2026-10-02 cancelled ('Teacher absent')
    -- 4: Extra class: OS Theory on Thu 2026-10-01 16:30-17:30 in Seminar Hall ('Revision')
    -- 5: Cancel without reason: HW Lab on Tue 2026-10-13 cancelled (reason NULL)
    -- 6: Extra class on holiday: OS Theory on Tue 2026-10-06 (must be suppressed by day off)
    -- 7: Extra class on follow day: OS Tutorial on Thu 2026-10-08 17:00-18:00 (must survive follow day)
    INSERT INTO schedule_exceptions (id, component_id, recurring_schedule_id, specific_date, target_date, action, start_time, end_time, venue_override_id, faculty_override_id, reason) VALUES
      (1, 4, 3, '2026-10-01', NULL, 'move', '15:00', '16:00', 4, 3, 'Room clash'),
      (2, 2, 2, '2026-10-02', '2026-10-03', 'move', '10:00', '12:00', NULL, NULL, 'Lab shift'),
      (3, 3, 4, '2026-10-02', NULL, 'cancel', NULL, NULL, NULL, NULL, 'Teacher absent'),
      (4, 1, NULL, '2026-10-01', NULL, 'extra', '16:30', '17:30', 4, NULL, 'Revision'),
      (5, 5, 5, '2026-10-13', NULL, 'cancel', NULL, NULL, NULL, NULL, NULL),
      (6, 1, NULL, '2026-10-06', NULL, 'extra', '10:00', '11:00', NULL, NULL, 'Ignored on holiday'),
      (7, 7, NULL, '2026-10-08', NULL, 'extra', '17:00', '18:00', NULL, NULL, 'Make-up tutorial');

    -- Attendance marks across Theory, Lab, Tutorial, Moved-in, Extra
    INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status) VALUES
      (1, 'rec_1_2026-09-24', 'resolved', '2026-09-24', 'present'),
      (1, 'rec_1_2026-09-17', 'resolved', '2026-09-17', 'absent'),
      (2, 'rec_2_2026-09-25', 'resolved', '2026-09-25', 'present'),
      (2, 'rec_2_2026-10-02', 'resolved', '2026-10-03', 'present'),
      (7, 'rec_7_2026-09-28', 'resolved', '2026-09-28', 'present'),
      (4, 'rec_3_2026-09-24', 'resolved', '2026-09-24', 'exempt'),
      (1, 'ex_4', 'resolved', '2026-10-01', 'present');

    -- Tasks, resources, portal attendance, notifications
    INSERT INTO tasks (workspace_id, title, type, due_date, priority, status) VALUES
      (1, 'OS Lab Report', 'lab', '2026-10-05', 'high', 'pending'),
      (4, 'Old Sem Task', 'assignment', '2026-10-02', 'low', 'pending'),
      (NULL, 'Library return', 'assignment', '2026-10-06', 'medium', 'pending');

    INSERT INTO resources (workspace_id, title, type, uri, created_at) VALUES
      (1, 'OS Notes Ch1', 'pdf', 'os_ch1.pdf', '2026-09-20T10:00:00Z'),
      (4, 'Old Notes', 'pdf', 'old.pdf', '2026-02-10T10:00:00Z'),
      (NULL, 'General Syllabus', 'pdf', 'syllabus.pdf', '2026-09-25T10:00:00Z');

    INSERT INTO portal_attendance (workspace_id, portal_total, portal_present, portal_percent, checked_date) VALUES
      (1, 20, 16, 80, '2026-09-28'),
      (4, 15, 12, 80, '2026-04-20');

    INSERT INTO notifications (title, message, type, is_read, created_at) VALUES
      ('Recent alert', 'Check timetable', 'info', 0, datetime('now'));
  `);
}

describe('1. Workspace & semester topologies (empty, no active semester, multi-semester, 0 vs. 3 components)', () => {
  it('handles a completely empty database cleanly with strict query bounds', async () => {
    clearAllTables();

    sqlLog = [];
    const snap = await loadSnapshot({ today: TODAY });
    expect(sqlLog.length).toBeLessThanOrEqual(15);
    const scans = countTableScans(sqlLog);
    for (const table of ALL_SNAPSHOT_TABLES) {
      expect(scans[table] ?? 0).toBeLessThanOrEqual(1);
    }

    expect(snap.semester).toBeNull();
    expect(snap.courses).toEqual([]);
    expect(snap.occurrences).toEqual([]);
    expect(snap.records).toEqual([]);
    expect(snap.tasks).toEqual([]);
    expect(snap.files).toEqual([]);
    expect(snap.portal).toEqual([]);
    expect(snap.dayRules).toEqual([]);
    expect(snap.unread).toBe(0);

    // courseComponentsOf on empty snapshot executes 0 queries
    sqlLog = [];
    expect(courseComponentsOf(snap, 1)).toEqual([]);
    expect(sqlLog.length).toBe(0);

    // loadWindow standalone & with baseSnapshot on empty DB
    sqlLog = [];
    expect(await loadWindow('2026-09-01', '2026-10-31', TODAY)).toEqual([]);
    expect(sqlLog.length).toBeLessThanOrEqual(2);
    const winScans = countTableScans(sqlLog);
    for (const t of UNRELATED_WINDOW_TABLES) expect(winScans[t] ?? 0).toBe(0);

    sqlLog = [];
    expect(await loadWindow('2026-09-01', '2026-10-31', TODAY, 1)).toEqual([]);
    expect(sqlLog.length).toBeLessThanOrEqual(2);

    sqlLog = [];
    expect(await loadWindow('2026-07-01', '2026-12-31', TODAY, undefined, snap)).toEqual([]);
    expect(sqlLog.length).toBe(0);

    // loadTodaySuggestion on empty DB
    sqlLog = [];
    const light = await loadTodaySuggestion(TODAY);
    expect(sqlLog.length).toBeLessThanOrEqual(2);
    expect(light.occurrences).toEqual([]);
    expect(suggestion(light, 10 * 60)).toBeNull();
  });

  it('includes all workspaces when no semester is marked active (archived + null semester_id)', async () => {
    clearAllTables();
    device.sqlite.exec(`
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES
        (1, 3, 'Sem 3', '2025-07-20', 0),
        (2, 4, 'Sem 4', '2026-01-15', 0);
      INSERT INTO workspaces (id, semester_id, name, short_name, color, target_attendance) VALUES
        (1, 1, 'Data Structures', 'DS', '#3B82F6', 75),
        (2, 2, 'Algorithms', 'ALGO', '#10B981', 75),
        (3, NULL, 'Independent Study', 'IS', '#F59E0B', 75);
      INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES
        (1, 1, 'theory', 60),
        (2, 2, 'theory', 60);
      INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES
        (1, 1, 4, '09:00', '10:00'),
        (2, 2, 4, '11:00', '12:00');
    `);

    sqlLog = [];
    const snap = await loadSnapshot({ today: TODAY });
    expect(sqlLog.length).toBeLessThanOrEqual(15);
    expect(snap.semester).toBeNull();
    expect(snap.courses.map((c: any) => c.id)).toEqual([1, 2, 3]);
    expect(snap.courseById.get(3).componentIds).toEqual([]);
    expect(snap.courseById.get(3).parts).toEqual([]);

    // loadWindow and loadTodaySuggestion agree with loadSnapshot when no active semester exists
    const expectedWindow = await baselineLoadWindow('2026-10-01', '2026-10-01', TODAY);
    sqlLog = [];
    const actualWindow = await loadWindow('2026-10-01', '2026-10-01', TODAY);
    expect(actualWindow).toEqual(expectedWindow);
    expect(actualWindow.map((o: any) => o.workspaceId)).toEqual([1, 2]);

    sqlLog = [];
    const light = await loadTodaySuggestion(TODAY);
    expect(sqlLog.length).toBeLessThanOrEqual(7);
    expect(suggestion(light, 9 * 60 + 20)).toEqual(suggestion(snap, 9 * 60 + 20));
    expect(suggestion(light, 9 * 60 + 20)).toEqual({
      text: 'DS ends in 40 min. Mark attendance?',
      route: '/attendance/mark',
    });
  });

  it('scopes active vs. archived semesters and handles 0-component vs. Theory+Lab+Tutorial courses', async () => {
    seedRichTwoSemesterDb();

    sqlLog = [];
    const snap = await loadSnapshot({ today: TODAY });
    expect(sqlLog.length).toBeLessThanOrEqual(15);

    const scans = countTableScans(sqlLog);
    for (const table of ALL_SNAPSHOT_TABLES) {
      expect(scans[table] ?? 0).toBeLessThanOrEqual(1);
    }

    // Active semester (1) excludes archived course 4, includes 0-component course 5
    expect(snap.semester).toEqual({ id: 1, name: 'Semester 5', number: 5, startDate: '2026-07-20' });
    expect(snap.courses.map((c: any) => c.id)).toEqual([1, 2, 3, 5]);
    expect(snap.courseById.has(4)).toBe(false);

    // Tasks, files, and portal attendance exclude archived course 4 while keeping NULL workspace items
    expect(snap.tasks.map((t: any) => t.title)).toEqual(['OS Lab Report', 'Library return']);
    expect(snap.files.map((f: any) => f.title)).toEqual(['General Syllabus', 'OS Notes Ch1']);
    expect(snap.portal.map((p: any) => p.workspaceId)).toEqual([1]);

    // Course 1: Theory + Lab + Tutorial (3 components, combined & per-part attendance)
    const os = snap.courseById.get(1);
    expect(os.componentTypes).toEqual(['theory', 'lab', 'tutorial']);
    expect(os.parts.map((p: any) => p.type)).toEqual(['theory', 'lab', 'tutorial']);
    expect(os.parts.find((p: any) => p.type === 'theory').att).toMatchObject({ attended: 2, absent: 1, total: 3 });
    expect(os.parts.find((p: any) => p.type === 'lab').att).toMatchObject({ attended: 2, absent: 0, total: 2 });
    expect(os.parts.find((p: any) => p.type === 'tutorial').att).toMatchObject({ attended: 1, absent: 0, total: 1 });
    expect(os.att).toMatchObject({ attended: 5, absent: 1, total: 6 });

    // Course 5: 0 components
    const el = snap.courseById.get(5);
    expect(el.componentIds).toEqual([]);
    expect(el.componentTypes).toEqual([]);
    expect(el.parts).toEqual([]);
    expect(el.faculty).toBeNull();
    expect(el.venue).toBeNull();
    expect(el.att).toMatchObject({ attended: 0, absent: 0, total: 0, pct: null });

    // courseComponentsOf matches CourseOverviewService.getCourseDetail for both 3-component and 0-component courses
    const snapRealToday = await loadSnapshot();
    for (const courseId of [1, 2, 3, 5]) {
      sqlLog = [];
      const fromSnap = courseComponentsOf(snapRealToday, courseId);
      expect(sqlLog.length).toBe(0);

      const fromOverview = await CourseOverviewService.getCourseDetail(courseId);
      expect(fromSnap).toEqual(
        fromOverview.components.map((c: any) => ({
          id: c.id,
          type: c.type,
          durationMinutes: c.durationMinutes,
          activeFaculty: c.activeFaculty,
          activeVenue: c.activeVenue,
          schedules: c.schedules,
        })),
      );
    }
  });
});

describe('2. Complex schedule combinations & historical faculty/venue effectiveFrom boundaries', () => {
  beforeEach(() => {
    seedRichTwoSemesterDb();
  });

  it('resolves primary and per-occurrence faculty/venue accurately across effectiveFrom before, on, and after today', async () => {
    // Before 2026-10-01 -> Dr. Sharma / Room 101
    const snapBefore = await loadSnapshot({ today: '2026-09-30', from: '2026-09-24', to: '2026-10-08' });
    expect(snapBefore.courseById.get(1).faculty).toBe('Dr. Sharma');
    expect(snapBefore.courseById.get(1).venue).toBe('Room 101');

    // Exactly ON 2026-10-01 (ISO timestamp '2026-10-01T00:00:00Z' and date '2026-10-01') -> Dr. Nair / Auditorium
    const snapOn = await loadSnapshot({ today: '2026-10-01', from: '2026-09-24', to: '2026-10-08' });
    expect(snapOn.courseById.get(1).faculty).toBe('Dr. Nair');
    expect(snapOn.courseById.get(1).venue).toBe('Auditorium');

    // After 2026-12-01 -> Ms. Verma / Seminar Hall
    const snapAfter = await loadSnapshot({ today: '2026-12-01', from: '2026-12-01', to: '2026-12-10' });
    expect(snapAfter.courseById.get(1).faculty).toBe('Ms. Verma');
    expect(snapAfter.courseById.get(1).venue).toBe('Seminar Hall');

    // Verify per-occurrence historical resolution across the boundary inside a single window
    const occBefore = snapOn.occurrences.find((o: any) => o.id === 'rec_1_2026-09-24');
    const occOn = snapOn.occurrences.find((o: any) => o.id === 'rec_1_2026-10-01');
    expect(occBefore.facultyName).toBe('Dr. Sharma');
    expect(occBefore.venueName).toBe('Room 101');
    expect(occOn.facultyName).toBe('Dr. Nair');
    expect(occOn.venueName).toBe('Auditorium');

    // Verify exact match with CourseListService.getCourses() for real today
    const snapNow = await loadSnapshot();
    const courseList = await CourseListService.getCourses();
    const byId = new Map<number, any>(courseList.map((c: any) => [c.id, c]));
    for (const course of snapNow.courses) {
      const ref = byId.get(course.id);
      expect(course.faculty).toBe(ref.primaryFacultyName);
      expect(course.venue).toBe(ref.primaryVenueName);
    }
  });

  it('matches CalendarService.getEffectiveSchedule and preserves dropReason, original, unsure, follow-days, holidays, moves, and extras', async () => {
    const from = '2026-09-28';
    const to = '2026-10-18';
    const snap = await loadSnapshot({ today: TODAY, from, to });
    const effective = (await CalendarService.getEffectiveSchedule(from, to))
      .filter((o: any) => snap.courseById.has(o.workspaceId));

    const nonCancelled = snap.occurrences.filter((o: any) => !o.cancelled);
    expect(nonCancelled.length).toBe(effective.length);
    for (let i = 0; i < effective.length; i++) {
      const { status, original, ...rest } = nonCancelled[i];
      expect(rest).toEqual(effective[i]);
    }

    // 1. Same-day move: keeps original times and overrides venue/faculty
    const movedSameDay = snap.occurrences.find((o: any) => o.id === 'rec_3_2026-10-01');
    expect(movedSameDay.original).toEqual({ startTime: '11:00', endTime: '12:00' });
    expect(movedSameDay.startTime).toBe('15:00');
    expect(movedSameDay.endTime).toBe('16:00');
    expect(movedSameDay.venueName).toBe('Seminar Hall');
    expect(movedSameDay.facultyName).toBe('Dr. Rao');

    // 2. Cross-day move: ghost on original day + live row on target day with movedFromDate & original
    const movedOffGhost = snap.occurrences.find((o: any) => o.id === 'rec_2_2026-10-02' && o.date === '2026-10-02');
    expect(movedOffGhost.cancelled).toBe(true);
    expect(movedOffGhost.dropReason).toBe('Moved to Sat 3 Oct, 10:00 AM');
    expect(movedOffGhost.status).toBeNull();

    const movedInTarget = snap.occurrences.find((o: any) => o.id === 'rec_2_2026-10-02' && o.date === '2026-10-03');
    expect(movedInTarget.cancelled).toBeUndefined();
    expect(movedInTarget.movedFromDate).toBe('2026-10-02');
    expect(movedInTarget.original).toEqual({ startTime: '14:00', endTime: '16:00' });
    expect(movedInTarget.status).toBe('present');

    // 3. Cancelled classes: with reason vs. without reason
    const cancelledWithReason = snap.occurrences.find((o: any) => o.id === 'rec_4_2026-10-02');
    expect(cancelledWithReason.cancelled).toBe(true);
    expect(cancelledWithReason.dropReason).toBe('Off · Teacher absent');

    const cancelledNoReason = snap.occurrences.find((o: any) => o.id === 'rec_5_2026-10-13');
    expect(cancelledNoReason.cancelled).toBe(true);
    expect(cancelledNoReason.dropReason).toBe('Off · cancelled for the day');

    // 4. Standalone holiday: regular slot dropped with reason+note, extra class suppressed
    const holidayOccs = snap.occurrences.filter((o: any) => o.date === '2026-10-06');
    expect(holidayOccs.every((o: any) => o.cancelled === true)).toBe(true);
    expect(holidayOccs.find((o: any) => o.id === 'rec_5_2026-10-06').dropReason).toBe('Off · Gazetted Holiday · Gandhi Jayanti');
    expect(holidayOccs.find((o: any) => o.id === 'ex_6')).toBeUndefined();

    // 5. Follow-day + linked holiday + extra class surviving follow-day
    const followDayOccs = snap.occurrences.filter((o: any) => o.date === '2026-10-08');
    expect(followDayOccs.filter((o: any) => !o.cancelled && o.followsWeekday === 5).length).toBe(2); // Fri's OS Lab + CN Tutorial
    expect(followDayOccs.find((o: any) => o.id === 'ex_7' && !o.cancelled)).toBeDefined();
    expect(followDayOccs.find((o: any) => o.id === 'rec_1_2026-10-08').dropReason).toBe('Off · day followed Friday (Techfest)');

    const linkedHolidayOccs = snap.occurrences.filter((o: any) => o.date === '2026-10-09');
    expect(linkedHolidayOccs.every((o: any) => o.cancelled === true)).toBe(true);
    expect(linkedHolidayOccs[0].dropReason).toBe('Off · Holiday (timetable ran on Thu 8 Oct)');

    // 6. Unsure flag on borrowed Friday 2026-10-16 (even when querying ONLY 2026-10-16!)
    const unsureFri = snap.occurrences.filter((o: any) => o.date === '2026-10-16' && !o.cancelled);
    expect(unsureFri.length).toBe(2);
    expect(unsureFri.every((o: any) => o.unsure === true)).toBe(true);

    const singleUnsureDay = await loadSnapshot({ today: TODAY, from: '2026-10-16', to: '2026-10-16' });
    expect(singleUnsureDay.occurrences.length).toBe(2);
    expect(singleUnsureDay.occurrences.every((o: any) => o.unsure === true)).toBe(true);
  });
});

describe('3. loadWindow combinatorial matrix (workspaceId, date range shapes, baseSnapshot, query bounds)', () => {
  beforeAll(() => {
    seedRichTwoSemesterDb();
  });

  const dateRanges: Array<{ label: string; from: string; to: string; inverted?: boolean }> = [
    { label: 'narrow 1-day (regular + move + extra)', from: '2026-10-01', to: '2026-10-01' },
    { label: 'narrow 1-day (cross-day move target, source outside range)', from: '2026-10-03', to: '2026-10-03' },
    { label: 'narrow 1-day (standalone holiday)', from: '2026-10-06', to: '2026-10-06' },
    { label: 'narrow 1-day (unsure borrowed day, follow-day outside range)', from: '2026-10-16', to: '2026-10-16' },
    { label: 'narrow 1-day (empty Sunday)', from: '2026-10-04', to: '2026-10-04' },
    { label: 'wide multi-week (semester start through late Oct)', from: '2026-07-20', to: '2026-10-31' },
    { label: 'inverted date range (from > to)', from: '2026-10-15', to: '2026-10-01', inverted: true },
  ];

  const workspaceFilters: Array<{ label: string; workspaceId?: number }> = [
    { label: 'all courses', workspaceId: undefined },
    { label: 'course 1 (Theory+Lab+Tutorial)', workspaceId: 1 },
    { label: 'course 2 (Tutorial+Theory)', workspaceId: 2 },
    { label: 'course 5 (0 components)', workspaceId: 5 },
    { label: 'course 4 (archived semester)', workspaceId: 4 },
    { label: 'course 999 (non-existent)', workspaceId: 999 },
  ];

  it('matches baseline output identically across every (dateRange x workspaceId x baseSnapshot) combination with strict query bounds', async () => {
    const baseSnap = await loadSnapshot({ today: TODAY });

    for (const range of dateRanges) {
      for (const wf of workspaceFilters) {
        const expected = await baselineLoadWindow(range.from, range.to, TODAY, wf.workspaceId);

        // A. Standalone loadWindow (no baseSnapshot)
        sqlLog = [];
        const actualStandalone = await loadWindow(range.from, range.to, TODAY, wf.workspaceId);
        const standaloneQueries = sqlLog.length;
        const standaloneScans = countTableScans(sqlLog);

        expect({ mode: 'standalone', range: range.label, wf: wf.label, actual: actualStandalone }).toEqual({
          mode: 'standalone',
          range: range.label,
          wf: wf.label,
          actual: expected,
        });

        // Strict query upper bounds & zero unrelated table scans
        if (range.inverted) {
          expect(standaloneQueries).toBe(0);
        } else if (wf.workspaceId === 4 || wf.workspaceId === 999) {
          expect(standaloneQueries).toBeLessThanOrEqual(2);
        } else if (wf.workspaceId === 5) {
          expect(standaloneQueries).toBeLessThanOrEqual(3);
        } else {
          expect(standaloneQueries).toBeLessThanOrEqual(11);
        }
        for (const t of UNRELATED_WINDOW_TABLES) {
          expect(standaloneScans[t] ?? 0).toBe(0);
        }

        // B. loadWindow with baseSnapshot
        sqlLog = [];
        const actualWithBase = await loadWindow(range.from, range.to, TODAY, wf.workspaceId, baseSnap);
        const baseQueries = sqlLog.length;
        const baseScans = countTableScans(sqlLog);

        expect({ mode: 'withBase', range: range.label, wf: wf.label, actual: actualWithBase }).toEqual({
          mode: 'withBase',
          range: range.label,
          wf: wf.label,
          actual: expected,
        });

        const insideBase = range.from >= baseSnap.from && range.to <= baseSnap.to;
        if (range.inverted || insideBase || wf.workspaceId === 4 || wf.workspaceId === 5 || wf.workspaceId === 999) {
          expect(baseQueries).toBe(0);
        } else {
          expect(baseQueries).toBeLessThanOrEqual(2);
        }
        for (const t of UNRELATED_WINDOW_TABLES) {
          expect(baseScans[t] ?? 0).toBe(0);
        }
      }
    }
  });

  it('CourseDetail focus sequence executes <= 20 queries total', async () => {
    sqlLog = [];
    const snap = await loadSnapshot({ today: TODAY });
    const from = snap.semester!.startDate!;
    const history = await loadWindow(from, snap.today, snap.today, 1, snap);
    const components = courseComponentsOf(snap, 1);

    expect(sqlLog.length).toBeLessThanOrEqual(20);
    expect(history.length).toBeGreaterThan(0);
    expect(history.every((o: any) => o.workspaceId === 1)).toBe(true);
    expect(components.map((c: any) => c.type)).toEqual(['theory', 'lab', 'tutorial']);
  });
});

describe('4. Today launch scan (0 changes vs. >0 changes, no redundant reload)', () => {
  beforeEach(() => {
    seedRichTwoSemesterDb();
  });

  it('returns unread=null and skips countUnread & snapshot queries when 0 rows change', async () => {
    // Ensure all tasks are far in the future and no notifications are older than 30 days
    device.sqlite.exec(`UPDATE tasks SET due_date = '2099-12-31'`);
    const countSpy = jest.spyOn(NotificationRepository, 'countUnread');

    sqlLog = [];
    const result = await NotificationService.syncOnLaunch(30);
    const scans = countTableScans(sqlLog);

    expect(result).toEqual({ created: 0, deleted: 0, unread: null });
    expect(countSpy).not.toHaveBeenCalled();

    // Must never trigger a snapshot reload (none of the academic tables touched)
    expect(scans.workspaces ?? 0).toBe(0);
    expect(scans.course_components ?? 0).toBe(0);
    expect(scans.attendance ?? 0).toBe(0);
    expect(scans.recurring_schedules ?? 0).toBe(0);
    expect(scans.day_rules ?? 0).toBe(0);
    expect(scans.schedule_exceptions ?? 0).toBe(0);

    countSpy.mockRestore();
  });

  it('creates overdue notifications and refreshes unread count when pending overdue tasks exist', async () => {
    device.sqlite.exec(`
      UPDATE tasks SET due_date = '2099-12-31';
      INSERT INTO tasks (workspace_id, title, type, due_date, priority, status) VALUES
        (1, 'Overdue Pending 1', 'assignment', '2020-01-10', 'high', 'pending'),
        (1, 'Overdue Pending 2', 'lab', '2020-02-15', 'medium', 'pending'),
        (1, 'Overdue Submitted', 'assignment', '2020-01-05', 'low', 'submitted');
    `);
    const countSpy = jest.spyOn(NotificationRepository, 'countUnread');

    sqlLog = [];
    const result = await NotificationService.syncOnLaunch(30);
    const scans = countTableScans(sqlLog);

    // 1 existing unread + 2 newly created overdue notifications = 3
    expect(result).toEqual({ created: 2, deleted: 0, unread: 3 });
    expect(countSpy).toHaveBeenCalledTimes(1);
    expect(scans.workspaces ?? 0).toBe(0);
    expect(scans.recurring_schedules ?? 0).toBe(0);

    countSpy.mockRestore();
  });

  it('prunes expired notifications and refreshes unread count when old rows are deleted', async () => {
    device.sqlite.exec(`
      UPDATE tasks SET due_date = '2099-12-31';
      INSERT INTO notifications (title, message, type, is_read, created_at) VALUES
        ('Ancient alert 1', 'Old', 'info', 0, datetime('now', '-45 days')),
        ('Ancient alert 2', 'Old', 'info', 1, datetime('now', '-60 days'));
    `);
    const countSpy = jest.spyOn(NotificationRepository, 'countUnread');

    sqlLog = [];
    const result = await NotificationService.syncOnLaunch(30);
    const scans = countTableScans(sqlLog);

    // 2 old rows deleted, 1 recent unread notification remains
    expect(result).toEqual({ created: 0, deleted: 2, unread: 1 });
    expect(countSpy).toHaveBeenCalledTimes(1);
    expect(scans.workspaces ?? 0).toBe(0);
    expect(scans.recurring_schedules ?? 0).toBe(0);

    countSpy.mockRestore();
  });

  it('handles simultaneous overdue creation and expired cleanup in one pass', async () => {
    device.sqlite.exec(`
      UPDATE tasks SET due_date = '2099-12-31';
      INSERT INTO tasks (workspace_id, title, type, due_date, priority, status) VALUES
        (1, 'Overdue Exam Prep', 'exam', '2020-03-01', 'high', 'pending');
      INSERT INTO notifications (title, message, type, is_read, created_at) VALUES
        ('Stale alert', 'Old', 'info', 0, datetime('now', '-40 days'));
    `);

    const result = await NotificationService.syncOnLaunch(30);
    // 1 recent unread + 1 created - 1 stale deleted = 2 unread
    expect(result).toEqual({ created: 1, deleted: 1, unread: 2 });
  });
});

describe('5. UniTabBar lightweight suggestion loader across all class states', () => {
  beforeEach(() => {
    seedRichTwoSemesterDb();
  });

  const FORBIDDEN_SUGGESTION_TABLES = [
    'tasks',
    'resources',
    'portal_attendance',
    'notifications',
    'venues',
    'faculty',
    'component_venue_assignments',
    'component_faculty_assignments',
  ] as const;

  const scenarios: Array<{
    label: string;
    date: string;
    nowMin: number;
    expected: { text: string; route: string } | null;
    maxQueries: number;
  }> = [
    {
      label: 'no classes today (Sunday)',
      date: '2026-10-04',
      nowMin: 11 * 60,
      expected: null,
      maxQueries: 6, // skips attendance query when 0 occurrences
    },
    {
      label: 'no classes today (standalone holiday)',
      date: '2026-10-06',
      nowMin: 14 * 60,
      expected: null,
      maxQueries: 6,
    },
    {
      label: 'upcoming class (before first class of the day starts)',
      date: TODAY, // OS Theory starts at 09:00
      nowMin: 8 * 60 + 30,
      expected: null,
      maxQueries: 7,
    },
    {
      label: 'in-progress unmarked class',
      date: TODAY, // OS Theory 09:00-10:00
      nowMin: 9 * 60 + 30,
      expected: { text: 'OS ends in 30 min. Mark attendance?', route: '/attendance/mark' },
      maxQueries: 7,
    },
    {
      label: 'single ended unmarked class',
      date: TODAY, // OS Theory 09:00-10:00 ended; CN moved to 15:00
      nowMin: 10 * 60 + 15,
      expected: { text: 'OS ended at 10:00 AM. Mark it?', route: '/attendance/mark' },
      maxQueries: 7,
    },
    {
      label: 'multiple ended unmarked classes',
      date: TODAY, // OS Theory (09-10) + CN Theory moved (15-16) both unmarked
      nowMin: 16 * 60 + 10,
      expected: { text: "2 classes today aren't marked yet.", route: '/attendance/mark' },
      maxQueries: 7,
    },
    {
      label: 'already-marked in-progress class (moved-in Saturday OS Lab marked present)',
      date: '2026-10-03', // OS Lab 10:00-12:00 marked present
      nowMin: 10 * 60 + 30,
      expected: null,
      maxQueries: 7,
    },
    {
      label: 'already-marked ended class (Saturday OS Lab after end)',
      date: '2026-10-03',
      nowMin: 13 * 60,
      expected: null,
      maxQueries: 7,
    },
    {
      label: 'cancelled class (during cancel-exception slot on Fri 2026-10-02)',
      date: '2026-10-02', // CN Tutorial 10-11 cancelled, OS Lab 14-16 moved to Sat
      nowMin: 10 * 60 + 30,
      expected: null,
      maxQueries: 6,
    },
    {
      label: 'cancelled/moved-off class (after moved-off slot on Fri 2026-10-02)',
      date: '2026-10-02',
      nowMin: 16 * 60 + 30,
      expected: null,
      maxQueries: 6,
    },
    {
      label: 'follow-day in-progress class (Thu 2026-10-08 follows Friday)',
      date: '2026-10-08', // CN Tutorial 10:00-11:00
      nowMin: 10 * 60 + 30,
      expected: { text: 'CN ends in 30 min. Mark attendance?', route: '/attendance/mark' },
      maxQueries: 7,
    },
  ];

  it.each(scenarios)('$label', async ({ date, nowMin, expected, maxQueries }) => {
    const fullSnap = await loadSnapshot({ today: date });
    const fromFull = suggestion(fullSnap, nowMin);

    sqlLog = [];
    const light = await loadTodaySuggestion(date);
    const fromLight = suggestion(light, nowMin);
    const scans = countTableScans(sqlLog);

    expect(fromLight).toEqual(expected);
    expect(fromLight).toEqual(fromFull);
    expect(sqlLog.length).toBeLessThanOrEqual(maxQueries);
    for (const table of FORBIDDEN_SUGGESTION_TABLES) {
      expect(scans[table] ?? 0).toBe(0);
    }
  });

  it('transitions from in-progress unmarked -> already-marked -> null as soon as attendance is recorded', async () => {
    // Before marking: 09:30 on TODAY suggests OS
    const before = suggestion(await loadTodaySuggestion(TODAY), 9 * 60 + 30);
    expect(before).toEqual({ text: 'OS ends in 30 min. Mark attendance?', route: '/attendance/mark' });

    // Mark OS Theory as present
    device.sqlite.exec(`
      INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status)
      VALUES (1, 'rec_1_2026-10-01', 'resolved', '2026-10-01', 'present');
    `);

    sqlLog = [];
    const lightAfter = await loadTodaySuggestion(TODAY);
    expect(sqlLog.length).toBeLessThanOrEqual(7);
    const after = suggestion(lightAfter, 9 * 60 + 30);
    const fullAfter = suggestion(await loadSnapshot({ today: TODAY }), 9 * 60 + 30);

    expect(after).toBeNull();
    expect(after).toEqual(fullAfter);
  });
});
