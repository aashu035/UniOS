import { and, desc, eq, gte, inArray, lte, or } from 'drizzle-orm';
import { db } from '../../core/db/client';
import { getLocalDateString, parseLocalDate } from '../../core/utils/date';
import { attendance, portalAttendance } from '../attendance/model';
import { dayRules, recurringSchedules, scheduleExceptions } from '../calendar/model';
import { CalendarService, type CalendarPreloadedData, type EffectiveOccurrence } from '../calendar/service';
import { faculty } from '../faculty/model';
import { NotificationRepository } from '../notification/repository';
import { resources } from '../resource/model';
import { semesters } from '../semester/model';
import { tasks } from '../task/model';
import { venues } from '../venue/model';
import { AssignmentResolutionService } from '../workspace/AssignmentResolutionService';
import { componentFacultyAssignments, componentVenueAssignments, courseComponents, workspaces } from '../workspace/model';
import type { SuggestionInput } from './derive';
import { addDays, clock, countAttendance, dayName, mondayOf, normalizeDate, shortDate, WEEKDAY_LONG, type AttCounts, type AttStatus } from './logic';

export interface Course {
  id: number;
  name: string;
  short: string;
  code: string | null;
  credits: number | null;
  color: string;
  icon: string | null;
  target: number;
  faculty: string | null;
  venue: string | null;
  componentIds: number[];
  componentTypes: string[];
  att: AttCounts;
  /** Counts per part (theory / lab / tutorial). The 75% rule applies to `att`, the combined count. */
  parts: CoursePart[];
}

export interface CoursePart { type: string; componentIds: number[]; att: AttCounts }

export interface Occ extends EffectiveOccurrence {
  status: AttStatus | null;
  /** The class was cancelled for this date (CalendarService drops these; we keep them to show "Off"). */
  cancelled?: boolean;
  /** For moved classes, the regular slot it moved from. */
  original?: { startTime: string; endTime: string };
  /** Why this class is Off: "Day followed Friday · Event", "Moved to Tue 13 Oct, 1:00", "Teacher absent". */
  dropReason?: string;
}

export interface DayRuleInfo { id: number; date: string; kind: string; followsWeekday: number | null; reason: string | null; note: string | null; borrowedDate: string | null; borrowedMode: string | null; linkedRuleId: number | null }

export interface TaskRow {
  id: number;
  title: string;
  type: string | null;
  dueDate: string | null;
  status: string | null;
  priority: string;
  workspaceId: number | null;
}

export interface FileRow { id: number; title: string; type: string | null; uri: string | null; workspaceId: number | null; createdAt: string | null; sizeBytes: number | null }

export interface Portal { workspaceId: number; total: number | null; present: number | null; percent: number | null; checkedDate: string }

export interface AttRow { occurrenceId: string; componentId: number; date: string; status: string; workspaceId: number; note: string | null }

export interface Snapshot {
  today: string;
  from: string;
  to: string;
  semester: { id: number; name: string | null; number: number; startDate: string | null } | null;
  courses: Course[];
  courseById: Map<number, Course>;
  occurrences: Occ[];
  records: AttRow[];
  tasks: TaskRow[];
  files: FileRow[];
  portal: Portal[];
  unread: number;
  /** Whole-day changes in the window (follow another weekday, day off). */
  dayRules: DayRuleInfo[];
}

/** Kept here for existing imports; the function lives in logic.ts (pure, no database). */
export { normalizeDate } from './logic';

export function shortLabel(name: string, shortName?: string | null): string {
  if (shortName && shortName.trim()) return shortName.trim();
  const words = name.split(/\s+/).filter((w) => w && !/^(and|of|the|&|to|for|in)$/i.test(w));
  if (words.length === 1) return words[0].length <= 6 ? words[0] : words[0].slice(0, 4);
  return words.map((w) => w[0].toUpperCase()).join('').slice(0, 5);
}

export interface CourseComponentMeta {
  id: number;
  type: 'theory' | 'lab' | 'tutorial';
  durationMinutes: number;
  activeFaculty: { id: number; name: string } | null;
  activeVenue: { id: number; name: string } | null;
  schedules: Array<{
    id: number;
    dayOfWeek: number;
    startTime: string;
    endTime: string;
  }>;
}

interface SnapshotInternals {
  workspaces: Array<typeof workspaces.$inferSelect>;
  components: Array<typeof courseComponents.$inferSelect>;
  recurring: Array<typeof recurringSchedules.$inferSelect>;
  venueAssignments: CalendarPreloadedData['venueAssignments'];
  facultyAssignments: CalendarPreloadedData['facultyAssignments'];
  faculty: Array<typeof faculty.$inferSelect>;
  venues: Array<typeof venues.$inferSelect>;
  statusByOcc: Map<string, AttStatus>;
  venueByCourseId: Map<number, string | null>;
}

const SNAPSHOT_DATA = Symbol('snapshotData');

/**
 * Resolve primary faculty and venue per component using the exact priority rule
 * from CourseListService: latest assignment (by effectiveFrom DESC, preserving
 * table order on ties) whose effectiveFrom <= today.
 */
function buildPrimaryAssignmentMaps(
  facultyAssignments: CalendarPreloadedData['facultyAssignments'],
  venueAssignments: CalendarPreloadedData['venueAssignments'],
  today: string,
) {
  const primaryFacultyByComponent = new Map<number, string>();
  const primaryVenueByComponent = new Map<number, string>();

  const sortedFaculty = facultyAssignments.slice().sort((a, b) => (
    b.effectiveFrom > a.effectiveFrom ? 1 : b.effectiveFrom < a.effectiveFrom ? -1 : 0
  ));
  for (const row of sortedFaculty) {
    if (primaryFacultyByComponent.has(row.componentId)) continue;
    const fromDate = row.effectiveFrom ? row.effectiveFrom.split('T')[0] : '';
    if (fromDate <= today) {
      primaryFacultyByComponent.set(row.componentId, row.facultyName ?? '');
    }
  }

  const sortedVenue = venueAssignments.slice().sort((a, b) => (
    b.effectiveFrom > a.effectiveFrom ? 1 : b.effectiveFrom < a.effectiveFrom ? -1 : 0
  ));
  for (const row of sortedVenue) {
    if (primaryVenueByComponent.has(row.componentId)) continue;
    const fromDate = row.effectiveFrom ? row.effectiveFrom.split('T')[0] : '';
    if (fromDate <= today) {
      primaryVenueByComponent.set(row.componentId, row.venueName ?? '');
    }
  }

  return { primaryFacultyByComponent, primaryVenueByComponent };
}

function buildWindowOccurrences(params: {
  from: string;
  to: string;
  allWs: Array<typeof workspaces.$inferSelect>;
  allComps: Array<typeof courseComponents.$inferSelect>;
  allRecurring: Array<typeof recurringSchedules.$inferSelect>;
  allVenueAssignments: CalendarPreloadedData['venueAssignments'];
  allFacultyAssignments: CalendarPreloadedData['facultyAssignments'];
  facultyList: Array<typeof faculty.$inferSelect>;
  venueList: Array<typeof venues.$inferSelect>;
  allDayRules: Array<typeof dayRules.$inferSelect>;
  allExceptions: Array<typeof scheduleExceptions.$inferSelect>;
  statusByOcc: Map<string, AttStatus>;
  scopeCourseIds: Set<number>;
  venueByCourseId: Map<number, string | null>;
}) {
  const {
    from, to, allWs, allComps, allRecurring,
    allVenueAssignments, allFacultyAssignments, facultyList, venueList,
    allDayRules, allExceptions, statusByOcc, scopeCourseIds, venueByCourseId,
  } = params;

  const effective = CalendarService.computeSchedule(from, to, {
    workspaces: allWs,
    components: allComps,
    recurring: allRecurring,
    venueAssignments: allVenueAssignments,
    facultyAssignments: allFacultyAssignments,
    faculty: facultyList,
    venues: venueList,
    dayRules: allDayRules,
    exceptions: allExceptions,
  });

  const rules = allDayRules.filter((r) => r.date >= from && r.date <= to);
  const exceptionsInWindow = allExceptions.filter((ex) => ex.specificDate >= from && ex.specificDate <= to);
  const recById = new Map(allRecurring.map((r) => [r.id, r]));
  const wsById = new Map(allWs.map((w) => [w.id, w]));
  const compById = new Map(allComps.map((c) => [c.id, c]));

  const occurrences: Occ[] = effective
    .filter((o) => scopeCourseIds.has(o.workspaceId))
    .map((o) => {
      const occ: Occ = { ...o, status: statusByOcc.get(o.id) ?? null };
      const m = /^rec_(\d+)_/.exec(o.id);
      if (o.exceptionAction === 'move' && m) {
        const rec = recById.get(Number(m[1]));
        if (rec) occ.original = { startTime: rec.startTime, endTime: rec.endTime };
      }
      return occ;
    });

  const ruleByDate = new Map(rules.map((r) => [r.date, r]));
  const pushOff = (rec: typeof allRecurring[number], date: string, why: string, extra: Partial<Occ> = {}) => {
    const comp = compById.get(rec.componentId);
    const ws = comp && wsById.get(comp.workspaceId);
    if (!comp || !ws || !scopeCourseIds.has(ws.id)) return;
    const id = `rec_${rec.id}_${date}`;
    if (occurrences.some((o) => o.id === id && o.date === date)) return;
    occurrences.push({
      id, workspaceId: ws.id, workspaceName: ws.name, workspaceColor: ws.color || '#3B82F6', workspaceIcon: ws.icon || 'book',
      componentId: comp.id, componentType: comp.type, date, startTime: rec.startTime, endTime: rec.endTime,
      venueName: venueByCourseId.get(ws.id) ?? undefined, isException: true, exceptionAction: 'cancel', cancelled: true,
      status: statusByOcc.get(id) ?? null, dropReason: why, ...extra,
    });
  };
  // A day that follows another weekday, or is off: its own classes show as Off with the reason.
  for (const rule of rules) {
    const w = parseLocalDate(rule.date).getDay();
    const why = rule.kind === 'follow'
      ? `Off · day followed ${WEEKDAY_LONG[rule.followsWeekday ?? 0]}${rule.reason ? ` (${rule.reason})` : ''}`
      : `Off · ${rule.note && rule.linkedRuleId ? `Holiday (${rule.note.replace('Its timetable ran on ', 'timetable ran on ')})` : [rule.reason, rule.note].filter(Boolean).join(' · ') || 'No classes'}`;
    for (const rec of allRecurring) if (rec.dayOfWeek === w) pushOff(rec, rule.date, why);
  }
  for (const ex of exceptionsInWindow) {
    // Moved to another date: the old slot shows where it went.
    if (ex.action === 'move' && ex.targetDate && ex.targetDate !== ex.specificDate && ex.recurringScheduleId) {
      const rec = recById.get(ex.recurringScheduleId);
      if (rec && !ruleByDate.has(ex.specificDate)) pushOff(rec, ex.specificDate, `Moved to ${dayName(ex.targetDate)} ${shortDate(ex.targetDate)}, ${clock(ex.startTime ?? rec.startTime)}`, { status: null });
      continue;
    }
    if (ex.action !== 'cancel' || !ex.recurringScheduleId) continue;
    const rec = recById.get(ex.recurringScheduleId);
    const comp = rec && compById.get(rec.componentId);
    const ws = comp && wsById.get(comp.workspaceId);
    if (!rec || !comp || !ws || !scopeCourseIds.has(ws.id)) continue;
    const id = `rec_${rec.id}_${ex.specificDate}`;
    occurrences.push({
      id, workspaceId: ws.id, workspaceName: ws.name, workspaceColor: ws.color || '#3B82F6', workspaceIcon: ws.icon || 'book',
      componentId: comp.id, componentType: comp.type, date: ex.specificDate, startTime: rec.startTime, endTime: rec.endTime,
      venueName: venueByCourseId.get(ws.id) ?? undefined, isException: true, exceptionAction: 'cancel', cancelled: true,
      status: statusByOcc.get(id) ?? null, dropReason: ex.reason ? `Off · ${ex.reason}` : 'Off · cancelled for the day',
    });
  }
  occurrences.sort((a, b) => (a.date !== b.date ? a.date.localeCompare(b.date) : a.startTime.localeCompare(b.startTime)));

  return { occurrences, rules };
}

/**
 * Everything the redesigned screens read, in one pass. `from`/`to` bound the
 * schedule window; by default the current week plus one week either side.
 * Each required SQLite table is read at most once.
 */
export async function loadSnapshot(opts: { today?: string; from?: string; to?: string } = {}): Promise<Snapshot> {
  const today = opts.today ?? getLocalDateString(new Date());
  const monday = mondayOf(today);
  const from = opts.from ?? addDays(monday, -7);
  const to = opts.to ?? addDays(monday, 20);

  const [
    allWs,
    allComps,
    allAtt,
    allTasks,
    allFiles,
    allPortal,
    allSemesters,
    unread,
    allRecurring,
    rawVenueAssignments,
    rawFacultyAssignments,
    venueList,
    facultyList,
    allDayRules,
    allExceptions,
  ] = await Promise.all([
    db.select().from(workspaces).all(),
    db.select().from(courseComponents).all(),
    db.select().from(attendance).all(),
    db.select().from(tasks).all(),
    db.select({ id: resources.id, title: resources.title, type: resources.type, uri: resources.uri, workspaceId: resources.workspaceId, createdAt: resources.createdAt, sizeBytes: resources.sizeBytes })
      .from(resources).orderBy(desc(resources.createdAt)).all(),
    db.select().from(portalAttendance).orderBy(desc(portalAttendance.checkedDate)).all(),
    db.select().from(semesters).all(),
    NotificationRepository.countUnread().catch(() => 0),
    db.select().from(recurringSchedules).all(),
    db.select().from(componentVenueAssignments).all(),
    db.select().from(componentFacultyAssignments).all(),
    db.select().from(venues).all(),
    db.select().from(faculty).all(),
    db.select().from(dayRules).where(or(
      and(gte(dayRules.date, from), lte(dayRules.date, to)),
      eq(dayRules.borrowedMode, 'unsure'),
    )).all(),
    db.select().from(scheduleExceptions).where(or(
      and(gte(scheduleExceptions.specificDate, from), lte(scheduleExceptions.specificDate, to)),
      and(gte(scheduleExceptions.targetDate, from), lte(scheduleExceptions.targetDate, to)),
    )).all(),
  ]);

  const active = allSemesters.find((s) => s.isActive) ?? null;
  const venueNameById = new Map(venueList.map((v) => [v.id, v.name]));
  const facultyById = new Map(facultyList.map((f) => [f.id, f]));

  const allVenueAssignments: CalendarPreloadedData['venueAssignments'] = rawVenueAssignments.map((a) => ({
    id: a.id,
    componentId: a.componentId,
    venueId: venueNameById.has(a.venueId) ? a.venueId : null,
    venueName: venueNameById.get(a.venueId) ?? null,
    effectiveFrom: a.effectiveFrom,
    effectiveUntil: a.effectiveUntil,
  }));

  const allFacultyAssignments: CalendarPreloadedData['facultyAssignments'] = rawFacultyAssignments.map((a) => {
    const f = facultyById.get(a.facultyId);
    return {
      id: a.id,
      componentId: a.componentId,
      facultyId: f ? a.facultyId : null,
      facultyName: f?.name ?? null,
      facultyEmail: f?.email ?? null,
      effectiveFrom: a.effectiveFrom,
      effectiveUntil: a.effectiveUntil,
    };
  });

  const { primaryFacultyByComponent, primaryVenueByComponent } = buildPrimaryAssignmentMaps(
    allFacultyAssignments,
    allVenueAssignments,
    today,
  );

  // Courses in the active semester (all courses when no semester is active).
  const inScope = active ? allWs.filter((w) => w.semesterId === active.id) : allWs;
  const compToWs = new Map(allComps.map((c) => [c.id, c.workspaceId]));

  const records: AttRow[] = allAtt
    .filter((a) => compToWs.has(a.componentId))
    .map((a) => ({ occurrenceId: a.occurrenceId, componentId: a.componentId, date: normalizeDate(a.date) ?? a.date, status: a.status, workspaceId: compToWs.get(a.componentId)!, note: a.notes ?? null }));

  const courses: Course[] = inScope.map((w) => {
    const comps = allComps.filter((c) => c.workspaceId === w.id);
    const primary = comps.find((c) => c.type === 'theory') ?? comps[0];
    const primaryFacultyName = primary ? (primaryFacultyByComponent.get(primary.id) ?? null) : null;
    const primaryVenueName = primary ? (primaryVenueByComponent.get(primary.id) ?? null) : null;
    return {
      id: w.id,
      name: w.name,
      short: shortLabel(w.name, w.shortName),
      code: w.code,
      credits: w.credits,
      color: w.color || '#6C5CE7',
      icon: w.icon,
      target: w.targetAttendance ?? 75,
      faculty: primaryFacultyName || null,
      venue: primaryVenueName || null,
      componentIds: comps.map((c) => c.id),
      componentTypes: comps.map((c) => c.type),
      att: countAttendance(records.filter((r) => r.workspaceId === w.id)),
      parts: [...new Set(comps.map((c) => c.type))].map((type) => {
        const ids = comps.filter((c) => c.type === type).map((c) => c.id);
        return { type, componentIds: ids, att: countAttendance(records.filter((r) => ids.includes(r.componentId))) };
      }),
    };
  });
  const courseById = new Map(courses.map((c) => [c.id, c]));
  const scopeIds = new Set(courses.map((c) => c.id));
  const venueByCourseId = new Map(courses.map((c) => [c.id, c.venue]));
  const statusByOcc = new Map(records.map((r) => [r.occurrenceId, r.status as AttStatus]));

  const { occurrences, rules } = buildWindowOccurrences({
    from,
    to,
    allWs,
    allComps,
    allRecurring,
    allVenueAssignments,
    allFacultyAssignments,
    facultyList,
    venueList,
    allDayRules,
    allExceptions,
    statusByOcc,
    scopeCourseIds: scopeIds,
    venueByCourseId,
  });

  const snapshot: Snapshot = {
    today, from, to,
    semester: active ? { id: active.id, name: active.name, number: active.number, startDate: normalizeDate(active.startDate) } : null,
    courses,
    courseById,
    occurrences,
    records: records.filter((r) => scopeIds.has(r.workspaceId)),
    tasks: allTasks
      .filter((t) => t.workspaceId === null || scopeIds.has(t.workspaceId))
      .map((t) => ({ id: t.id, title: t.title, type: t.type, dueDate: normalizeDate(t.dueDate), status: t.status, priority: t.priority, workspaceId: t.workspaceId })),
    files: allFiles.filter((f) => f.workspaceId === null || scopeIds.has(f.workspaceId)),
    portal: allPortal
      .filter((p, i, arr) => scopeIds.has(p.workspaceId) && arr.findIndex((q) => q.workspaceId === p.workspaceId) === i)
      .map((p) => ({ workspaceId: p.workspaceId, total: p.portalTotal, present: p.portalPresent, percent: p.portalPercent, checkedDate: p.checkedDate })),
    unread,
    dayRules: rules.map((r) => ({ id: r.id, date: r.date, kind: r.kind, followsWeekday: r.followsWeekday, reason: r.reason, note: r.note, borrowedDate: r.borrowedDate, borrowedMode: r.borrowedMode, linkedRuleId: r.linkedRuleId })),
  };

  const internals: SnapshotInternals = {
    workspaces: allWs,
    components: allComps,
    recurring: allRecurring,
    venueAssignments: allVenueAssignments,
    facultyAssignments: allFacultyAssignments,
    faculty: facultyList,
    venues: venueList,
    statusByOcc,
    venueByCourseId,
  };
  Object.defineProperty(snapshot, SNAPSHOT_DATA, { value: internals, enumerable: false });

  return snapshot;
}

/**
 * Component schedule and active faculty/venue metadata for a course, derived
 * directly from the already-loaded Snapshot rows without extra SQLite queries.
 */
export function courseComponentsOf(snapshot: Snapshot, courseId: number): CourseComponentMeta[] {
  const internals = (snapshot as Snapshot & { [SNAPSHOT_DATA]?: SnapshotInternals })[SNAPSHOT_DATA];
  if (!internals) return [];
  const comps = internals.components.filter((c) => c.workspaceId === courseId);
  return comps.map((comp) => ({
    id: comp.id,
    type: comp.type as 'theory' | 'lab' | 'tutorial',
    durationMinutes: comp.durationMinutes,
    activeFaculty: AssignmentResolutionService.getActiveFacultyAssignment(internals.facultyAssignments, comp.id, snapshot.today, comp.facultyId),
    activeVenue: AssignmentResolutionService.getActiveVenueAssignment(internals.venueAssignments, comp.id, snapshot.today),
    schedules: internals.recurring
      .filter((s) => s.componentId === comp.id)
      .map((s) => ({
        id: s.id,
        dayOfWeek: s.dayOfWeek,
        startTime: s.startTime,
        endTime: s.endTime,
      })),
  }));
}

/**
 * Schedule for an arbitrary window, enriched the same way as `loadSnapshot`.
 * Loads only schedule and attendance tables (never tasks, resources, portal, or notifications).
 * Pass `workspaceId` to scope to a single course, and optionally `baseSnapshot` to reuse
 * already-loaded course/component/schedule/attendance rows and query only window rules/exceptions.
 */
export async function loadWindow(
  from: string,
  to: string,
  today?: string,
  workspaceId?: number,
  baseSnapshot?: Snapshot,
): Promise<Occ[]> {
  if (from > to) return [];
  if (baseSnapshot) {
    if (from >= baseSnapshot.from && to <= baseSnapshot.to) {
      return baseSnapshot.occurrences.filter(
        (o) => o.date >= from && o.date <= to && (workspaceId == null || o.workspaceId === workspaceId),
      );
    }
    const internals = (baseSnapshot as Snapshot & { [SNAPSHOT_DATA]?: SnapshotInternals })[SNAPSHOT_DATA];
    if (internals) {
      const scopeCourseIds = workspaceId != null
        ? (baseSnapshot.courseById.has(workspaceId) ? new Set([workspaceId]) : new Set<number>())
        : new Set(baseSnapshot.courseById.keys());
      if (scopeCourseIds.size === 0) return [];

      const scopedWs = workspaceId != null
        ? internals.workspaces.filter((w) => w.id === workspaceId)
        : internals.workspaces;
      const scopedComps = workspaceId != null
        ? internals.components.filter((c) => c.workspaceId === workspaceId)
        : internals.components;
      const compIds = scopedComps.map((c) => c.id);
      if (compIds.length === 0) return [];
      const compIdSet = new Set(compIds);
      const scopedRecurring = workspaceId != null
        ? internals.recurring.filter((r) => compIdSet.has(r.componentId))
        : internals.recurring;

      const exceptionDateFilter = or(
        and(gte(scheduleExceptions.specificDate, from), lte(scheduleExceptions.specificDate, to)),
        and(gte(scheduleExceptions.targetDate, from), lte(scheduleExceptions.targetDate, to)),
      );
      const [allDayRules, allExceptions] = await Promise.all([
        db.select().from(dayRules).where(or(
          and(gte(dayRules.date, from), lte(dayRules.date, to)),
          eq(dayRules.borrowedMode, 'unsure'),
        )).all(),
        db.select().from(scheduleExceptions).where(
          workspaceId != null
            ? and(inArray(scheduleExceptions.componentId, compIds), exceptionDateFilter)
            : exceptionDateFilter,
        ).all(),
      ]);

      return buildWindowOccurrences({
        from,
        to,
        allWs: scopedWs,
        allComps: scopedComps,
        allRecurring: scopedRecurring,
        allVenueAssignments: internals.venueAssignments,
        allFacultyAssignments: internals.facultyAssignments,
        facultyList: internals.faculty,
        venueList: internals.venues,
        allDayRules,
        allExceptions,
        statusByOcc: internals.statusByOcc,
        scopeCourseIds,
        venueByCourseId: internals.venueByCourseId,
      }).occurrences;
    }
  }

  const todayStr = today ?? getLocalDateString(new Date());
  const [allSemesters, allWs] = await Promise.all([
    db.select().from(semesters).all(),
    workspaceId != null
      ? db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).all()
      : db.select().from(workspaces).all(),
  ]);

  const active = allSemesters.find((s) => s.isActive) ?? null;
  const inScope = active ? allWs.filter((w) => w.semesterId === active.id) : allWs;
  if (inScope.length === 0) return [];

  const inScopeIds = inScope.map((w) => w.id);
  const allComps = await db.select().from(courseComponents)
    .where(inArray(courseComponents.workspaceId, inScopeIds))
    .all();
  if (allComps.length === 0) return [];

  const compIds = allComps.map((c) => c.id);
  const [
    allRecurring,
    attRows,
    rawVenueAssignments,
    rawFacultyAssignments,
    venueList,
    facultyList,
    allDayRules,
    allExceptions,
  ] = await Promise.all([
    db.select().from(recurringSchedules).where(inArray(recurringSchedules.componentId, compIds)).all(),
    db.select({ occurrenceId: attendance.occurrenceId, status: attendance.status })
      .from(attendance).where(inArray(attendance.componentId, compIds)).all(),
    db.select().from(componentVenueAssignments).where(inArray(componentVenueAssignments.componentId, compIds)).all(),
    db.select().from(componentFacultyAssignments).where(inArray(componentFacultyAssignments.componentId, compIds)).all(),
    db.select().from(venues).all(),
    db.select().from(faculty).all(),
    db.select().from(dayRules).where(or(
      and(gte(dayRules.date, from), lte(dayRules.date, to)),
      eq(dayRules.borrowedMode, 'unsure'),
    )).all(),
    db.select().from(scheduleExceptions).where(and(
      inArray(scheduleExceptions.componentId, compIds),
      or(
        and(gte(scheduleExceptions.specificDate, from), lte(scheduleExceptions.specificDate, to)),
        and(gte(scheduleExceptions.targetDate, from), lte(scheduleExceptions.targetDate, to)),
      ),
    )).all(),
  ]);

  const venueNameById = new Map(venueList.map((v) => [v.id, v.name]));
  const facultyNameById = new Map(facultyList.map((f) => [f.id, f.name]));

  const allVenueAssignments: CalendarPreloadedData['venueAssignments'] = rawVenueAssignments.map((a) => ({
    id: a.id,
    componentId: a.componentId,
    venueId: venueNameById.has(a.venueId) ? a.venueId : null,
    venueName: venueNameById.get(a.venueId) ?? null,
    effectiveFrom: a.effectiveFrom,
    effectiveUntil: a.effectiveUntil,
  }));

  const allFacultyAssignments: CalendarPreloadedData['facultyAssignments'] = rawFacultyAssignments.map((a) => ({
    id: a.id,
    componentId: a.componentId,
    facultyId: facultyNameById.has(a.facultyId) ? a.facultyId : null,
    facultyName: facultyNameById.get(a.facultyId) ?? null,
    effectiveFrom: a.effectiveFrom,
    effectiveUntil: a.effectiveUntil,
  }));

  const { primaryVenueByComponent } = buildPrimaryAssignmentMaps(
    allFacultyAssignments,
    allVenueAssignments,
    todayStr,
  );

  const venueByCourseId = new Map<number, string | null>();
  for (const w of inScope) {
    const comps = allComps.filter((c) => c.workspaceId === w.id);
    const primary = comps.find((c) => c.type === 'theory') ?? comps[0];
    const primaryVenueName = primary ? (primaryVenueByComponent.get(primary.id) ?? null) : null;
    venueByCourseId.set(w.id, primaryVenueName || null);
  }

  const statusByOcc = new Map(attRows.map((a) => [a.occurrenceId, a.status as AttStatus]));
  const scopeCourseIds = new Set(inScopeIds);

  return buildWindowOccurrences({
    from,
    to,
    allWs: inScope,
    allComps,
    allRecurring,
    allVenueAssignments,
    allFacultyAssignments,
    facultyList,
    venueList,
    allDayRules,
    allExceptions,
    statusByOcc,
    scopeCourseIds,
    venueByCourseId,
  }).occurrences;
}

/**
 * Lightweight today-only loader for `suggestion()` in the create menu.
 * Reads only active-semester courses, today's schedule occurrences, and today's attendance marks.
 */
export async function loadTodaySuggestion(today?: string): Promise<SuggestionInput> {
  const todayStr = today ?? getLocalDateString(new Date());
  const [allSemesters, allWs] = await Promise.all([
    db.select().from(semesters).all(),
    db.select().from(workspaces).all(),
  ]);

  const active = allSemesters.find((s) => s.isActive) ?? null;
  const inScope = active ? allWs.filter((w) => w.semesterId === active.id) : allWs;
  const courseById = new Map(inScope.map((w) => [w.id, { short: shortLabel(w.name, w.shortName) }]));
  if (inScope.length === 0) return { today: todayStr, occurrences: [], courseById };

  const inScopeIds = inScope.map((w) => w.id);
  const comps = await db.select().from(courseComponents)
    .where(inArray(courseComponents.workspaceId, inScopeIds))
    .all();
  if (comps.length === 0) return { today: todayStr, occurrences: [], courseById };

  const compIds = comps.map((c) => c.id);
  const [recurring, rules, exceptions] = await Promise.all([
    db.select().from(recurringSchedules).where(inArray(recurringSchedules.componentId, compIds)).all(),
    db.select().from(dayRules).where(eq(dayRules.date, todayStr)).all(),
    db.select().from(scheduleExceptions).where(and(
      inArray(scheduleExceptions.componentId, compIds),
      or(
        eq(scheduleExceptions.specificDate, todayStr),
        eq(scheduleExceptions.targetDate, todayStr),
      ),
    )).all(),
  ]);

  const effective = CalendarService.computeSchedule(todayStr, todayStr, {
    workspaces: inScope,
    components: comps,
    recurring,
    venueAssignments: [],
    facultyAssignments: [],
    faculty: [],
    venues: [],
    dayRules: rules,
    unsureDates: new Set(),
    exceptions,
  });

  if (effective.length === 0) return { today: todayStr, occurrences: [], courseById };

  const occIds = effective.map((o) => o.id);
  const attRows = await db.select({ occurrenceId: attendance.occurrenceId, status: attendance.status })
    .from(attendance)
    .where(inArray(attendance.occurrenceId, occIds))
    .all();
  const statusByOcc = new Map(attRows.map((a) => [a.occurrenceId, a.status as AttStatus]));

  return {
    today: todayStr,
    occurrences: effective.map((o) => ({
      id: o.id,
      date: o.date,
      startTime: o.startTime,
      endTime: o.endTime,
      workspaceId: o.workspaceId,
      workspaceName: o.workspaceName,
      status: statusByOcc.get(o.id) ?? null,
    })),
    courseById,
  };
}
