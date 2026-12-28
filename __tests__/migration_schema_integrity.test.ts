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

function seedHierarchy(sqlite: Database.Database) {
  sqlite.exec(`
    INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-07-01', 1);
    INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#1D61E7', 75);
    INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 1, 'theory', 60);
    INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES (1, 1, 1, '09:00', '10:00');
    INSERT INTO schedule_exceptions (id, component_id, recurring_schedule_id, specific_date, action, reason)
      VALUES (1, 1, 1, '2026-10-05', 'cancel', 'Seminar');
    INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status)
      VALUES (1, 'rec_1_2026-10-05', 'resolved', '2026-10-05', 'present');
    INSERT INTO tasks (id, workspace_id, title, type, priority, status)
      VALUES (1, 1, 'Lab Report', 'lab', 'medium', 'pending');
    INSERT INTO resources (id, workspace_id, title, type, uri)
      VALUES (1, 1, 'Syllabus', 'link', 'https://example.edu/syllabus');
    INSERT INTO workspace_timeline (id, workspace_id, event_type, title)
      VALUES (1, 1, 'milestone', 'Processes');
  `);
}

function countOf(sqlite: Database.Database, table: string): number {
  return (sqlite.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;
}

describe('SQLite migrations and schema integrity (multi-branch decision tree)', () => {
  it('Branch 1: clean fresh migration -> schema completeness -> idempotent re-run on empty and populated DBs', () => {
    const journal = JSON.parse(fs.readFileSync(JOURNAL_PATH, 'utf8')) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    const sqlite = createMigratedDb();

    // Branch 1A: fresh DB matches journal count and contains every canonical + archive table
    expect(countOf(sqlite, '__drizzle_migrations')).toBe(journal.entries.length);
    const tables = new Set(
      (sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    for (const table of CANONICAL_BACKUP_TABLES) {
      expect(tables.has(table)).toBe(true);
    }
    expect(tables.has('attendance_0014_duplicate_archive')).toBe(true);

    // Branch 1B: idempotent re-run on empty DB
    sqlite.pragma('foreign_keys = OFF');
    expect(() => migrate(drizzle(sqlite), { migrationsFolder: MIGRATIONS_DIR })).not.toThrow();
    sqlite.pragma('foreign_keys = ON');
    expect(countOf(sqlite, '__drizzle_migrations')).toBe(journal.entries.length);

    // Branch 1C: populate DB, then re-run migrate(); existing data must survive intact
    seedHierarchy(sqlite);
    const beforeAttendance = sqlite.prepare('SELECT * FROM attendance').all();
    const beforeTasks = sqlite.prepare('SELECT * FROM tasks').all();

    sqlite.pragma('foreign_keys = OFF');
    expect(() => migrate(drizzle(sqlite), { migrationsFolder: MIGRATIONS_DIR })).not.toThrow();
    sqlite.pragma('foreign_keys = ON');

    expect(countOf(sqlite, '__drizzle_migrations')).toBe(journal.entries.length);
    expect(sqlite.prepare('SELECT * FROM attendance').all()).toEqual(beforeAttendance);
    expect(sqlite.prepare('SELECT * FROM tasks').all()).toEqual(beforeTasks);
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    sqlite.close();
  });

  it('Branch 2: adversarial FK & unique constraint enforcement across parent-child tables', () => {
    const sqlite = createMigratedDb();

    // Orphan inserts across every core child table must fail under PRAGMA foreign_keys = ON
    const invalidInserts = [
      `INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 999, 'OS', '#000', 75)`,
      `INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 999, 'theory', 60)`,
      `INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES (1, 999, 1, '09:00', '10:00')`,
      `INSERT INTO schedule_exceptions (id, component_id, recurring_schedule_id, specific_date, action) VALUES (1, 999, 999, '2026-10-05', 'cancel')`,
      `INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status) VALUES (999, 'rec_1_2026-10-01', 'resolved', '2026-10-01', 'present')`,
      `INSERT INTO tasks (workspace_id, title, type, priority, status) VALUES (999, 'HW 1', 'assignment', 'high', 'pending')`,
      `INSERT INTO resources (workspace_id, title, type, uri) VALUES (999, 'Notes', 'link', 'https://example.edu')`,
      `INSERT INTO workspace_timeline (workspace_id, event_type, title) VALUES (999, 'milestone', 'Intro')`,
    ];

    for (const sqlStmt of invalidInserts) {
      expect(() => sqlite.exec(sqlStmt)).toThrow(/FOREIGN KEY constraint failed/);
    }

    // Seed valid parent chain and test UNIQUE / PK constraints
    seedHierarchy(sqlite);
    sqlite.exec(`
      INSERT INTO day_rules (date, kind, reason, created_at)
        VALUES ('2026-10-01', 'off', 'Holiday', '2026-10-01T00:00:00Z');
    `);

    expect(() =>
      sqlite.exec(`
        INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status)
          VALUES (1, 'rec_1_2026-10-05', 'resolved', '2026-10-05', 'absent');
      `),
    ).toThrow(/UNIQUE constraint failed/);

    expect(() =>
      sqlite.exec(`
        INSERT INTO day_rules (date, kind, reason, created_at)
          VALUES ('2026-10-01', 'follow', 'Swap', '2026-10-01T00:00:00Z');
      `),
    ).toThrow(/UNIQUE constraint failed|PRIMARY KEY constraint failed/);

    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    sqlite.close();
  });

  it('Branch 3: cascade deletes vs protected parent deletes across the workspace subtree', () => {
    const sqlite = createMigratedDb();
    seedHierarchy(sqlite);

    // Branch 3A: deleting a referenced semester must fail without modifying any child rows
    expect(() => sqlite.exec('DELETE FROM semesters WHERE id = 1')).toThrow(/FOREIGN KEY constraint failed/);
    expect(countOf(sqlite, 'workspaces')).toBe(1);
    expect(countOf(sqlite, 'attendance')).toBe(1);

    // Branch 3B: deleting the workspace cascades cleanly to all child tables
    sqlite.exec('DELETE FROM workspaces WHERE id = 1');
    for (const child of [
      'course_components',
      'recurring_schedules',
      'schedule_exceptions',
      'attendance',
      'tasks',
      'resources',
      'workspace_timeline',
    ]) {
      expect(countOf(sqlite, child)).toBe(0);
    }

    // Branch 3C: once unreferenced, semester deletion succeeds cleanly
    expect(() => sqlite.exec('DELETE FROM semesters WHERE id = 1')).not.toThrow();
    expect(countOf(sqlite, 'semesters')).toBe(0);
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    sqlite.close();
  });

  it('Branch 4: recovery behavior after mid-transaction failure and orphan-row detection/cleanup', () => {
    const sqlite = createMigratedDb();
    seedHierarchy(sqlite);

    // Branch 4A: failed mid-transaction batch rolls back completely and allows subsequent valid writes
    const failingBatch = sqlite.transaction(() => {
      sqlite.exec(`INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (2, 6, 'Sem 6', '2027-01-01', 0)`);
      // Trigger FK failure mid-transaction
      sqlite.exec(`INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (2, 9999, 'Broken', '#000', 75)`);
    });
    expect(() => failingBatch()).toThrow(/FOREIGN KEY constraint failed/);
    expect(countOf(sqlite, 'semesters')).toBe(1);
    expect(countOf(sqlite, 'workspaces')).toBe(1);

    // Subsequent valid transaction succeeds cleanly after rollback
    sqlite.exec(`INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (2, 6, 'Sem 6', '2027-01-01', 0)`);
    expect(countOf(sqlite, 'semesters')).toBe(2);

    // Branch 4B: simulate legacy/external write with foreign_keys = OFF leaving an orphan row,
    // verify PRAGMA foreign_key_check detects it, and verify cleanup recovers clean state
    sqlite.pragma('foreign_keys = OFF');
    sqlite.exec(`INSERT INTO tasks (id, workspace_id, title, type, priority, status) VALUES (99, 777, 'Orphan Task', 'assignment', 'low', 'pending')`);
    sqlite.pragma('foreign_keys = ON');

    const violations = sqlite.prepare('PRAGMA foreign_key_check').all() as Array<{ table: string; rowid: number }>;
    expect(violations.length).toBe(1);
    expect(violations[0].table).toBe('tasks');

    // Recover by removing the orphan row
    sqlite.exec('DELETE FROM tasks WHERE id = 99');
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    sqlite.close();
  });
});
