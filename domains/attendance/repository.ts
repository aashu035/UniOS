import { db } from '../../core/db/client';
import { attendance, portalAttendance } from './model';
import { eq, desc, and } from 'drizzle-orm';
import { getLocalDateString } from '../../core/utils/date';

/** Present and absent can only be known once the day has come; leave and Off can be known ahead. */
function refuseFuture(date: string, status: string) {
  if ((status === 'present' || status === 'absent') && date.slice(0, 10) > getLocalDateString()) {
    throw new Error("That class hasn't happened yet, so it can't be marked present or absent.");
  }
}

export class AttendanceRepository {
  static async getAttendanceHistory(workspaceId: number) {
    const { courseComponents } = require('../workspace/model');
    return await db.select({
      id: attendance.id,
      occurrenceId: attendance.occurrenceId,
      componentId: attendance.componentId,
      componentType: courseComponents.type,
      date: attendance.date,
      status: attendance.status,
      markedAt: attendance.markedAt,
      notes: attendance.notes,
    })
      .from(attendance)
      .innerJoin(courseComponents, eq(attendance.componentId, courseComponents.id))
      .where(eq(courseComponents.workspaceId, workspaceId))
      .orderBy(desc(attendance.date));
  }

  static async markAttendance(
    workspaceId: number, 
    date: string, 
    status: 'present' | 'absent' | 'cancelled' | 'holiday' | 'exempt', 
    occurrenceKey: string,
    componentId: number,
    notes?: string
  ) {
    refuseFuture(date, status);
    const { CalendarService } = require('../calendar/service');
    // Security: Validate the occurrence actually exists for this component and date
    const eligible = await CalendarService.getEffectiveSchedule(date, date);
    let validOccurrence = eligible.find((e: any) => e.id === occurrenceKey && e.componentId === componentId);

    // A regular class cancelled for that day is dropped from the schedule but is still a
    // real slot; it can carry a mark (usually Off), e.g. when undoing "Remove mark".
    if (!validOccurrence) {
      const m = /^rec_(\d+)_(\d{4}-\d{2}-\d{2})$/.exec(occurrenceKey);
      if (m && m[2] === date) {
        const { recurringSchedules, scheduleExceptions } = require('../calendar/model');
        const rec = await db.select().from(recurringSchedules).where(eq(recurringSchedules.id, Number(m[1]))).get();
        const cancelled = rec && rec.componentId === componentId && await db.select().from(scheduleExceptions)
          .where(and(eq(scheduleExceptions.recurringScheduleId, rec.id), eq(scheduleExceptions.specificDate, date), eq(scheduleExceptions.action, 'cancel'))).get();
        if (cancelled) validOccurrence = { componentId, date };
      }
    }

    if (!validOccurrence) {
      throw new Error(`SECURITY_VIOLATION: Occurrence ${occurrenceKey} is not valid for component ${componentId} on ${date}`);
    }

    const finalComponentId = validOccurrence.componentId;

    const result = await db.insert(attendance).values({
      componentId: finalComponentId,
      occurrenceId: occurrenceKey,
      identityStatus: 'resolved',
      date: validOccurrence.date,
      status,
      notes: notes || null,
    }).onConflictDoUpdate({
      target: [attendance.occurrenceId],
      set: { status, identityStatus: 'resolved', notes: notes || null }
    }).returning();
    
    return result[0];
  }

  /**
   * Change the status of a mark that already exists. No schedule check: the class
   * was valid when first marked, and its slot may since have moved, been cancelled
   * or been edited. Returns false when there is no mark to change.
   */
  static async updateExistingStatus(occurrenceId: string, status: 'present' | 'absent' | 'cancelled' | 'holiday' | 'exempt', notes?: string | null): Promise<boolean> {
    const existing = await db.select({ date: attendance.date }).from(attendance).where(eq(attendance.occurrenceId, occurrenceId)).get();
    if (existing) refuseFuture(existing.date, status);
    const rows = await db.update(attendance)
      .set({ status, ...(notes !== undefined ? { notes } : {}) })
      .where(eq(attendance.occurrenceId, occurrenceId))
      .returning();
    return rows.length > 0;
  }

  static async deleteAttendance(occurrenceId: string) {
    const result = await db.delete(attendance)
      .where(eq(attendance.occurrenceId, occurrenceId))
      .returning();
      
    return result[0];
  }
}
