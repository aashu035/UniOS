import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { CANONICAL_BACKUP_TABLES } from '../core/db/backupSchema';

const MIGRATIONS_DIR = path.join(__dirname, '../drizzle');
const JOURNAL_PATH = path.join(MIGRATIONS_DIR, 'meta/_journal.json');

function createMigratedDb() {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = OFF');
  migrate(drizzle(sqlite), { migrationsFolder: MIGRATIONS_DIR });
  sqlite.pragma('foreign_keys = ON');
  return sqlite;
}

describe('SQLite migrations and schema integrity', () => {
  it('applies every journaled migration cleanly from scratch and is idempotent on re-run', () => {
    const journal = JSON.parse(fs.readFileSync(JOURNAL_PATH, 'utf8')) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    const sqlite = createMigratedDb();

    const appliedFirst = sqlite.prepare('SELECT COUNT(*) AS n FROM __drizzle_migrations').get() as { n: number };
    expect(appliedFirst.n).toBe(journal.entries.length);

    // Re-running migrate on an already up-to-date DB must succeed without duplicating migration rows.
    sqlite.pragma('foreign_keys = OFF');
    expect(() => migrate(drizzle(sqlite), { migrationsFolder: MIGRATIONS_DIR })).not.toThrow();
    sqlite.pragma('foreign_keys = ON');

    const appliedSecond = sqlite.prepare('SELECT COUNT(*) AS n FROM __drizzle_migrations').get() as { n: number };
    expect(appliedSecond.n).toBe(journal.entries.length);
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    sqlite.close();
  });

  it('creates every canonical backup table plus the 0014 duplicate archive table', () => {
    const sqlite = createMigratedDb();
    const tables = new Set(
      (sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );

    for (const table of CANONICAL_BACKUP_TABLES) {
      expect(tables.has(table)).toBe(true);
    }
    expect(tables.has('attendance_0014_duplicate_archive')).toBe(true);

    sqlite.close();
  });

  it('enforces foreign key constraints across parent-child tables', () => {
    const sqlite = createMigratedDb();

    // Workspace referencing non-existent semester
    expect(() =>
      sqlite.exec(`INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 999, 'OS', '#000', 75)`),
    ).toThrow(/FOREIGN KEY constraint failed/);

    // Course component referencing non-existent workspace
    expect(() =>
      sqlite.exec(`INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 999, 'theory', 60)`),
    ).toThrow(/FOREIGN KEY constraint failed/);

    // Recurring schedule referencing non-existent component
    expect(() =>
      sqlite.exec(`INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES (1, 999, 1, '09:00', '10:00')`),
    ).toThrow(/FOREIGN KEY constraint failed/);

    // Attendance referencing non-existent component
    expect(() =>
      sqlite.exec(`INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status) VALUES (999, 'rec_1_2026-10-01', 'resolved', '2026-10-01', 'present')`),
    ).toThrow(/FOREIGN KEY constraint failed/);

    // Task referencing non-existent workspace
    expect(() =>
      sqlite.exec(`INSERT INTO tasks (workspace_id, title, type, priority, status) VALUES (999, 'HW 1', 'assignment', 'high', 'pending')`),
    ).toThrow(/FOREIGN KEY constraint failed/);

    sqlite.close();
  });

  it('enforces unique constraints on attendance.occurrence_id and day_rules.date', () => {
    const sqlite = createMigratedDb();
    sqlite.exec(`
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-07-01', 1);
      INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#000', 75);
      INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 1, 'theory', 60);
      INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status)
        VALUES (1, 'rec_1_2026-10-01', 'resolved', '2026-10-01', 'present');
      INSERT INTO day_rules (date, kind, reason, created_at)
        VALUES ('2026-10-01', 'off', 'Holiday', '2026-10-01T00:00:00Z');
    `);

    expect(() =>
      sqlite.exec(`
        INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status)
          VALUES (1, 'rec_1_2026-10-01', 'resolved', '2026-10-01', 'absent');
      `),
    ).toThrow(/UNIQUE constraint failed/);

    expect(() =>
      sqlite.exec(`
        INSERT INTO day_rules (date, kind, reason, created_at)
          VALUES ('2026-10-01', 'follow', 'Swap', '2026-10-01T00:00:00Z');
      `),
    ).toThrow(/UNIQUE constraint failed|PRIMARY KEY constraint failed/);

    sqlite.close();
  });

  it('cascades workspace deletion to child records and blocks deleting a referenced semester', () => {
    const sqlite = createMigratedDb();
    sqlite.exec(`
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-07-01', 1);
      INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#000', 75);
      INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 1, 'theory', 60);
      INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES (1, 1, 1, '09:00', '10:00');
      INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status)
        VALUES (1, 'rec_1_2026-10-05', 'resolved', '2026-10-05', 'present');
      INSERT INTO tasks (id, workspace_id, title, type, priority, status)
        VALUES (1, 1, 'Lab Report', 'lab', 'medium', 'pending');
    `);

    // Semester cannot be deleted while a workspace references it
    expect(() => sqlite.exec('DELETE FROM semesters WHERE id = 1')).toThrow(/FOREIGN KEY constraint failed/);

    // Deleting the workspace cascades to components, recurring schedules, attendance, and tasks
    sqlite.exec('DELETE FROM workspaces WHERE id = 1');
    expect((sqlite.prepare('SELECT COUNT(*) AS n FROM course_components').get() as { n: number }).n).toBe(0);
    expect((sqlite.prepare('SELECT COUNT(*) AS n FROM recurring_schedules').get() as { n: number }).n).toBe(0);
    expect((sqlite.prepare('SELECT COUNT(*) AS n FROM attendance').get() as { n: number }).n).toBe(0);
    expect((sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(0);

    // Now semester can be deleted cleanly
    expect(() => sqlite.exec('DELETE FROM semesters WHERE id = 1')).not.toThrow();
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    sqlite.close();
  });
});
