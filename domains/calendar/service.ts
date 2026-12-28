import { db } from '../../core/db/client';
import { recurringSchedules, scheduleExceptions, calendarEvents, dayRules } from './model';
import { courseComponents, workspaces, componentVenueAssignments } from '../workspace/model';
import { venues } from '../venue/model';
import { faculty } from '../faculty/model';
import { eq, and, gte, lte, asc, desc, or } from 'drizzle-orm';
import { parseLocalDate, getLocalDateString } from '../../core/utils/date';
import type { Q } from '../../core/db/atomic';

export interface EffectiveOccurrence {
  id: string; // synthetic ID for UI keying
  workspaceId: number;
  workspaceName: string;
  workspaceColor: string;
  workspaceIcon: string;
  componentId?: number;
  componentType: string;
  date: string; // ISO date string (YYYY-MM-DD)
  startTime: string; // HH:MM
  endTime: string; // HH:MM
  venueName?: string;
  facultyName?: string;
  isException: boolean;
  exceptionAction?: string;
  /** The date runs another weekday's timetable (0=Sun … 6=Sat). */
  followsWeekday?: number;
  /** Why it is here or changed: "Event · Techfest", "Syllabus catch-up". */
  changeReason?: string;
  /** move to another date: where it came from. */
  movedFromDate?: string;
  /** This date lent its timetable to another day and it is not yet known whether classes run. */
  unsure?: boolean;
}

export interface RunningScheduleInputs {
  workspaceIds: Set<number>;
  compWorkspaceMap: Map<number, number>;
  recurringByDay: Map<number, (typeof recurringSchedules.$inferSelect)[]>;
  recById: Map<number, typeof recurringSchedules.$inferSelect>;
  ruleByDate: Map<string, typeof dayRules.$inferSelect>;
  allExceptions: (typeof scheduleExceptions.$inferSelect)[];
}

export class CalendarService {
  /**
   * Loads the shared schedule tables once so callers like `reconcileAllMarks`
   * can resolve running occurrence IDs across many date clusters without
   * re-querying SQLite on every cluster.
   */
  static loadRunningScheduleInputs(
    q: Q,
    preloaded?: {
      dayRules?: (typeof dayRules.$inferSelect)[];
      scheduleExceptions?: (typeof scheduleExceptions.$inferSelect)[];
    }
  ): RunningScheduleInputs {
    const allWorkspaces = q.select({ id: workspaces.id }).from(workspaces).all();
    const allComponents = q
      .select({ id: courseComponents.id, workspaceId: courseComponents.workspaceId })
      .from(courseComponents)
      .all();
    const allRecurring = q.select().from(recurringSchedules).all();
    const allDayRules = preloaded?.dayRules ?? q.select().from(dayRules).all();
    const allExceptions = preloaded?.scheduleExceptions ?? q.select().from(scheduleExceptions).all();

    const recurringByDay = new Map<number, (typeof recurringSchedules.$inferSelect)[]>();
    const recById = new Map<number, typeof recurringSchedules.$inferSelect>();
    for (const rec of allRecurring) {
      recById.set(rec.id, rec);
      const list = recurringByDay.get(rec.dayOfWeek);
      if (list) list.push(rec);
      else recurringByDay.set(rec.dayOfWeek, [rec]);
    }

    return {
      workspaceIds: new Set(allWorkspaces.map((w) => w.id)),
      compWorkspaceMap: new Map(allComponents.map((c) => [c.id, c.workspaceId])),
      recurringByDay,
      recById,
      ruleByDate: new Map(allDayRules.map((r) => [r.date, r])),
      allExceptions,
    };
  }

  /**
   * Computes the exact set of running occurrence IDs in `[startDateStr, endDateStr]`
   * using preloaded `RunningScheduleInputs` (zero SQLite queries).
   */
  static runningOccurrenceIdsIn(
    inputs: RunningScheduleInputs,
    startDateStr: string,
    endDateStr: string
  ): Set<string> {
    const start = parseLocalDate(startDateStr);
    const end = parseLocalDate(endDateStr);
    end.setHours(23, 59, 59, 999);

    const occurrences: Array<{
      id: string;
      date: string;
      isException: boolean;
      _recurringScheduleId?: number;
    }> = [];

    const current = new Date(start);
    while (current <= end) {
      const currentDateStr = getLocalDateString(current);
      const rule = inputs.ruleByDate.get(currentDateStr);
      const currentDayOfWeek =
        rule?.kind === 'off'
          ? -1
          : rule?.kind === 'follow' && rule.followsWeekday != null
            ? rule.followsWeekday
            : current.getDay();

      const dayRecurring = inputs.recurringByDay.get(currentDayOfWeek);
      if (dayRecurring) {
        for (const rec of dayRecurring) {
          if (rec.effectiveStartDate && currentDateStr < rec.effectiveStartDate) continue;
          if (rec.effectiveEndDate && currentDateStr > rec.effectiveEndDate) continue;

          const wsId = inputs.compWorkspaceMap.get(rec.componentId);
          if (wsId === undefined || !inputs.workspaceIds.has(wsId)) continue;

          occurrences.push({
            id: `rec_${rec.id}_${currentDateStr}`,
            date: currentDateStr,
            isException: false,
            _recurringScheduleId: rec.id,
          });
        }
      }
      current.setDate(current.getDate() + 1);
    }

    const isOff = (d: string) => inputs.ruleByDate.get(d)?.kind === 'off';

    for (const ex of inputs.allExceptions) {
      const matchesRange =
        (ex.specificDate >= startDateStr && ex.specificDate <= endDateStr) ||
        (ex.targetDate != null && ex.targetDate >= startDateStr && ex.targetDate <= endDateStr);
      if (!matchesRange) continue;

      if (ex.action === 'cancel') {
        const index = occurrences.findIndex(
          (o) =>
            o._recurringScheduleId === ex.recurringScheduleId &&
            o.date === ex.specificDate &&
            !o.isException
        );
        if (index !== -1) occurrences.splice(index, 1);
      } else if (ex.action === 'move' && ex.targetDate && ex.targetDate !== ex.specificDate) {
        const index = occurrences.findIndex(
          (o) =>
            o._recurringScheduleId === ex.recurringScheduleId &&
            o.date === ex.specificDate &&
            !o.isException
        );
        if (index !== -1) occurrences.splice(index, 1);
        const rec = ex.recurringScheduleId ? inputs.recById.get(ex.recurringScheduleId) : undefined;
        const wsId = inputs.compWorkspaceMap.get(ex.componentId);
        const inRange = ex.targetDate >= startDateStr && ex.targetDate <= endDateStr;
        if (!rec || wsId === undefined || !inputs.workspaceIds.has(wsId) || !inRange || isOff(ex.targetDate)) {
          continue;
        }
        occurrences.push({
          id: `rec_${rec.id}_${ex.specificDate}`,
          date: ex.targetDate,
          isException: true,
        });
      } else if (ex.action === 'move' || ex.action === 'replace') {
        const index = occurrences.findIndex(
          (o) =>
            o._recurringScheduleId === ex.recurringScheduleId &&
            o.date === ex.specificDate &&
            !o.isException
        );
        if (index !== -1) {
          occurrences[index].isException = true;
        }
      } else if (ex.action === 'extra') {
        if (ex.specificDate < startDateStr || ex.specificDate > endDateStr || isOff(ex.specificDate)) continue;
        const wsId = inputs.compWorkspaceMap.get(ex.componentId);
        if (wsId === undefined || !inputs.workspaceIds.has(wsId)) continue;
        occurrences.push({
          id: `ex_${ex.id}`,
          date: ex.specificDate,
          isException: true,
        });
      }
    }

    return new Set(occurrences.map((o) => o.id));
  }

  /**
   * Generates the effective schedule for a given date range by merging:
   * 1. Recurring schedules mapped to specific dates within the range.
   * 2. Schedule exceptions (cancellations, moves, extras).
   */
  static async getEffectiveSchedule(startDateStr: string, endDateStr: string): Promise<EffectiveOccurrence[]> {
    return this.scheduleIn(db, startDateStr, endDateStr);
  }

  /**
   * The same schedule, computed synchronously through `q` (the db, or a transaction
   * from `atomic()`), so a schedule change can check marks inside its own transaction.
   */
  static scheduleIn(q: Q, startDateStr: string, endDateStr: string): EffectiveOccurrence[] {
    const start = parseLocalDate(startDateStr);
    const end = parseLocalDate(endDateStr);
    end.setHours(23, 59, 59, 999);

    const occurrences: EffectiveOccurrence[] = [];

    const allWorkspaces = q.select().from(workspaces).all();
    const allComponents = q.select().from(courseComponents).all();
    const allRecurring = q.select().from(recurringSchedules).all();
    
    // Fetch venue assignments
    const { componentVenueAssignments, componentFacultyAssignments } = require('../workspace/model');
    const allVenueAssignments = q.select({
      id: componentVenueAssignments.id,
      componentId: componentVenueAssignments.componentId,
      venueName: venues.name,
      venueId: venues.id,
      effectiveFrom: componentVenueAssignments.effectiveFrom,
      effectiveUntil: componentVenueAssignments.effectiveUntil,
    })
    .from(componentVenueAssignments)
    .leftJoin(venues, eq(componentVenueAssignments.venueId, venues.id))
    .all();

    // Fetch faculty assignments
    const allFacultyAssignments = q.select({
      id: componentFacultyAssignments.id,
      componentId: componentFacultyAssignments.componentId,
      facultyName: faculty.name,
      facultyId: faculty.id,
      effectiveFrom: componentFacultyAssignments.effectiveFrom,
      effectiveUntil: componentFacultyAssignments.effectiveUntil,
    })
    .from(componentFacultyAssignments)
    .leftJoin(faculty, eq(componentFacultyAssignments.facultyId, faculty.id))
    .all();

    const facultyList = q.select().from(faculty).all();
    const venueList = q.select().from(venues).all();
    
    // Maps for fast lookup
    const workspaceMap = new Map(allWorkspaces.map(w => [w.id, w]));
    const compMap = new Map(allComponents.map(c => [c.id, c]));
    const facultyMap = new Map(facultyList.map(f => [f.id, f.name]));
    const venueMap = new Map(venueList.map(v => [v.id, v.name]));

    const { AssignmentResolutionService } = require('../workspace/AssignmentResolutionService');

    const getActiveVenue = (componentId: number, currentDateStr: string) => {
      const active = AssignmentResolutionService.getActiveVenueAssignment(allVenueAssignments, componentId, currentDateStr);
      return active ? active.name : undefined;
    };

    const getActiveFaculty = (componentId: number, currentDateStr: string, fallbackFacultyId: number | null) => {
      const fallbackName = fallbackFacultyId ? facultyMap.get(fallbackFacultyId) : null;
      const active = AssignmentResolutionService.getActiveFacultyAssignment(allFacultyAssignments, componentId, currentDateStr, fallbackFacultyId, fallbackName);
      return active ? active.name : undefined;
    };

    // Whole-day rules: a day off, or a day that follows another weekday's timetable.
    const rules = q.select().from(dayRules).where(and(gte(dayRules.date, startDateStr), lte(dayRules.date, endDateStr))).all();
    const ruleByDate = new Map(rules.map((r) => [r.date, r]));
    // Dates that lent their timetable with "not sure yet".
    const unsureDates = new Set((q.select().from(dayRules).where(eq(dayRules.borrowedMode, 'unsure')).all()).map((r) => r.borrowedDate).filter(Boolean) as string[]);

    // 2. Expand recurring schedules into dates
    let current = new Date(start);
    while (current <= end) {
      const currentDateStr = getLocalDateString(current);
      const rule = ruleByDate.get(currentDateStr);
      // A day off runs nothing; a follow day runs the other weekday's slots.
      const currentDayOfWeek = rule?.kind === 'off' ? -1 : rule?.kind === 'follow' && rule.followsWeekday != null ? rule.followsWeekday : current.getDay();
      const followNote = rule?.kind === 'follow' ? [rule.reason, rule.note].filter(Boolean).join(' · ') || undefined : undefined;

      for (const rec of allRecurring) {
        if (rec.dayOfWeek === currentDayOfWeek) {
          if (rec.effectiveStartDate && currentDateStr < rec.effectiveStartDate) continue;
          if (rec.effectiveEndDate && currentDateStr > rec.effectiveEndDate) continue;

          const comp = compMap.get(rec.componentId);
          if (!comp) continue;
          const ws = workspaceMap.get(comp.workspaceId);
          if (!ws) continue;

          const venueName = getActiveVenue(comp.id, currentDateStr);
          const facultyName = getActiveFaculty(comp.id, currentDateStr, comp.facultyId);

          occurrences.push({
            id: `rec_${rec.id}_${currentDateStr}`,
            workspaceId: ws.id,
            workspaceName: ws.name,
            workspaceColor: ws.color || '#3B82F6',
            workspaceIcon: ws.icon || 'book',
            componentId: comp.id,
            componentType: comp.type,
            date: currentDateStr,
            startTime: rec.startTime,
            endTime: rec.endTime,
            venueName: venueName,
            facultyName: facultyName,
            isException: false,
            ...(rule?.kind === 'follow' ? { followsWeekday: currentDayOfWeek, changeReason: followNote } : {}),
            ...(unsureDates.has(currentDateStr) ? { unsure: true } : {}),
            // We temporarily store the recurring schedule id to match exceptions accurately
            _recurringScheduleId: rec.id 
          } as any);
        }
      }
      current.setDate(current.getDate() + 1);
    }

    // 3. Fetch exceptions for the date range
    const exceptions = q.select()
      .from(scheduleExceptions)
      .where(or(
        and(gte(scheduleExceptions.specificDate, startDateStr), lte(scheduleExceptions.specificDate, endDateStr)),
        and(gte(scheduleExceptions.targetDate, startDateStr), lte(scheduleExceptions.targetDate, endDateStr)),
      ))
      .all();
    const recById = new Map(allRecurring.map((r) => [r.id, r]));
    const isOff = (d: string) => ruleByDate.get(d)?.kind === 'off';

    // 4. Apply Exceptions
    for (const ex of exceptions) {
      if (ex.action === 'cancel') {
        const index = occurrences.findIndex((o: any) => 
          o._recurringScheduleId === ex.recurringScheduleId && 
          o.date === ex.specificDate && 
          !o.isException
        );
        if (index !== -1) occurrences.splice(index, 1);
      } 
      else if (ex.action === 'move' && ex.targetDate && ex.targetDate !== ex.specificDate) {
        // Moved to another date: leaves its own day and appears on the new one, keeping
        // its id (rec_<slot>_<original date>) so a mark stays with the class.
        const index = occurrences.findIndex((o: any) => o._recurringScheduleId === ex.recurringScheduleId && o.date === ex.specificDate && !o.isException);
        if (index !== -1) occurrences.splice(index, 1);
        const rec = ex.recurringScheduleId ? recById.get(ex.recurringScheduleId) : undefined;
        const comp = compMap.get(ex.componentId);
        const ws = comp && workspaceMap.get(comp.workspaceId);
        const inRange = ex.targetDate >= startDateStr && ex.targetDate <= endDateStr;
        if (!rec || !comp || !ws || !inRange || isOff(ex.targetDate)) continue;
        occurrences.push({
          id: `rec_${rec.id}_${ex.specificDate}`,
          workspaceId: ws.id, workspaceName: ws.name, workspaceColor: ws.color || '#3B82F6', workspaceIcon: ws.icon || 'book',
          componentId: comp.id, componentType: comp.type,
          date: ex.targetDate,
          startTime: ex.startTime || rec.startTime, endTime: ex.endTime || rec.endTime,
          venueName: (ex.venueOverrideId ? venueMap.get(ex.venueOverrideId) : getActiveVenue(comp.id, ex.targetDate)) || undefined,
          facultyName: (ex.facultyOverrideId ? facultyMap.get(ex.facultyOverrideId) : getActiveFaculty(comp.id, ex.targetDate, comp.facultyId)) || undefined,
          isException: true, exceptionAction: 'move', movedFromDate: ex.specificDate, changeReason: ex.reason || undefined,
        });
      }
      else if (ex.action === 'move' || ex.action === 'replace') {
        const index = occurrences.findIndex((o: any) => 
          o._recurringScheduleId === ex.recurringScheduleId && 
          o.date === ex.specificDate &&
          !o.isException
        );
        if (index !== -1) {
          occurrences[index].startTime = ex.startTime || occurrences[index].startTime;
          occurrences[index].endTime = ex.endTime || occurrences[index].endTime;
          occurrences[index].isException = true;
          occurrences[index].exceptionAction = ex.action;
          
          if (ex.venueOverrideId) {
            occurrences[index].venueName = venueMap.get(ex.venueOverrideId);
          }
          if (ex.facultyOverrideId) {
            occurrences[index].facultyName = facultyMap.get(ex.facultyOverrideId);
          }
        }
      }
      else if (ex.action === 'extra') {
        if (ex.specificDate < startDateStr || ex.specificDate > endDateStr || isOff(ex.specificDate)) continue;
        const comp = compMap.get(ex.componentId);
        if (!comp) continue;
        const ws = workspaceMap.get(comp.workspaceId);
        if (!ws) continue;
        
        const venueName = ex.venueOverrideId ? venueMap.get(ex.venueOverrideId) : getActiveVenue(comp.id, ex.specificDate);
        const facultyName = ex.facultyOverrideId ? facultyMap.get(ex.facultyOverrideId) : getActiveFaculty(comp.id, ex.specificDate, comp.facultyId);

        occurrences.push({
          id: `ex_${ex.id}`,
          workspaceId: ws.id,
          workspaceName: ws.name,
          workspaceColor: ws.color || '#3B82F6',
          workspaceIcon: ws.icon || 'book',
          componentId: comp.id,
          componentType: comp.type,
          date: ex.specificDate,
          startTime: ex.startTime || '00:00',
          endTime: ex.endTime || '00:00',
          venueName: venueName || undefined,
          facultyName: facultyName || undefined,
          isException: true,
          exceptionAction: ex.action,
          changeReason: ex.reason || undefined,
        });
      }
    }

    // Clean up temporary _recurringScheduleId
    occurrences.forEach((o: any) => {
      delete o._recurringScheduleId;
    });

    // 5. Sort occurrences by Date then StartTime
    occurrences.sort((a, b) => {
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      return a.startTime.localeCompare(b.startTime);
    });

    return occurrences;
  }

}
