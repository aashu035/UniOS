import { createDeviceDb, counts } from '../testing/expoSqliteHarness';
import { CANONICAL_BACKUP_TABLES } from '../core/db/backupSchema';
import { validateBackupStructural } from '../core/db/backupValidation';

const mockDevice: { db?: any; expoDb?: any } = {};
jest.mock('../core/db/client', () => ({
  get db() { return mockDevice.db; },
  get expoDb() { return mockDevice.expoDb; },
}));

const deleteAllOwnFilesMock = jest.fn(async () => 0);
jest.mock('../core/fs/FileManager', () => ({
  FileManager: {
    deleteAllOwnFiles: () => deleteAllOwnFilesMock(),
  },
}));

const geminiSaveMock = jest.fn(async (_k: string | null) => {});
jest.mock('../core/settings/aiProviders', () => ({
  GeminiKey: {
    save: (k: string | null) => geminiSaveMock(k),
  },
}));

const prefsClearAllMock = jest.fn(() => {});
jest.mock('../core/settings/prefs', () => ({
  Prefs: {
    clearAll: () => prefsClearAllMock(),
  },
}));

const { exportBackup, importBackup } = require('../core/db/backup');
const { clearAllData } = require('../core/db/clearData');
const { atomic } = require('../core/db/atomic');

const CORE_TABLES = ['students', 'semesters', 'workspaces', 'course_components', 'tasks', 'resources', 'notifications'];

function emptyBackup(overrides: Record<string, unknown> = {}) {
  const tables: Record<string, any[]> = Object.fromEntries(CANONICAL_BACKUP_TABLES.map((t) => [t, []]));
  return {
    format: 'unios-backup',
    version: 2,
    exportedAt: '2026-10-14T00:00:00.000Z',
    tables,
    ...overrides,
  };
}

function seedBaseline(sqlite: any) {
  sqlite.exec(`
    INSERT INTO students (id, name, branch, current_semester) VALUES (1, 'Asha', 'CSE', 5);
    INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-07-01', 1);
    INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#1D61E7', 75);
    INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 1, 'theory', 60);
    INSERT INTO tasks (id, workspace_id, title, type, due_date, priority, status)
      VALUES (1, 1, 'Baseline Task', 'assignment', '2026-11-01', 'high', 'pending');
  `);
}

describe('backup validation and import/export edge cases', () => {
  beforeEach(() => {
    deleteAllOwnFilesMock.mockClear();
    geminiSaveMock.mockClear();
    prefsClearAllMock.mockClear();
  });

  describe('validateBackupStructural rejects corrupt and unsupported payloads', () => {
    it.each([
      ['empty string', '', /Failed to parse backup JSON/],
      ['truncated JSON', '{"format":"unios-backup"', /Failed to parse backup JSON/],
      ['null JSON', 'null', /Not a UniOS backup/],
      ['array JSON', '[]', /Not a UniOS backup/],
      ['wrong format', JSON.stringify(emptyBackup({ format: 'other-app' })), /Not a UniOS backup/],
      ['older version 1', JSON.stringify(emptyBackup({ version: 1 })), /version 1 is not supported/],
      ['newer version 99', JSON.stringify(emptyBackup({ version: 99 })), /version 99 is from a newer version/],
      ['missing tables object', JSON.stringify({ format: 'unios-backup', version: 2, exportedAt: '2026-10-14T00:00:00Z' }), /corrupted or missing required schema properties/],
    ])('rejects %s', (_label, payload, pattern) => {
      const res = validateBackupStructural(payload);
      expect(res.valid).toBe(false);
      expect(res.error).toMatch(pattern);
    });

    it('rejects a backup where a canonical table is not an array', () => {
      const bad = emptyBackup();
      (bad.tables as any).tasks = { id: 1 };
      const res = validateBackupStructural(JSON.stringify(bad));
      expect(res.valid).toBe(false);
      expect(res.error).toMatch(/missing canonical table array: tasks/);
    });
  });

  it('aborts importBackup when PRAGMA foreign_keys is disabled and preserves existing data', async () => {
    const h = createDeviceDb();
    mockDevice.db = h.db;
    mockDevice.expoDb = h.expoDb;
    seedBaseline(h.sqlite);

    const before = counts(h.sqlite, CORE_TABLES);
    const validPayload = await exportBackup();

    // Simulate unsafe DB state with foreign keys disabled
    h.sqlite.pragma('foreign_keys = OFF');
    await expect(importBackup(validPayload)).rejects.toThrow(/foreign_keys pragma is disabled/);

    h.sqlite.pragma('foreign_keys = ON');
    expect(counts(h.sqlite, CORE_TABLES)).toEqual(before);
    h.sqlite.close();
  });

  it('rolls back atomically when a mid-transaction insert violates a NOT NULL constraint', async () => {
    const h = createDeviceDb();
    mockDevice.db = h.db;
    mockDevice.expoDb = h.expoDb;
    seedBaseline(h.sqlite);

    const beforeStudents = h.sqlite.prepare('SELECT * FROM students').all();
    const beforeTasks = h.sqlite.prepare('SELECT * FROM tasks').all();

    // Valid structural & relational backup, but tasks[0].title is null (violates SQLite NOT NULL after parent tables were wiped and re-inserted)
    const broken = emptyBackup();
    broken.tables.students = [{ id: 2, name: 'Should Roll Back', branch: 'ECE', currentSemester: 3 }];
    broken.tables.semesters = [{ id: 10, number: 3, name: 'Sem 3', startDate: '2026-07-01', isActive: 1 }];
    broken.tables.workspaces = [{ id: 10, semesterId: 10, name: 'DBMS', color: '#000', targetAttendance: 75 }];
    broken.tables.tasks = [{ id: 10, workspaceId: 10, title: null, type: 'assignment', priority: 'high', status: 'pending' }];

    await expect(importBackup(JSON.stringify(broken))).rejects.toThrow(/NOT NULL constraint failed/);

    // Original rows must be completely intact
    expect(h.sqlite.prepare('SELECT * FROM students').all()).toEqual(beforeStudents);
    expect(h.sqlite.prepare('SELECT * FROM tasks').all()).toEqual(beforeTasks);
    expect(h.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    h.sqlite.close();
  });

  it('round-trips more than 50 rows across chunked batch inserts without data loss', async () => {
    const h = createDeviceDb();
    mockDevice.db = h.db;
    mockDevice.expoDb = h.expoDb;
    seedBaseline(h.sqlite);

    const insertTask = h.sqlite.prepare(
      `INSERT INTO tasks (id, workspace_id, title, type, due_date, priority, status) VALUES (?, 1, ?, 'assignment', '2026-11-15', 'medium', 'pending')`,
    );
    for (let i = 2; i <= 65; i++) {
      insertTask.run(i, `Task #${i}`);
    }

    const exported = await exportBackup();

    // Wipe DB and restore from exported payload
    await clearAllData();
    expect((h.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(0);

    await importBackup(exported);
    expect((h.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(65);
    expect((h.sqlite.prepare('SELECT title FROM tasks WHERE id = 65').get() as { title: string }).title).toBe('Task #65');
    expect(h.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    h.sqlite.close();
  });

  it('sanitizes hostile paths and links during full importBackup while keeping valid ones', async () => {
    const h = createDeviceDb();
    mockDevice.db = h.db;
    mockDevice.expoDb = h.expoDb;

    const validUpload = '3f2b8c1e-9d4a-4e7b-8c2d-1a2b3c4d5e6f.pdf';
    const payload = emptyBackup();
    payload.tables.students = [
      { id: 1, name: 'Student', branch: 'CSE', currentSemester: 5, heroPortraitUri: '../../SQLite/unios.db' },
    ];
    payload.tables.semesters = [{ id: 1, number: 5, name: 'Sem 5', startDate: '2026-07-01', isActive: 1 }];
    payload.tables.workspaces = [{ id: 1, semesterId: 1, name: 'OS', color: '#000', targetAttendance: 75 }];
    payload.tables.resources = [
      { id: 1, workspaceId: 1, title: 'Evil File', type: 'file', uri: 'file:///data/user/0/app/SQLite/unios.db' },
      { id: 2, workspaceId: 1, title: 'Valid Upload', type: 'file', uri: validUpload },
      { id: 3, workspaceId: 1, title: 'Valid Link', type: 'link', uri: 'https://example.edu/notes' },
    ];
    payload.tables.notifications = [
      { id: 1, title: 'Phish', message: 'Click', type: 'system', actionUrl: 'https://evil.example/steal' },
      { id: 2, title: 'Safe', message: 'Open', type: 'system', actionUrl: '/(main)/today' },
    ];

    await importBackup(JSON.stringify(payload));

    expect((h.sqlite.prepare('SELECT hero_portrait_uri FROM students WHERE id = 1').get() as any).hero_portrait_uri).toBeNull();
    expect((h.sqlite.prepare('SELECT uri FROM resources WHERE id = 1').get() as any).uri).toBeNull();
    expect((h.sqlite.prepare('SELECT uri FROM resources WHERE id = 2').get() as any).uri).toBe(validUpload);
    expect((h.sqlite.prepare('SELECT uri FROM resources WHERE id = 3').get() as any).uri).toBe('https://example.edu/notes');
    expect((h.sqlite.prepare('SELECT action_url FROM notifications WHERE id = 1').get() as any).action_url).toBeNull();
    expect((h.sqlite.prepare('SELECT action_url FROM notifications WHERE id = 2').get() as any).action_url).toBe('/(main)/today');
    h.sqlite.close();
  });

  it('atomic() rejects async callbacks so writes cannot escape the transaction', () => {
    const h = createDeviceDb();
    mockDevice.db = h.db;
    mockDevice.expoDb = h.expoDb;

    expect(() =>
      atomic(async () => {
        return 'nope';
      }),
    ).toThrow(/callback must be synchronous/);

    h.sqlite.close();
  });
});

describe('clearAllData edge cases', () => {
  beforeEach(() => {
    deleteAllOwnFilesMock.mockClear();
    geminiSaveMock.mockClear();
    prefsClearAllMock.mockClear();
  });

  it('also wipes attendance_0014_duplicate_archive rows', async () => {
    const h = createDeviceDb();
    mockDevice.db = h.db;
    mockDevice.expoDb = h.expoDb;
    seedBaseline(h.sqlite);

    h.sqlite.exec(`
      INSERT INTO attendance_0014_duplicate_archive (id, component_id, occurrence_id, date, status)
        VALUES (1, 1, 'rec_1_2026-10-01', '2026-10-01', 'present');
    `);
    expect((h.sqlite.prepare('SELECT COUNT(*) AS n FROM attendance_0014_duplicate_archive').get() as { n: number }).n).toBe(1);

    await clearAllData();

    expect((h.sqlite.prepare('SELECT COUNT(*) AS n FROM attendance_0014_duplicate_archive').get() as { n: number }).n).toBe(0);
    expect(deleteAllOwnFilesMock).toHaveBeenCalledTimes(1);
    expect(geminiSaveMock).toHaveBeenCalledWith(null);
    expect(prefsClearAllMock).toHaveBeenCalledTimes(1);
    h.sqlite.close();
  });

  it('rolls back DB tables and skips deleting files, Gemini key, and prefs when the DB wipe fails', async () => {
    const h = createDeviceDb();
    mockDevice.db = h.db;
    mockDevice.expoDb = h.expoDb;
    seedBaseline(h.sqlite);

    const before = counts(h.sqlite, CORE_TABLES);

    // Trigger an error on the archive delete inside the same atomic() transaction
    h.sqlite.exec(`
      CREATE TRIGGER block_archive_delete
      BEFORE DELETE ON attendance_0014_duplicate_archive
      BEGIN
        SELECT RAISE(ABORT, 'simulated disk error');
      END;
      INSERT INTO attendance_0014_duplicate_archive (id, component_id, occurrence_id, date, status)
        VALUES (1, 1, 'rec_1_2026-10-01', '2026-10-01', 'present');
    `);

    await expect(clearAllData()).rejects.toThrow(/Failed to run the query.*attendance_0014_duplicate_archive/);

    // Earlier table deletes inside the transaction must have rolled back
    expect(counts(h.sqlite, CORE_TABLES)).toEqual(before);
    expect(deleteAllOwnFilesMock).not.toHaveBeenCalled();
    expect(geminiSaveMock).not.toHaveBeenCalled();
    expect(prefsClearAllMock).not.toHaveBeenCalled();
    h.sqlite.close();
  });

  it('succeeds idempotently on an already-empty database', async () => {
    const h = createDeviceDb();
    mockDevice.db = h.db;
    mockDevice.expoDb = h.expoDb;

    await expect(clearAllData()).resolves.toBeUndefined();
    await expect(clearAllData()).resolves.toBeUndefined();
    expect(deleteAllOwnFilesMock).toHaveBeenCalledTimes(2);
    expect(geminiSaveMock).toHaveBeenCalledTimes(2);
    expect(prefsClearAllMock).toHaveBeenCalledTimes(2);
    h.sqlite.close();
  });
});
