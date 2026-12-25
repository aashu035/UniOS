import { db } from '../../core/db/client';
import { atomic } from '../../core/db/atomic';
import { addDays } from '../academic/logic';
import { workspaces, workspaceTimeline } from './model';
import { eq, desc, sql, like, inArray, count } from 'drizzle-orm';
import { getLocalDateString } from '../../core/utils/date';
import { faculty } from '../faculty/model';
import { venues } from '../venue/model';
import { semesters } from '../semester/model';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_PART_TYPES = new Set(['theory', 'lab', 'tutorial']);
const DEFAULT_DURATION: Record<'theory' | 'lab' | 'tutorial', number> = {
  theory: 60,
  lab: 120,
  tutorial: 60,
};

export type ScheduleSlotInput = {
  id?: number;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
};

export type ScheduleComponentInput = {
  type: 'theory' | 'lab' | 'tutorial';
  durationMinutes?: number;
  sessions: ScheduleSlotInput[];
};

function validateSlot(slot: ScheduleSlotInput) {
  if (!Number.isInteger(slot.dayOfWeek) || slot.dayOfWeek < 0 || slot.dayOfWeek > 6) {
    throw new Error(`Invalid day of week: ${slot.dayOfWeek}`);
  }
  if (typeof slot.startTime !== 'string' || !HHMM.test(slot.startTime)) {
    throw new Error(`Invalid start time: ${slot.startTime}`);
  }
  if (typeof slot.endTime !== 'string' || !HHMM.test(slot.endTime)) {
    throw new Error(`Invalid end time: ${slot.endTime}`);
  }
  if (slot.startTime >= slot.endTime) {
    throw new Error(`Invalid session time: ${slot.startTime} >= ${slot.endTime}`);
  }
}

function slotDurationMinutes(slot: ScheduleSlotInput): number {
  const [sh, sm] = slot.startTime.split(':').map(Number);
  const [eh, em] = slot.endTime.split(':').map(Number);
  return (eh * 60 + em) - (sh * 60 + sm);
}

export class WorkspaceRepository {
  static async getAllWorkspaces() {
    return await db.select({
      id: workspaces.id,
      name: workspaces.name,
      code: workspaces.code,
      color: workspaces.color,
      credits: workspaces.credits,
      targetAttendance: workspaces.targetAttendance,
    }).from(workspaces);
  }

  static async deleteWorkspace(workspaceId: number) {
    const { ResourceRepository } = require('../resource/repository');
    // Fetch resources before deleting the workspace
    const resources = await ResourceRepository.getResourcesForWorkspace(workspaceId);

    // Delete workspace from DB. SQLite PRAGMA foreign_keys = ON handles cascading deletes
    // for tasks, resources, attendance, calendar events, and timeline.
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));

    // Files are removed after their rows, and only when no other course still uses them.
    for (const res of resources) await ResourceRepository.removeFileIfUnused(res.uri);
  }

  // --- ENTITY RESOLUTION ---
  
  /**
   * The id of the teacher or room called `rawName`, created if new. Case and
   * repeated spaces don't matter ("dr.  RD" is "Dr. RD"). If an old backup left
   * two rows with the same name, the oldest is reused rather than refusing.
   * Synchronous so it can run inside `atomic()`.
   */
  private static resolveEntity(tx: any, table: any, rawName?: string): number | null {
    const name = (rawName ?? '').trim().replace(/\s+/g, ' ');
    if (!name) return null;
    const key = name.toLowerCase();
    const match = (tx.select().from(table).all() as Array<{ id: number; name: string }>)
      .filter((m) => m.name.trim().replace(/\s+/g, ' ').toLowerCase() === key)
      .sort((a, b) => a.id - b.id)[0];
    if (match) return match.id;
    return tx.insert(table).values({ name }).returning().get().id;
  }

  static resolveFaculty(tx: any, name?: string) {
    return this.resolveEntity(tx, faculty, name);
  }

  static resolveVenue(tx: any, name?: string) {
    return this.resolveEntity(tx, venues, name);
  }

  // --- CRUD ---

  static async buildCompleteWorkspace(data: {
    name: string;
    code?: string;
    credits?: number;
    color?: string;
    icon?: string;
    components: Array<{
      type: 'theory' | 'lab' | 'tutorial';
      facultyName?: string;
      venueName?: string;
      durationMinutes: number;
      sessions: Array<{
        dayOfWeek: number;
        startTime: string;
        endTime: string;
      }>;
    }>;
  }) {
    // Domain Validations BEFORE Transaction
    if (!data.components || data.components.length === 0) {
      throw new Error('Course must have at least one component (Theory).');
    }

    const types = data.components.map(c => c.type);
    if (!types.includes('theory')) {
      throw new Error('Theory component is mandatory.');
    }
    if (types.some(t => !VALID_PART_TYPES.has(t))) {
      throw new Error('Invalid component type. Allowed: theory, lab, tutorial.');
    }
    if (new Set(types).size !== types.length) {
      throw new Error('Duplicate component types are not allowed.');
    }

    // Duration and time validation
    for (const comp of data.components) {
      if (!Number.isFinite(comp.durationMinutes) || comp.durationMinutes <= 0) {
        throw new Error('Component duration must be a positive number of minutes.');
      }

      // Clashes are warned about in setup (findClashes), not blocked here.
      for (const s1 of comp.sessions) {
        validateSlot(s1);
      }
    }

    return atomic((tx) => {
      // 1. Resolve Active Semester
      let activeSemester = tx.select().from(semesters).where(eq(semesters.isActive, true)).get();
      if (!activeSemester) {
        throw new Error('NO_ACTIVE_SEMESTER'); // Do not auto-create
      }

      // 2. Create Workspace
      const workspace = tx.insert(workspaces).values({
        semesterId: activeSemester.id,
        name: data.name.trim(),
        code: data.code?.trim() || null,
        credits: data.credits ?? 3,
        color: data.color || '#6C5CE7',
        icon: data.icon || 'book',
      }).returning().get();
      
      const { courseComponents, componentVenueAssignments, componentFacultyAssignments } = require('./model');
      const { recurringSchedules } = require('../calendar/model');

      // 3. Create Components and their Sessions
      for (const compDef of data.components) {
        const facultyId = this.resolveFaculty(tx, compDef.facultyName);
        const venueId = this.resolveVenue(tx, compDef.venueName);

        const component = tx.insert(courseComponents).values({
          workspaceId: workspace.id,
          type: compDef.type,
          facultyId: facultyId,
          durationMinutes: compDef.durationMinutes,
        }).returning().get();

        const initialEffectiveFrom = activeSemester.startDate || getLocalDateString(new Date());

        if (venueId) {
          tx.insert(componentVenueAssignments).values({
            componentId: component.id,
            venueId: venueId,
            effectiveFrom: initialEffectiveFrom
          }).run();
        }
        
        if (facultyId) {
          tx.insert(componentFacultyAssignments).values({
            componentId: component.id,
            facultyId: facultyId,
            effectiveFrom: initialEffectiveFrom
          }).run();
        }

        // Insert recurring sessions for this component
        for (const session of compDef.sessions) {
          tx.insert(recurringSchedules).values({
            componentId: component.id,
            dayOfWeek: session.dayOfWeek,
            startTime: session.startTime,
            endTime: session.endTime,
          }).run();
        }
      }

      return workspace;
    });
  }

  // --- EDIT LIFECYCLE OPERATIONS ---

  static async updateCourseIdentity(id: number, data: { name?: string; code?: string; credits?: number; color?: string; targetAttendance?: number; icon?: string; notes?: string | null }) {
    return atomic((tx) => {
      const updates: any = {};
      if (data.name !== undefined) updates.name = data.name.trim();
      if (data.code !== undefined) updates.code = data.code?.trim() || null;
      if (data.credits !== undefined) updates.credits = data.credits;
      if (data.color !== undefined) updates.color = data.color;
      if (data.targetAttendance !== undefined) updates.targetAttendance = data.targetAttendance;
      if (data.icon !== undefined) updates.icon = data.icon;
      if (data.notes !== undefined) updates.notes = data.notes?.trim() || null;

      if (Object.keys(updates).length > 0) {
        return tx.update(workspaces).set(updates).where(eq(workspaces.id, id)).returning().get();
      }
      return tx.select().from(workspaces).where(eq(workspaces.id, id)).get();
    });
  }

  static async changeHistoricalVenue(componentId: number, venueName: string, effectiveFromDateStr: string) {
    const { componentVenueAssignments } = require('./model');
    return atomic((tx) => {
      // 1. Resolve new venue
      const venueId = this.resolveVenue(tx, venueName);
      if (!venueId) return;

      // The old assignment ends the day before (local days; never new Date('YYYY-MM-DD')).
      const dateOnly = effectiveFromDateStr.split('T')[0];
      const effectiveUntilStr = addDays(dateOnly, -1);

      // 2. End previous active assignment
      const currentActive = tx.select().from(componentVenueAssignments)
        .where(
          sql`${componentVenueAssignments.componentId} = ${componentId} AND ${componentVenueAssignments.effectiveUntil} IS NULL`
        ).get();

      if (currentActive) {
        tx.update(componentVenueAssignments)
          .set({ effectiveUntil: effectiveUntilStr })
          .where(eq(componentVenueAssignments.id, currentActive.id)).run();
      }

      // 3. Create new assignment
      tx.insert(componentVenueAssignments).values({
        componentId,
        venueId,
        effectiveFrom: dateOnly
      }).run();
    });
  }

  static async changeHistoricalFaculty(componentId: number, facultyName: string, effectiveFromDateStr: string) {
    const { componentFacultyAssignments } = require('./model');
    return atomic((tx) => {
      const facultyId = this.resolveFaculty(tx, facultyName);
      if (!facultyId) return;

      // The old assignment ends the day before (local days; never new Date('YYYY-MM-DD')).
      const dateOnly = effectiveFromDateStr.split('T')[0];
      const effectiveUntilStr = addDays(dateOnly, -1);

      const currentActive = tx.select().from(componentFacultyAssignments)
        .where(
          sql`${componentFacultyAssignments.componentId} = ${componentId} AND ${componentFacultyAssignments.effectiveUntil} IS NULL`
        ).get();

      if (currentActive) {
        tx.update(componentFacultyAssignments)
          .set({ effectiveUntil: effectiveUntilStr })
          .where(eq(componentFacultyAssignments.id, currentActive.id)).run();
      }

      tx.insert(componentFacultyAssignments).values({
        componentId,
        facultyId,
        effectiveFrom: dateOnly
      }).run();
    });
  }

  /**
   * Atomically sync a course's parts (`course_components`) and weekly slots
   * (`recurring_schedules`), preserving unchanged slot IDs and historical attendance.
   *
   * - Unchanged active slots keep their exact `recurring_schedules.id`.
   * - Removed or moved slots with attendance are end-dated to yesterday (`effectiveEndDate`),
   *   keeping past attendance valid while stopping future occurrences.
   * - Unmarked removed or moved slots are deleted directly (AUTOINCREMENT prevents ID reuse).
   * - `course_components` rows with attendance are never deleted (avoids cascade-deleting marks).
   * - Calls `reconcileMarks` in the same `atomic()` transaction for all dates touched by changed slots.
   */
  static async updateCourseSchedule(
    workspaceId: number,
    componentsInput: ScheduleComponentInput[],
    options?: { today?: string },
  ) {
    if (!componentsInput || componentsInput.length === 0) {
      throw new Error('Course must have at least one component (Theory).');
    }

    const types = componentsInput.map((c) => c.type);
    if (!types.includes('theory')) {
      throw new Error('Theory component is mandatory.');
    }
    if (types.some((t) => !VALID_PART_TYPES.has(t))) {
      throw new Error('Invalid component type. Allowed: theory, lab, tutorial.');
    }
    if (new Set(types).size !== types.length) {
      throw new Error('Duplicate component types are not allowed.');
    }

    const today = options?.today ?? getLocalDateString(new Date());
    if (!ISO_DATE.test(today)) {
      throw new Error(`Invalid date: ${today}`);
    }

    for (const comp of componentsInput) {
      if (comp.durationMinutes !== undefined && (!Number.isFinite(comp.durationMinutes) || comp.durationMinutes <= 0)) {
        throw new Error('Component duration must be a positive number of minutes.');
      }
      for (const slot of comp.sessions) {
        validateSlot(slot);
      }
    }

    const { courseComponents } = require('./model');
    const { recurringSchedules, scheduleExceptions } = require('../calendar/model');
    const { attendance } = require('../attendance/model');
    const { reconcileMarks } = require('../calendar/marks');

    return atomic((tx) => {
      const ws = tx.select().from(workspaces).where(eq(workspaces.id, workspaceId)).get();
      if (!ws) throw new Error('Course not found.');

      const yesterday = addDays(today, -1);
      const existingComponents = tx.select().from(courseComponents).where(eq(courseComponents.workspaceId, workspaceId)).all() as Array<{
        id: number;
        workspaceId: number;
        type: string;
        durationMinutes: number;
      }>;
      const existingCompIds = existingComponents.map((c) => c.id);

      const existingSchedules = (existingCompIds.length > 0
        ? tx.select().from(recurringSchedules).where(inArray(recurringSchedules.componentId, existingCompIds)).all()
        : []) as Array<{
        id: number;
        componentId: number;
        dayOfWeek: number;
        startTime: string;
        endTime: string;
        effectiveStartDate: string | null;
        effectiveEndDate: string | null;
      }>;

      const existingAttendance: Array<{ id: number; componentId: number; occurrenceId: string; date: string }> =
        existingCompIds.length > 0
          ? tx.select({
              id: attendance.id,
              componentId: attendance.componentId,
              occurrenceId: attendance.occurrenceId,
              date: attendance.date,
            }).from(attendance).where(inArray(attendance.componentId, existingCompIds)).all()
          : [];

      const existingExceptions: Array<{
        id: number;
        componentId: number;
        recurringScheduleId: number | null;
        specificDate: string;
        targetDate: string | null;
      }> = existingCompIds.length > 0
        ? tx.select({
            id: scheduleExceptions.id,
            componentId: scheduleExceptions.componentId,
            recurringScheduleId: scheduleExceptions.recurringScheduleId,
            specificDate: scheduleExceptions.specificDate,
            targetDate: scheduleExceptions.targetDate,
          }).from(scheduleExceptions).where(inArray(scheduleExceptions.componentId, existingCompIds)).all()
        : [];

      const touchedDates = new Set<string>();
      const desiredByType = new Map(componentsInput.map((c) => [c.type, c]));
      const existingByType = new Map(existingComponents.map((c) => [c.type, c]));

      const attendanceForSchedule = (scheduleId: number) => {
        const prefix = `rec_${scheduleId}_`;
        return existingAttendance.filter((a) => a.occurrenceId?.startsWith(prefix));
      };

      const retireSchedule = (rec: (typeof existingSchedules)[number]) => {
        const marks = attendanceForSchedule(rec.id);
        touchedDates.add(today);
        for (const m of marks) {
          if (ISO_DATE.test(m.date)) touchedDates.add(m.date);
          const ownDate = /_(\d{4}-\d{2}-\d{2})$/.exec(m.occurrenceId ?? '')?.[1];
          if (ownDate) touchedDates.add(ownDate);
        }
        for (const ex of existingExceptions) {
          if (ex.recurringScheduleId === rec.id) {
            if (ISO_DATE.test(ex.specificDate)) touchedDates.add(ex.specificDate);
            if (ex.targetDate && ISO_DATE.test(ex.targetDate)) touchedDates.add(ex.targetDate);
          }
        }

        if (marks.length > 0) {
          tx.update(recurringSchedules)
            .set({ effectiveEndDate: yesterday })
            .where(eq(recurringSchedules.id, rec.id))
            .run();
        } else {
          tx.delete(recurringSchedules).where(eq(recurringSchedules.id, rec.id)).run();
        }
      };

      // 1. Handle components that are no longer desired
      for (const comp of existingComponents) {
        if (desiredByType.has(comp.type as 'theory' | 'lab' | 'tutorial')) continue;

        const activeRecs = existingSchedules.filter(
          (s) => s.componentId === comp.id && (!s.effectiveEndDate || s.effectiveEndDate >= today),
        );
        for (const rec of activeRecs) {
          retireSchedule(rec);
        }

        const hasComponentAttendance = existingAttendance.some((a) => a.componentId === comp.id);
        if (!hasComponentAttendance) {
          tx.delete(courseComponents).where(eq(courseComponents.id, comp.id)).run();
        }
      }

      // 2. Sync desired components and their weekly slots
      for (const compInput of componentsInput) {
        let comp = existingByType.get(compInput.type);
        const derivedDuration =
          compInput.durationMinutes ??
          (compInput.sessions.length > 0 ? slotDurationMinutes(compInput.sessions[0]) : DEFAULT_DURATION[compInput.type]);

        if (!comp) {
          comp = tx.insert(courseComponents).values({
            workspaceId,
            type: compInput.type,
            facultyId: null,
            durationMinutes: derivedDuration,
          }).returning().get();
        } else if (compInput.durationMinutes !== undefined && comp.durationMinutes !== compInput.durationMinutes) {
          tx.update(courseComponents)
            .set({ durationMinutes: compInput.durationMinutes })
            .where(eq(courseComponents.id, comp.id))
            .run();
        }

        const activeRecs = existingSchedules.filter(
          (s) => s.componentId === comp!.id && (!s.effectiveEndDate || s.effectiveEndDate >= today),
        );

        const matchedRecIds = new Set<number>();
        const matchedDesiredIdx = new Set<number>();

        // First pass: exact match by explicit id + identical day/time
        compInput.sessions.forEach((desired, idx) => {
          if (desired.id === undefined) return;
          const rec = activeRecs.find(
            (r) =>
              r.id === desired.id &&
              !matchedRecIds.has(r.id) &&
              r.dayOfWeek === desired.dayOfWeek &&
              r.startTime === desired.startTime &&
              r.endTime === desired.endTime,
          );
          if (rec) {
            matchedRecIds.add(rec.id);
            matchedDesiredIdx.add(idx);
          }
        });

        // Second pass: exact match by identical day/time for remaining slots
        compInput.sessions.forEach((desired, idx) => {
          if (matchedDesiredIdx.has(idx)) return;
          const rec = activeRecs.find(
            (r) =>
              !matchedRecIds.has(r.id) &&
              r.dayOfWeek === desired.dayOfWeek &&
              r.startTime === desired.startTime &&
              r.endTime === desired.endTime,
          );
          if (rec) {
            matchedRecIds.add(rec.id);
            matchedDesiredIdx.add(idx);
          }
        });

        // Retire any active slot that was removed or changed
        for (const rec of activeRecs) {
          if (!matchedRecIds.has(rec.id)) {
            retireSchedule(rec);
          }
        }

        // Insert any new or modified slot
        compInput.sessions.forEach((desired, idx) => {
          if (matchedDesiredIdx.has(idx)) return;
          touchedDates.add(today);
          tx.insert(recurringSchedules).values({
            componentId: comp!.id,
            dayOfWeek: desired.dayOfWeek,
            startTime: desired.startTime,
            endTime: desired.endTime,
            effectiveStartDate: today,
          }).run();
        });
      }

      // 3. Atomically reconcile marks on all touched dates
      if (touchedDates.size > 0) {
        reconcileMarks(tx, touchedDates);
      }
    });
  }
}
