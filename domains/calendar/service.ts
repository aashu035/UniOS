import { db } from '../../core/db/client';
import { recurringSchedules, scheduleExceptions, calendarEvents, dayRules } from './model';
import { courseComponents, workspaces, componentVenueAssignments, componentFacultyAssignments } from '../workspace/model';
import { venues } from '../venue/model';
import { faculty } from '../faculty/model';
import { eq, and, gte, lte, asc, desc, or } from 'drizzle-orm';
import { parseLocalDate, getLocalDateString } from '../../core/utils/date';
import type { Q } from '../../core/db/atomic';
import { AssignmentResolutionService } from '../workspace/AssignmentResolutionService';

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

export interface CalendarPreloadedData {
  workspaces: Array<typeof workspaces.$inferSelect>;
  components: Array<typeof courseComponents.$inferSelect>;
  recurring: Array<typeof recurringSchedules.$inferSelect>;
  venueAssignments: Array<{
    id: number;
    componentId: number;
    venueId: number | null;
    venueName: string | null;
    effectiveFrom: string;
    effectiveUntil: string | null;
  }>;
  facultyAssignments: Array<{
    id: number;
    componentId: number;
    facultyId: number | null;
    facultyName: string | null;
    facultyEmail?: string | null;
    effectiveFrom: string;
    effectiveUntil: string | null;
  }>;
  faculty: Array<typeof faculty.$inferSelect>;
  venues: Array<typeof venues.$inferSelect>;
  dayRules: Array<typeof dayRules.$inferSelect>;
  unsureDates?: Set<string>;
  exceptions: Array<typeof scheduleExceptions.$inferSelect>;
}

export class CalendarService {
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
   * When `preloaded` rows are supplied, no SQLite queries are executed.
   */
  static scheduleIn(q: Q, startDateStr: string, endDateStr: string, preloaded?: CalendarPreloadedData): EffectiveOccurrence[] {
    if (preloaded) {
      return this.computeSchedule(startDateStr, endDateStr, preloaded);
    }

    const allWorkspaces = q.select().from(workspaces).all();
    const allComponents = q.select().from(courseComponents).all();
    const allRecurring = q.select().from(recurringSchedules).all();
    const rawVenueAssignments = q.select().from(componentVenueAssignments).all();
    const rawFacultyAssignments = q.select().from(componentFacultyAssignments).all();
    const facultyList = q.select().from(faculty).all();
    const venueList = q.select().from(venues).all();

    const venueNameById = new Map(venueList.map((v) => [v.id, v.name]));
    const facultyNameById = new Map(facultyList.map((f) => [f.id, f.name]));

    const allVenueAssignments = rawVenueAssignments.map((a) => ({
      id: a.id,
      componentId: a.componentId,
      venueId: venueNameById.has(a.venueId) ? a.venueId : null,
      venueName: venueNameById.get(a.venueId) ?? null,
      effectiveFrom: a.effectiveFrom,
      effectiveUntil: a.effectiveUntil,
    }));

    const allFacultyAssignments = rawFacultyAssignments.map((a) => ({
      id: a.id,
      componentId: a.componentId,
      facultyId: facultyNameById.has(a.facultyId) ? a.facultyId : null,
      facultyName: facultyNameById.get(a.facultyId) ?? null,
      effectiveFrom: a.effectiveFrom,
      effectiveUntil: a.effectiveUntil,
    }));

    // Single query covering both whole-day rules in range and any "not sure yet" borrowed dates.
    const allDayRules = q.select().from(dayRules).where(or(
      and(gte(dayRules.date, startDateStr), lte(dayRules.date, endDateStr)),
      eq(dayRules.borrowedMode, 'unsure'),
    )).all();

    // Exceptions affecting the date range (either on their original date or moved into range).
    const exceptions = q.select()
      .from(scheduleExceptions)
      .where(or(
        and(gte(scheduleExceptions.specificDate, startDateStr), lte(scheduleExceptions.specificDate, endDateStr)),
        and(gte(scheduleExceptions.targetDate, startDateStr), lte(scheduleExceptions.targetDate, endDateStr)),
      ))
      .all();

    return this.computeSchedule(startDateStr, endDateStr, {
      workspaces: allWorkspaces,
      components: allComponents,
      recurring: allRecurring,
      venueAssignments: allVenueAssignments,
      facultyAssignments: allFacultyAssignments,
      faculty: facultyList,
      venues: venueList,
      dayRules: allDayRules,
      exceptions,
    });
  }

  /**
   * Pure synchronous schedule computation from preloaded table rows.
   */
  static computeSchedule(startDateStr: string, endDateStr: string, data: CalendarPreloadedData): EffectiveOccurrence[] {
    const start = parseLocalDate(startDateStr);
    const end = parseLocalDate(endDateStr);
    end.setHours(23, 59, 59, 999);

    const occurrences: EffectiveOccurrence[] = [];

    const {
      workspaces: allWorkspaces,
      components: allComponents,
      recurring: allRecurring,
      venueAssignments: allVenueAssignments,
      facultyAssignments: allFacultyAssignments,
      faculty: facultyList,
      venues: venueList,
      dayRules: allDayRules,
      exceptions,
    } = data;

    // Maps for fast lookup
    const workspaceMap = new Map(allWorkspaces.map(w => [w.id, w]));
    const compMap = new Map(allComponents.map(c => [c.id, c]));
    const facultyMap = new Map(facultyList.map(f => [f.id, f.name]));
    const venueMap = new Map(venueList.map(v => [v.id, v.name]));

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
    const rules = allDayRules.filter((r) => r.date >= startDateStr && r.date <= endDateStr);
    const ruleByDate = new Map(rules.map((r) => [r.date, r]));
    // Dates that lent their timetable with "not sure yet".
    const unsureDates = data.unsureDates ?? new Set(
      allDayRules
        .filter((r) => r.borrowedMode === 'unsure')
        .map((r) => r.borrowedDate)
        .filter(Boolean) as string[]
    );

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
