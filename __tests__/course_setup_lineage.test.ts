import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../core/db/schema';

// Setup in-memory SQLite database with Drizzle ORM
const sqlite = new Database(':memory:');
sqlite.pragma('foreign_keys = ON');

sqlite.exec(`
  CREATE TABLE semesters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    number INTEGER NOT NULL,
    name TEXT,
    type TEXT DEFAULT 'odd',
    start_date TEXT,
    end_date TEXT,
    is_active INTEGER DEFAULT 0,
    sgpa REAL
  );
  CREATE TABLE venues (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    building TEXT,
    floor TEXT,
    map_link TEXT
  );
  CREATE TABLE faculty (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT,
    phone TEXT,
    department TEXT,
    cabin TEXT,
    office_hours TEXT,
    photo_uri TEXT,
    notes TEXT
  );
  CREATE TABLE workspaces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    semester_id INTEGER,
    name TEXT NOT NULL,
    short_name TEXT,
    code TEXT,
    credits INTEGER DEFAULT 3,
    default_faculty_id INTEGER,
    color TEXT DEFAULT '#6C5CE7',
    icon TEXT DEFAULT 'book',
    target_attendance REAL DEFAULT 75.0,
    notes TEXT,
    needs_review INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (CURRENT_TIMESTAMP),
    FOREIGN KEY (semester_id) REFERENCES semesters(id),
    FOREIGN KEY (default_faculty_id) REFERENCES faculty(id)
  );
  CREATE TABLE course_components (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id INTEGER NOT NULL,
    type TEXT NOT NULL,
    faculty_id INTEGER,
    duration_minutes INTEGER NOT NULL,
    assessment_allocation INTEGER,
    created_at TEXT DEFAULT (CURRENT_TIMESTAMP),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (faculty_id) REFERENCES faculty(id)
  );
  CREATE TABLE component_venue_assignments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    component_id INTEGER NOT NULL,
    venue_id INTEGER NOT NULL,
    effective_from TEXT NOT NULL,
    effective_until TEXT,
    FOREIGN KEY (component_id) REFERENCES course_components(id) ON DELETE CASCADE,
    FOREIGN KEY (venue_id) REFERENCES venues(id)
  );
  CREATE TABLE component_faculty_assignments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    component_id INTEGER NOT NULL,
    faculty_id INTEGER NOT NULL,
    effective_from TEXT NOT NULL,
    effective_until TEXT,
    FOREIGN KEY (component_id) REFERENCES course_components(id) ON DELETE CASCADE,
    FOREIGN KEY (faculty_id) REFERENCES faculty(id)
  );
  CREATE TABLE recurring_schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    component_id INTEGER NOT NULL,
    day_of_week INTEGER NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    venue_override_id INTEGER,
    effective_start_date TEXT,
    effective_end_date TEXT,
    FOREIGN KEY (component_id) REFERENCES course_components(id) ON DELETE CASCADE,
    FOREIGN KEY (venue_override_id) REFERENCES venues(id)
  );
  CREATE TABLE schedule_exceptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    component_id INTEGER NOT NULL,
    recurring_schedule_id INTEGER,
    specific_date TEXT NOT NULL,
    action TEXT NOT NULL,
    start_time TEXT,
    end_time TEXT,
    venue_override_id INTEGER,
    faculty_override_id INTEGER,
    target_date TEXT,
    reason TEXT,
    created_at TEXT,
    FOREIGN KEY (component_id) REFERENCES course_components(id) ON DELETE CASCADE,
    FOREIGN KEY (recurring_schedule_id) REFERENCES recurring_schedules(id) ON DELETE CASCADE,
    FOREIGN KEY (venue_override_id) REFERENCES venues(id),
    FOREIGN KEY (faculty_override_id) REFERENCES faculty(id)
  );

  CREATE TABLE day_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, kind TEXT NOT NULL, follows_weekday INTEGER,
    borrowed_date TEXT, borrowed_mode TEXT, linked_rule_id INTEGER, reason TEXT, note TEXT, source TEXT DEFAULT 'you', created_at TEXT
  );
  CREATE TABLE calendar_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id INTEGER,
    title TEXT,
    description TEXT,
    day_of_week INTEGER,
    specific_date TEXT,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    type TEXT DEFAULT 'lecture',
    venue_override_id INTEGER,
    location TEXT,
    recurrence_group_id TEXT,
    end_date TEXT,
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (venue_override_id) REFERENCES venues(id)
  );
  CREATE TABLE attendance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    component_id INTEGER NOT NULL,
    occurrence_id TEXT NOT NULL,
    date TEXT NOT NULL,
    source TEXT DEFAULT 'local',
    status TEXT NOT NULL,
    marked_at TEXT DEFAULT (CURRENT_TIMESTAMP),
    identity_status TEXT DEFAULT 'pending',
    identity_synced_at TEXT,
    notes TEXT,
    FOREIGN KEY (component_id) REFERENCES course_components(id) ON DELETE CASCADE,
    UNIQUE(occurrence_id)
  );
`);

const testDb = drizzle(sqlite, { schema });
// Real transactions: better-sqlite3 runs drizzle's transaction() with the synchronous
// callbacks that atomic() requires, so a missing rollback would fail these tests.

jest.mock('../core/db/client', () => ({
  db: testDb,
  expoDb: {
    execSync: (sql: string) => sqlite.exec(sql),
    getFirstSync: (sql: string) => sqlite.prepare(sql).get(),
    getAllAsync: async (sql: string) => sqlite.prepare(sql).all(),
  },
}));

import { db } from '../core/db/client';
import { eq } from 'drizzle-orm';
import { workspaces, courseComponents, componentFacultyAssignments, componentVenueAssignments } from '../domains/workspace/model';
import { recurringSchedules } from '../domains/calendar/model';
import { WorkspaceRepository } from '../domains/workspace/repository';
import { CourseOverviewService } from '../domains/workspace/CourseOverviewService';
import { semesters } from '../domains/semester/model';
import { faculty } from '../domains/faculty/model';
import { venues } from '../domains/venue/model';
import { attendance } from '../domains/attendance/model';
import { AttendanceRepository } from '../domains/attendance/repository';
import { getLocalDateString } from '../core/utils/date';

describe('Course Setup Lineage', () => {
  let activeSemesterId: number;

  beforeEach(async () => {
    // Clean slate
    await db.delete(attendance);
    await db.delete(recurringSchedules);
    await db.delete(componentFacultyAssignments);
    await db.delete(componentVenueAssignments);
    await db.delete(courseComponents);
    await db.delete(workspaces);
    await db.delete(faculty);
    await db.delete(venues);
    await db.delete(semesters);

    const [sem] = await db.insert(semesters).values({
      number: 1,
      type: 'Fall',
      isActive: true,
      startDate: '2025-01-01',
      endDate: '2025-06-01'
    }).returning();
    activeSemesterId = sem.id;
  });

  it('preserves and exposes Theory + Lab entities exactly as provisioned', async () => {
    // 1. Provision via buildCompleteWorkspace (Course Setup Wizard Simulator)
    const newCourse = await WorkspaceRepository.buildCompleteWorkspace({
      name: 'Lineage Course',
      code: 'LIN-101',
      credits: 4,
      components: [
        {
          type: 'theory',
          durationMinutes: 60,
          facultyName: 'Dr. Theory',
          venueName: 'Theory Hall',
          sessions: [
            { dayOfWeek: 1, startTime: '09:00', endTime: '10:00' },
            { dayOfWeek: 3, startTime: '09:00', endTime: '10:00' }
          ]
        },
        {
          type: 'lab',
          durationMinutes: 120,
          facultyName: 'Prof. Lab',
          venueName: 'Lab 101',
          sessions: [
            { dayOfWeek: 5, startTime: '14:00', endTime: '16:00' }
          ]
        }
      ]
    });

    // 2. Add Target Attendance
    await WorkspaceRepository.updateCourseIdentity(newCourse.id, { targetAttendance: 75 });

    // 3. Mark Attendance
    const today = getLocalDateString(new Date());
    
    // We need component IDs to explicitly mark
    const comps = await db.select().from(courseComponents).where(eq(courseComponents.workspaceId, newCourse.id)).all();
    const theoryId = comps.find(c => c.type === 'theory')!.id;
    const labId = comps.find(c => c.type === 'lab')!.id;

    // Theory: 1 present, 1 absent
    await db.insert(attendance).values({ occurrenceId: 'theory_occ_1', identityStatus: 'resolved', componentId: theoryId, date: '2025-01-01', status: 'present' });
    await db.insert(attendance).values({ occurrenceId: 'theory_occ_2', identityStatus: 'resolved', componentId: theoryId, date: '2025-01-08', status: 'absent' });

    // Lab: 1 present
    await db.insert(attendance).values({ occurrenceId: 'lab_occ_1', identityStatus: 'resolved', componentId: labId, date: '2025-01-05', status: 'present' });

    // 4. Extract Canonical View Model
    const viewData = await CourseOverviewService.getCourseDetail(newCourse.id);
    expect(viewData).not.toBeNull();

    // Verify Identity
    expect(viewData!.course.name).toBe('Lineage Course');
    expect(viewData!.course.code).toBe('LIN-101');
    expect(viewData!.course.targetAttendance).toBe(75);

    // Verify Hierarchy
    expect(viewData!.components.length).toBe(2);

    const theoryComp = viewData!.components.find((c: any) => c.type === 'theory')!;
    const labComp = viewData!.components.find((c: any) => c.type === 'lab')!;

    // Theory assertions
    expect(theoryComp.activeFaculty?.name).toBe('Dr. Theory');
    expect(theoryComp.activeVenue?.name).toBe('Theory Hall');
    expect(theoryComp.schedules.length).toBe(2);
    expect(theoryComp.attendance.present).toBe(1);
    expect(theoryComp.attendance.present + theoryComp.attendance.absent + theoryComp.attendance.exempt).toBe(2);
    expect(theoryComp.attendance.actualPercentage).toBe(50); // 1/2

    // Lab assertions
    expect(labComp.activeFaculty?.name).toBe('Prof. Lab');
    expect(labComp.activeVenue?.name).toBe('Lab 101');
    expect(labComp.schedules.length).toBe(1);
    expect(labComp.attendance.present).toBe(1);
    expect(labComp.attendance.present + labComp.attendance.absent + labComp.attendance.exempt).toBe(1);
    expect(labComp.attendance.actualPercentage).toBe(100); // 1/1
  });

  it('exposes explicit nulls and empty arrays for empty states without manufacturing defaults', async () => {
    // 1. Provision via buildCompleteWorkspace with MINIMAL config
    const newCourse = await WorkspaceRepository.buildCompleteWorkspace({
      name: 'Empty Course',
      code: 'EMP-101',
      components: [
        {
          type: 'theory',
          durationMinutes: 60,
          facultyName: '',
          venueName: '',
          sessions: []
        }
      ]
    });

    const viewData = await CourseOverviewService.getCourseDetail(newCourse.id);
    
    // Verify Identity
    expect(viewData!.course.name).toBe('Empty Course');

    const comp = viewData!.components[0];
    
    // Verify pure empty state
    expect(comp.activeFaculty).toBeNull();
    expect(comp.activeVenue).toBeNull();
    expect(comp.schedules).toEqual([]);
    expect(comp.attendance.actualPercentage).toBeNull(); // no data: never a manufactured 75 or 0
    expect([comp.attendance.present, comp.attendance.absent, comp.attendance.exempt]).toEqual([0, 0, 0]);
  });

  it('allows Theory + Lab + Tutorial together with flexible non-hour slot durations', async () => {
    const ws = await WorkspaceRepository.buildCompleteWorkspace({
      name: 'Operating Systems',
      code: 'CS-301',
      credits: 4,
      components: [
        {
          type: 'theory',
          durationMinutes: 50,
          sessions: [
            { dayOfWeek: 1, startTime: '09:30', endTime: '10:20' },
            { dayOfWeek: 3, startTime: '09:30', endTime: '10:20' },
          ],
        },
        {
          type: 'lab',
          durationMinutes: 120,
          sessions: [{ dayOfWeek: 4, startTime: '14:15', endTime: '16:15' }],
        },
        {
          type: 'tutorial',
          durationMinutes: 50,
          sessions: [{ dayOfWeek: 5, startTime: '11:00', endTime: '11:50' }],
        },
      ],
    });

    const viewData = await CourseOverviewService.getCourseDetail(ws.id);
    expect(viewData).not.toBeNull();
    expect(viewData!.components.map((c) => c.type).sort()).toEqual(['lab', 'theory', 'tutorial']);
    expect(viewData!.components.find((c) => c.type === 'theory')!.schedules).toHaveLength(2);
    expect(viewData!.components.find((c) => c.type === 'lab')!.schedules[0]).toMatchObject({
      dayOfWeek: 4,
      startTime: '14:15',
      endTime: '16:15',
    });
    expect(viewData!.components.find((c) => c.type === 'tutorial')!.schedules[0]).toMatchObject({
      dayOfWeek: 5,
      startTime: '11:00',
      endTime: '11:50',
    });
  });

  it('rejects invalid HH:MM times and startTime >= endTime before writing to SQLite', async () => {
    await expect(
      WorkspaceRepository.buildCompleteWorkspace({
        name: 'Bad Time Course',
        components: [
          {
            type: 'theory',
            durationMinutes: 50,
            sessions: [{ dayOfWeek: 1, startTime: '25:00', endTime: '26:00' }],
          },
        ],
      }),
    ).rejects.toThrow(/Invalid start time/);

    const ws = await WorkspaceRepository.buildCompleteWorkspace({
      name: 'Valid Course',
      components: [{ type: 'theory', durationMinutes: 60, sessions: [{ dayOfWeek: 1, startTime: '09:00', endTime: '10:00' }] }],
    });

    await expect(
      WorkspaceRepository.updateCourseSchedule(ws.id, [
        { type: 'theory', sessions: [{ dayOfWeek: 1, startTime: '10:00', endTime: '10:00' }] },
      ]),
    ).rejects.toThrow(/Invalid session time/);

    await expect(
      WorkspaceRepository.updateCourseSchedule(ws.id, [
        { type: 'theory', sessions: [{ dayOfWeek: 1, startTime: '9:30', endTime: '10:20' }] },
      ]),
    ).rejects.toThrow(/Invalid start time/);
  });

  it('preserves unchanged slot IDs, deletes unmarked slots without reusing IDs, and excludes ended slots from overview & clashes', async () => {
    const { weeklySlots } = require('../domains/academic/weekSlots');
    const { findClashes } = require('../domains/academic/setup');

    const wsA = await WorkspaceRepository.buildCompleteWorkspace({
      name: 'Operating Systems',
      components: [
        {
          type: 'theory',
          durationMinutes: 50,
          sessions: [
            { dayOfWeek: 1, startTime: '09:30', endTime: '10:20' },
            { dayOfWeek: 3, startTime: '09:30', endTime: '10:20' },
          ],
        },
        {
          type: 'lab',
          durationMinutes: 120,
          sessions: [{ dayOfWeek: 4, startTime: '14:15', endTime: '16:15' }],
        },
      ],
    });
    const wsB = await WorkspaceRepository.buildCompleteWorkspace({
      name: 'Computer Networks',
      components: [
        {
          type: 'lab',
          durationMinutes: 120,
          sessions: [{ dayOfWeek: 4, startTime: '14:15', endTime: '16:15' }],
        },
        {
          type: 'theory',
          durationMinutes: 60,
          sessions: [],
        },
      ],
    });

    const beforeDetail = await CourseOverviewService.getCourseDetail(wsA.id);
    const monSlot = beforeDetail!.components.find((c) => c.type === 'theory')!.schedules.find((s) => s.dayOfWeek === 1)!;
    const wedSlot = beforeDetail!.components.find((c) => c.type === 'theory')!.schedules.find((s) => s.dayOfWeek === 3)!;
    const labComp = beforeDetail!.components.find((c) => c.type === 'lab')!;
    const labSlot = labComp.schedules[0];

    // Mark past attendance on labSlot so removing it end-dates it instead of deleting it
    const today = getLocalDateString(new Date());
    await db.insert(attendance).values({
      occurrenceId: `rec_${labSlot.id}_2025-01-09`,
      identityStatus: 'resolved',
      componentId: labComp.id,
      date: '2025-01-09',
      status: 'present',
    });

    // Keep Mon unchanged, replace Wed (unmarked) with Fri 11:00–11:50, remove Lab, add Tutorial
    await WorkspaceRepository.updateCourseSchedule(
      wsA.id,
      [
        {
          type: 'theory',
          durationMinutes: 50,
          sessions: [
            { id: monSlot.id, dayOfWeek: 1, startTime: '09:30', endTime: '10:20' },
            { dayOfWeek: 5, startTime: '11:00', endTime: '11:50' },
          ],
        },
        {
          type: 'tutorial',
          durationMinutes: 50,
          sessions: [{ dayOfWeek: 2, startTime: '10:30', endTime: '11:20' }],
        },
      ],
      { today },
    );

    const afterDetail = await CourseOverviewService.getCourseDetail(wsA.id);
    const afterTheory = afterDetail!.components.find((c) => c.type === 'theory')!;
    const afterMon = afterTheory.schedules.find((s) => s.dayOfWeek === 1)!;
    const afterFri = afterTheory.schedules.find((s) => s.dayOfWeek === 5)!;
    expect(afterMon.id).toBe(monSlot.id); // unchanged slot keeps its exact ID
    expect(afterFri.id).not.toBe(wedSlot.id); // deleted unmarked slot ID is never reused

    // Lab component row still exists (had attendance) but its ended slot is excluded from active schedules
    const afterLab = afterDetail!.components.find((c) => c.type === 'lab')!;
    expect(afterLab.schedules).toEqual([]);
    expect(afterLab.attendance.present).toBe(1);

    // Tutorial was added
    const afterTut = afterDetail!.components.find((c) => c.type === 'tutorial')!;
    expect(afterTut.schedules).toHaveLength(1);

    // Ended Lab slot on wsA must NOT trigger a clash when checking wsB's Thu 14:15–16:15 slot
    const takenForB = await weeklySlots(wsB.id, today);
    const clashesForB = findClashes([{ dayOfWeek: 4, startTime: '14:15', endTime: '16:15' }], takenForB);
    expect(clashesForB).toEqual([]);
  });
});
