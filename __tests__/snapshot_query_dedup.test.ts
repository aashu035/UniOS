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

// Thursday 1 Oct 2026
const TODAY = '2026-10-01';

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

function seedDatabase() {
  const s = device.sqlite;
  s.exec(`
    INSERT INTO semesters (id, number, name, start_date, is_active) VALUES
      (1, 5, 'Semester 5', '2026-07-20', 1),
      (2, 4, 'Semester 4', '2026-01-15', 0);

    INSERT INTO faculty (id, name, email) VALUES
      (1, 'Dr. Sharma', 'sharma@uni.edu'),
      (2, 'Prof. Gupta', 'gupta@uni.edu'),
      (3, 'Dr. Rao', 'rao@uni.edu'),
      (4, 'Ms. Verma', 'verma@uni.edu');

    INSERT INTO venues (id, name) VALUES
      (1, 'Room 101'),
      (2, 'Room 204'),
      (3, 'Lab A'),
      (4, 'Seminar Hall');

    INSERT INTO workspaces (id, semester_id, name, short_name, code, credits, color, target_attendance) VALUES
      (1, 1, 'Operating Systems', 'OS', 'CS501', 4, '#8B5CF6', 75),
      (2, 1, 'Computer Networks', 'CN', 'CS502', 3, '#EF4444', 75),
      (3, 1, 'Hardware Workshop', 'HW', 'CS503', 2, '#10B981', 75),
      (4, 2, 'Old Algorithms', 'OA', 'CS401', 4, '#64748B', 75);

    -- Course 1: theory + lab; Course 2: tutorial + theory (tests theory preference over order);
    -- Course 3: lab only (tests fallback to first component); Course 4: inactive semester
    INSERT INTO course_components (id, workspace_id, type, faculty_id, duration_minutes) VALUES
      (1, 1, 'theory', 1, 60),
      (2, 1, 'lab', 2, 120),
      (3, 2, 'tutorial', 3, 60),
      (4, 2, 'theory', 2, 60),
      (5, 3, 'lab', 4, 120),
      (6, 4, 'theory', 1, 60);

    -- Faculty & venue assignments: older, active, and future (> TODAY) to verify priority & effectiveFrom <= today
    INSERT INTO component_faculty_assignments (component_id, faculty_id, effective_from, effective_until) VALUES
      (1, 3, '2026-01-01', '2026-06-30'),
      (1, 1, '2026-07-20T00:00:00Z', NULL),
      (1, 4, '2026-12-01', NULL),
      (2, 2, '2026-07-20', NULL),
      (3, 3, '2026-07-20', NULL),
      (4, 2, '2026-07-20', NULL),
      (5, 4, '2026-07-20', NULL);

    INSERT INTO component_venue_assignments (component_id, venue_id, effective_from, effective_until) VALUES
      (1, 2, '2026-01-01', '2026-06-30'),
      (1, 1, '2026-07-20', NULL),
      (1, 4, '2026-12-01', NULL),
      (2, 3, '2026-07-20', NULL),
      (3, 2, '2026-07-20', NULL),
      (4, 2, '2026-07-20', NULL),
      (5, 3, '2026-07-20', NULL);

    -- Recurring slots:
    -- 1: OS Theory Thu 09:00-10:00
    -- 2: OS Lab Fri 14:00-16:00
    -- 3: CN Theory Thu 11:00-12:00
    -- 4: CN Tutorial Fri 10:00-11:00
    -- 5: HW Lab Tue 13:00-15:00
    -- 6: Old Course Thu 10:00-11:00
    INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES
      (1, 1, 4, '09:00', '10:00'),
      (2, 2, 5, '14:00', '16:00'),
      (3, 4, 4, '11:00', '12:00'),
      (4, 3, 5, '10:00', '11:00'),
      (5, 5, 2, '13:00', '15:00'),
      (6, 6, 4, '10:00', '11:00');

    -- Whole-day rules:
    -- Thu 2026-10-08 follows Friday (with borrowed Fri 2026-10-09 as linked holiday)
    -- Tue 2026-10-06 is a standalone day off (holiday)
    -- Thu 2026-10-15 follows Friday with borrowed Fri 2026-10-16 marked 'unsure'
    INSERT INTO day_rules (id, date, kind, follows_weekday, borrowed_date, borrowed_mode, linked_rule_id, reason, note) VALUES
      (1, '2026-10-08', 'follow', 5, '2026-10-09', 'holiday', NULL, 'Techfest', 'Annual fest'),
      (2, '2026-10-09', 'off', NULL, NULL, NULL, 1, 'Holiday', 'Its timetable ran on Thu 8 Oct'),
      (3, '2026-10-06', 'off', NULL, NULL, NULL, NULL, 'Gazetted Holiday', 'Gandhi Jayanti'),
      (4, '2026-10-15', 'follow', 5, '2026-10-16', 'unsure', NULL, 'Convocation', NULL);

    -- Schedule exceptions:
    -- Same-day move: CN Theory on Thu 2026-10-01 moved from 11:00 to 15:00 in Seminar Hall
    -- Cross-day move: OS Lab on Fri 2026-10-02 moved to Sat 2026-10-03 10:00-12:00
    -- Cancel: CN Tutorial on Fri 2026-10-02 cancelled
    -- Extra: OS Theory extra class on Thu 2026-10-01 16:30-17:30
    INSERT INTO schedule_exceptions (id, component_id, recurring_schedule_id, specific_date, target_date, action, start_time, end_time, venue_override_id, faculty_override_id, reason) VALUES
      (1, 4, 3, '2026-10-01', NULL, 'move', '15:00', '16:00', 4, 3, 'Room clash'),
      (2, 2, 2, '2026-10-02', '2026-10-03', 'move', '10:00', '12:00', NULL, NULL, 'Lab shift'),
      (3, 3, 4, '2026-10-02', NULL, 'cancel', NULL, NULL, NULL, NULL, 'Teacher absent'),
      (4, 1, NULL, '2026-10-01', NULL, 'extra', '16:30', '17:30', 4, NULL, 'Revision');

    -- Attendance marks
    INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status) VALUES
      (1, 'rec_1_2026-09-24', 'resolved', '2026-09-24', 'present'),
      (1, 'rec_1_2026-09-17', 'resolved', '2026-09-17', 'absent'),
      (2, 'rec_2_2026-09-25', 'resolved', '2026-09-25', 'present'),
      (2, 'rec_2_2026-10-02', 'resolved', '2026-10-03', 'present'),
      (4, 'rec_3_2026-09-24', 'resolved', '2026-09-24', 'exempt'),
      (1, 'ex_4', 'resolved', '2026-10-01', 'present');

    -- Tasks, resources, portal attendance, notifications
    INSERT INTO tasks (workspace_id, title, type, due_date, priority, status) VALUES
      (1, 'OS Lab Report', 'lab', '2026-10-05', 'high', 'pending'),
      (4, 'Old Sem Task', 'assignment', '2026-10-02', 'low', 'pending'),
      (NULL, 'Library return', 'assignment', '2026-10-06', 'medium', 'pending');

    INSERT INTO resources (workspace_id, title, type, uri, created_at) VALUES
      (1, 'OS Notes Ch1', 'pdf', 'os_ch1.pdf', '2026-09-20T10:00:00Z'),
      (4, 'Old Notes', 'pdf', 'old.pdf', '2026-02-10T10:00:00Z');

    INSERT INTO portal_attendance (workspace_id, portal_total, portal_present, portal_percent, checked_date) VALUES
      (1, 20, 16, 80, '2026-09-28');

    INSERT INTO notifications (title, message, type, is_read, created_at) VALUES
      ('Recent alert', 'Check timetable', 'info', 0, datetime('now'));
  `);
}

beforeAll(() => {
  seedDatabase();
});

describe('snapshot query deduplication and regression guards', () => {
  it('loadSnapshot executes <= 15 queries with zero repeated table scans', async () => {
    sqlLog = [];
    const snap = await loadSnapshot({ today: TODAY });

    expect(sqlLog.length).toBeLessThanOrEqual(15);

    const scans = countTableScans(sqlLog);
    for (const table of [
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
    ]) {
      expect({ table, count: scans[table] ?? 0 }).toEqual({ table, count: expect.any(Number) });
      expect(scans[table] ?? 0).toBeLessThanOrEqual(1);
    }

    // Verify expected domain data
    expect(snap.courses.map((c: any) => c.id)).toEqual([1, 2, 3]);
    expect(snap.courseById.get(1).faculty).toBe('Dr. Sharma');
    expect(snap.courseById.get(1).venue).toBe('Room 101');
    expect(snap.courseById.get(2).faculty).toBe('Prof. Gupta'); // theory preferred over tutorial
    expect(snap.courseById.get(2).venue).toBe('Room 204');
    expect(snap.courseById.get(3).faculty).toBe('Ms. Verma'); // lab fallback when no theory
    expect(snap.courseById.get(3).venue).toBe('Lab A');
  });

  it('primary faculty and venue match CourseListService.getCourses() priority rules', async () => {
    // Compare using real today so both CourseListService (which uses new Date()) and loadSnapshot agree
    const snap = await loadSnapshot();
    const courseList = await CourseListService.getCourses();
    const byId = new Map<number, any>(courseList.map((c: any) => [c.id, c]));

    for (const course of snap.courses) {
      const ref = byId.get(course.id);
      expect(course.faculty).toBe(ref.primaryFacultyName);
      expect(course.venue).toBe(ref.primaryVenueName);
    }
  });

  it('CalendarService.getEffectiveSchedule and loadSnapshot agree on all effective occurrences', async () => {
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

    // Check specific edge cases: moved original, cross-day move dropReason, follow day, holiday, unsure
    const movedSameDay = snap.occurrences.find((o: any) => o.id === 'rec_3_2026-10-01');
    expect(movedSameDay.original).toEqual({ startTime: '11:00', endTime: '12:00' });
    expect(movedSameDay.venueName).toBe('Seminar Hall');
    expect(movedSameDay.facultyName).toBe('Dr. Rao');

    const movedOffGhost = snap.occurrences.find((o: any) => o.id === 'rec_2_2026-10-02' && o.date === '2026-10-02');
    expect(movedOffGhost.cancelled).toBe(true);
    expect(movedOffGhost.dropReason).toBe('Moved to Sat 3 Oct, 10:00 AM');
    expect(movedOffGhost.status).toBeNull();

    const movedInTarget = snap.occurrences.find((o: any) => o.id === 'rec_2_2026-10-02' && o.date === '2026-10-03');
    expect(movedInTarget.cancelled).toBeUndefined();
    expect(movedInTarget.status).toBe('present');
    expect(movedInTarget.movedFromDate).toBe('2026-10-02');

    const unsureFri = snap.occurrences.filter((o: any) => o.date === '2026-10-16' && !o.cancelled);
    expect(unsureFri.length).toBeGreaterThan(0);
    expect(unsureFri.every((o: any) => o.unsure === true)).toBe(true);

    const cancelledFri = snap.occurrences.find((o: any) => o.id === 'rec_4_2026-10-02');
    expect(cancelledFri.cancelled).toBe(true);
    expect(cancelledFri.dropReason).toBe('Off · Teacher absent');
  });

  it('loadWindow matches loadSnapshot occurrences (full and single-course) without reading unrelated tables', async () => {
    const from = '2026-07-20';
    const to = '2026-10-18';
    const expectedFull = (await loadSnapshot({ today: TODAY, from, to })).occurrences;

    // 1. Standalone full loadWindow
    sqlLog = [];
    const windowFull = await loadWindow(from, to, TODAY);
    const fullScans = countTableScans(sqlLog);
    expect(windowFull).toEqual(expectedFull);
    expect(fullScans.tasks ?? 0).toBe(0);
    expect(fullScans.resources ?? 0).toBe(0);
    expect(fullScans.portal_attendance ?? 0).toBe(0);
    expect(fullScans.notifications ?? 0).toBe(0);

    // 2. Standalone single-course loadWindow
    sqlLog = [];
    const windowCourse1 = await loadWindow(from, to, TODAY, 1);
    const singleScans = countTableScans(sqlLog);
    expect(windowCourse1).toEqual(expectedFull.filter((o: any) => o.workspaceId === 1));
    expect(singleScans.tasks ?? 0).toBe(0);
    expect(singleScans.resources ?? 0).toBe(0);
    expect(singleScans.portal_attendance ?? 0).toBe(0);
    expect(singleScans.notifications ?? 0).toBe(0);

    // 3. Single-course loadWindow with baseSnapshot (extended range -> 2 queries)
    const baseSnap = await loadSnapshot({ today: TODAY });
    sqlLog = [];
    const windowWithBase = await loadWindow(from, TODAY, TODAY, 1, baseSnap);
    expect(sqlLog.length).toBeLessThanOrEqual(2);
    expect(windowWithBase).toEqual(
      (await loadSnapshot({ today: TODAY, from, to: TODAY })).occurrences.filter((o: any) => o.workspaceId === 1)
    );

    // 4. Single-course loadWindow within baseSnapshot range -> 0 queries
    sqlLog = [];
    const windowInsideBase = await loadWindow(TODAY, TODAY, TODAY, 1, baseSnap);
    expect(sqlLog.length).toBe(0);
    expect(windowInsideBase).toEqual(
      baseSnap.occurrences.filter((o: any) => o.date === TODAY && o.workspaceId === 1)
    );
  });

  it('CourseDetail focus sequence executes <= 20 queries and courseComponentsOf matches CourseOverviewService', async () => {
    const courseId = 1;
    sqlLog = [];
    const snap = await loadSnapshot({ today: TODAY });
    const from = snap.semester!.startDate!;
    const history = await loadWindow(from, snap.today, snap.today, courseId, snap);
    const components = courseComponentsOf(snap, courseId);
    const focusQueries = sqlLog.length;

    expect(focusQueries).toBeLessThanOrEqual(20);
    expect(history.every((o: any) => o.workspaceId === courseId)).toBe(true);

    // Verify exact equivalence with CourseOverviewService.getCourseDetail
    const snapRealToday = await loadSnapshot();
    const fromSnap = courseComponentsOf(snapRealToday, courseId);
    const fromOverview = await CourseOverviewService.getCourseDetail(courseId);
    expect(fromSnap).toEqual(
      fromOverview.components.map((c: any) => ({
        id: c.id,
        type: c.type,
        durationMinutes: c.durationMinutes,
        activeFaculty: c.activeFaculty,
        activeVenue: c.activeVenue,
        schedules: c.schedules,
      }))
    );
  });

  it('loadTodaySuggestion produces identical suggestion() output to loadSnapshot with <= 7 queries', async () => {
    const testCases: Array<{ date: string; nowMin: number; label: string }> = [
      { date: TODAY, nowMin: 9 * 60 + 30, label: 'live unmarked class' },
      { date: TODAY, nowMin: 10 * 60 + 15, label: 'single ended unmarked class' },
      { date: TODAY, nowMin: 16 * 60 + 10, label: 'multiple ended unmarked classes' },
      { date: TODAY, nowMin: 17 * 60 + 0, label: 'live marked extra class' },
      { date: '2026-10-06', nowMin: 14 * 60, label: 'day off (holiday)' },
      { date: '2026-10-08', nowMin: 10 * 60 + 30, label: 'follow day live class' },
      { date: '2026-10-03', nowMin: 10 * 60 + 30, label: 'moved-in marked class on Saturday' },
    ];

    for (const tc of testCases) {
      const fullSnap = await loadSnapshot({ today: tc.date });
      const expected = suggestion(fullSnap, tc.nowMin);

      sqlLog = [];
      const light = await loadTodaySuggestion(tc.date);
      const actual = suggestion(light, tc.nowMin);
      const scans = countTableScans(sqlLog);

      expect({ label: tc.label, actual }).toEqual({ label: tc.label, actual: expected });
      expect(sqlLog.length).toBeLessThanOrEqual(7);
      expect(scans.tasks ?? 0).toBe(0);
      expect(scans.resources ?? 0).toBe(0);
      expect(scans.portal_attendance ?? 0).toBe(0);
      expect(scans.notifications ?? 0).toBe(0);
      expect(scans.venues ?? 0).toBe(0);
      expect(scans.faculty ?? 0).toBe(0);
      expect(scans.component_venue_assignments ?? 0).toBe(0);
      expect(scans.component_faculty_assignments ?? 0).toBe(0);
    }
  });

  it('NotificationService.onLaunchScan and cleanup report zero writes when nothing is overdue or expired', async () => {
    // Make sure no tasks are due on or before real today
    device.sqlite.exec(`UPDATE tasks SET due_date = '2099-12-31'`);
    const created = await NotificationService.onLaunchScan();
    const deleted = await NotificationService.cleanup(30);
    expect(created).toBe(0);
    expect(deleted).toEqual([]);
  });
});
