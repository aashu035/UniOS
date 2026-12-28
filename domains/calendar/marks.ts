import { eq } from 'drizzle-orm';
import type { Q } from '../../core/db/atomic';
import { attendance } from '../attendance/model';
import { dayRules, scheduleExceptions } from './model';
import { CalendarService, type RunningScheduleInputs } from './service';

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const COUNTED = new Set(['present', 'absent', 'exempt']);
const WAS = /^was:(present|absent|exempt)$/;

/** The date a class id belongs to: `rec_<slot>_<date>` carries it; `ex_<id>` does not. */
const dateOfId = (id: string) => /_(\d{4}-\d{2}-\d{2})$/.exec(id)?.[1];

/**
 * Make every mark on `dates` agree with the effective schedule. A mark counts when
 * its class runs; when the class does not run (cancelled, day off, borrowed slot of
 * an undone follow) the mark is shadowed: Off, remembering `was:<status>`.
 *
 * Marks are never deleted, and the schedule is the only source of truth, so the order
 * in which changes were made and undone does not matter. Synchronous: call it inside
 * `atomic()` after writing the change, so the change and its marks commit together.
 */
export function reconcileMarks(q: Q, dates: Iterable<string>) {
  const days = new Set([...dates].filter((d) => d && ISO.test(d)));
  if (!days.size) return;

  // A moved class belongs to its own date and to the date it moved to: a change on
  // either one can start or stop it. Repeat until no move adds a date.
  const moves = q.select().from(scheduleExceptions).where(eq(scheduleExceptions.action, 'move')).all().filter((ex) => ex.targetDate);
  for (let grew = true; grew;) {
    grew = false;
    for (const ex of moves) {
      if (days.has(ex.specificDate) !== days.has(ex.targetDate!)) { days.add(ex.specificDate); days.add(ex.targetDate!); grew = true; }
    }
  }

  // Marks stored on these days, or whose class (rec_<slot>_<date>) belongs to one of them.
  // Legacy rows without an occurrence id are left alone: they cannot be matched to a class.
  const marks = q.select().from(attendance).all().filter((m) => {
    if (!m.occurrenceId) return false;
    const own = dateOfId(m.occurrenceId);
    return (own && days.has(own)) || (ISO.test(m.date) && days.has(m.date));
  });
  if (!marks.length) return;

  const sorted = [...new Set([...days, ...marks.map((m) => m.date).filter((d) => ISO.test(d))])].sort();
  const running = new Set(CalendarService.scheduleIn(q, sorted[0], sorted[sorted.length - 1]).map((o) => o.id));

  for (const m of marks) {
    const prev = WAS.exec(m.notes ?? '')?.[1];
    if (running.has(m.occurrenceId!)) {
      if (prev) q.update(attendance).set({ status: prev as 'present' | 'absent' | 'exempt', notes: null }).where(eq(attendance.id, m.id)).run();
    } else if (COUNTED.has(m.status)) {
      q.update(attendance).set({ status: 'cancelled', notes: `was:${m.status}` }).where(eq(attendance.id, m.id)).run();
    }
  }
}

/**
 * Reconcile every date a schedule change touches, plus marks still shadowed.
 * Runs at startup, so data saved by older versions (which could leave a mark
 * counting on a day off, or Off on a normal day) heals itself.
 */
export function reconcileAllMarks(q: Q) {
  const allDayRules = q.select().from(dayRules).all();
  const allExceptions = q.select().from(scheduleExceptions).all();
  const allAttendance = q.select().from(attendance).all();

  const dates = new Set<string>();
  for (const r of allDayRules) { dates.add(r.date); if (r.borrowedDate) dates.add(r.borrowedDate); }
  for (const e of allExceptions) { dates.add(e.specificDate); if (e.targetDate) dates.add(e.targetDate); }
  for (const m of allAttendance) {
    if (WAS.test(m.notes ?? '')) { dates.add(m.date); const own = dateOfId(m.occurrenceId ?? ''); if (own) dates.add(own); }
  }

  // Check close dates together and far-apart ones separately, so the schedule is never
  // expanded across months that have no changes.
  const sorted = [...dates].filter((d) => ISO.test(d)).sort();
  if (!sorted.length) return;

  const moves = allExceptions.filter((ex) => ex.action === 'move' && ex.targetDate);
  const marksByDate = new Map<string, (typeof attendance.$inferSelect)[]>();
  const addMarkToDate = (d: string, m: typeof attendance.$inferSelect) => {
    const list = marksByDate.get(d);
    if (list) list.push(m);
    else marksByDate.set(d, [m]);
  };
  for (const m of allAttendance) {
    if (!m.occurrenceId) continue;
    const own = dateOfId(m.occurrenceId);
    if (own) addMarkToDate(own, m);
    if (ISO.test(m.date) && m.date !== own) addMarkToDate(m.date, m);
  }

  let scheduleInputs: RunningScheduleInputs | null = null;

  const reconcileCluster = (group: string[]) => {
    const days = new Set(group);
    if (!days.size) return;

    for (let grew = true; grew;) {
      grew = false;
      for (const ex of moves) {
        if (days.has(ex.specificDate) !== days.has(ex.targetDate!)) {
          days.add(ex.specificDate);
          days.add(ex.targetDate!);
          grew = true;
        }
      }
    }

    const markSet = new Set<typeof attendance.$inferSelect>();
    for (const d of days) {
      const list = marksByDate.get(d);
      if (!list) continue;
      for (const m of list) markSet.add(m);
    }
    if (!markSet.size) return;

    if (!scheduleInputs) {
      scheduleInputs = CalendarService.loadRunningScheduleInputs(q, {
        dayRules: allDayRules,
        scheduleExceptions: allExceptions,
      });
    }

    const clusterDates = [...new Set([...days, ...[...markSet].map((m) => m.date).filter((d) => ISO.test(d))])].sort();
    const running = CalendarService.runningOccurrenceIdsIn(
      scheduleInputs,
      clusterDates[0],
      clusterDates[clusterDates.length - 1]
    );

    for (const m of markSet) {
      const prev = WAS.exec(m.notes ?? '')?.[1];
      if (running.has(m.occurrenceId!)) {
        if (prev) {
          const restored = prev as 'present' | 'absent' | 'exempt';
          q.update(attendance).set({ status: restored, notes: null }).where(eq(attendance.id, m.id)).run();
          m.status = restored;
          m.notes = null;
        }
      } else if (COUNTED.has(m.status)) {
        const shadowedNote = `was:${m.status}`;
        q.update(attendance).set({ status: 'cancelled', notes: shadowedNote }).where(eq(attendance.id, m.id)).run();
        m.status = 'cancelled';
        m.notes = shadowedNote;
      }
    }
  };

  let group: string[] = [];
  for (const d of sorted) {
    if (group.length && daysBetween(group[group.length - 1], d) > 14) { reconcileCluster(group); group = []; }
    group.push(d);
  }
  reconcileCluster(group);
}

const daysBetween = (a: string, b: string) => Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86400000);
