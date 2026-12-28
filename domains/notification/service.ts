import { NotificationRepository, NotificationType } from './repository';
import { getLocalDateString } from '../../core/utils/date';

/**
 * NotificationService — producers for the notification domain.
 *
 * A "producer" is a domain event that creates a notification. Producers are
 * called from write paths (e.g. AttendanceRepository.markAttendance) and from
 * the home screen (on-launch scan for overdue tasks).
 *
 * Invariants:
 *   - All producers are idempotent-ish: they create one notification per call.
 *     Callers should NOT call a producer in a loop with the same args.
 *   - The notification table can grow unbounded; `cleanup()` prunes old rows.
 *   - This service does NOT enforce deduplication of "overdue" notifications
 *     across app launches (that would require a per-task "last notified" marker).
 *     For now, the home screen onLaunchScan produces one notification per
 *     overdue task per launch, which is acceptable for the current UX.
 */
export class NotificationService {
  // ─── Producers ──────────────────────────────────────────────────────────

  /**
   * A task crossed its due date and is still pending.
   * Triggered on app launch (home screen) for all currently-overdue tasks.
   */
  static async taskOverdue(task: { id: number; title: string; dueDate: string | null; workspaceId?: number }) {
    return NotificationRepository.create({
      title: 'Task overdue',
      message: `“${task.title}” was due ${task.dueDate ?? 'recently'}.`,
      type: 'warning',
      actionUrl: task.workspaceId ? `/course/${task.workspaceId}` : '/(main)/work',
    });
  }

  /**
   * A task was just marked as completed/submitted by the user.
   * Triggered from domains/academic/actions.ts:setTaskDone and TaskService.updateTaskStatus.
   */
  static async taskCompleted(task: { id: number; title: string; workspaceId?: number }) {
    // Not an alert: the screen already confirms it, and one alert per tap buried the
    // ones that matter (21 unread after a few minutes of marking). Kept for callers.
    return null;
  }

  /**
   * A new task was created. Triggered from app/task/add.tsx.
   * Keeps a low-signal trail so the inbox isn't empty after the first action.
   */
  static async taskCreated(task: { id: number; title: string; workspaceId: number }) {
    // Not an alert: the screen already confirms it, and one alert per tap buried the
    // ones that matter (21 unread after a few minutes of marking). Kept for callers.
    return null;
  }

  /**
   * Attendance was marked for a class. Triggered from the attendance hero.
   */
  static async attendanceMarked(occurrence: { componentType: string; date: string; status: string; workspaceId: number }) {
    // Not an alert: the screen already confirms it, and one alert per tap buried the
    // ones that matter (21 unread after a few minutes of marking). Kept for callers.
    return null;
  }

  // ─── On-launch scan ────────────────────────────────────────────────────

  /**
   * Called once when the home screen mounts. Scans for overdue tasks and
   * produces one notification per overdue task. The home screen refreshes
   * its unread count after this returns, so the bell dot lights up honestly.
   */
  static async onLaunchScan() {
    try {
      // Lazy import to avoid a hard dependency on the task domain in case
      // the task domain is ever removed.
      const { TaskRepository } = require('../task/repository');
      const today = getLocalDateString(new Date());
      const overdue = await TaskRepository.getTasksDueSoon();
      // getTasksDueSoon returns tasks with dueDate <= today and status='pending'
      let created = 0;
      for (const t of overdue) {
        if (t.dueDate && t.dueDate <= today) {
          await NotificationService.taskOverdue({
            id: t.id,
            title: t.title,
            dueDate: t.dueDate,
            workspaceId: t.workspaceId,
          });
          created++;
        }
      }
      return created;
    } catch (e) {
      // Never crash the home screen on a notification failure.
      console.warn('NotificationService.onLaunchScan failed:', e);
      return 0;
    }
  }

  // ─── Maintenance ────────────────────────────────────────────────────────

  /**
   * Prune notifications older than 30 days. Safe to call from any screen;
   * failures are swallowed.
   */
  static async cleanup(daysAgo = 30) {
    try {
      return await NotificationRepository.deleteOlderThan(daysAgo);
    } catch (e) {
      console.warn('NotificationService.cleanup failed:', e);
      return [];
    }
  }

  /**
   * Launch-time notification sync used by Today: scans overdue tasks and prunes
   * expired notifications, and only queries unread count when rows were actually
   * created or deleted. Returns `unread: null` on no-op so callers skip redundant refreshes.
   */
  static async syncOnLaunch(daysAgo = 30): Promise<{ created: number; deleted: number; unread: number | null }> {
    const [scan, clean] = await Promise.allSettled([
      NotificationService.onLaunchScan(),
      NotificationService.cleanup(daysAgo),
    ]);
    const created = scan.status === 'fulfilled' ? scan.value : 0;
    const deleted = clean.status === 'fulfilled' ? clean.value.length : 0;
    if (created > 0 || deleted > 0) {
      const unread = await NotificationRepository.countUnread().catch(() => null);
      return { created, deleted, unread };
    }
    return { created, deleted, unread: null };
  }
}


/** Older alerts link to screens that were replaced; send them to the new ones. */
export function modernLink(url: string): string {
  const m = /^\/workspace\/(\d+)(\/attendance)?\/?$/.exec(url);
  return m ? `/course/${m[1]}` : url;
}
