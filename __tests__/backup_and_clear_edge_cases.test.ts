import * as fc from 'fast-check';
import { createDeviceDb, counts } from '../testing/expoSqliteHarness';
import { CANONICAL_BACKUP_TABLES, OPTIONAL_BACKUP_TABLES } from '../core/db/backupSchema';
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

const CORE_TABLES = [
  'students',
  'semesters',
  'workspaces',
  'course_components',
  'recurring_schedules',
  'tasks',
  'resources',
  'notifications',
  'workspace_timeline',
];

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

function seedDatasetA(sqlite: any) {
  sqlite.exec(`
    INSERT INTO students (id, name, branch, current_semester) VALUES (1, 'Asha', 'CSE', 5);
    INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-07-01', 1);
    INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#1D61E7', 75);
    INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 1, 'theory', 60);
    INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES (1, 1, 1, '09:00', '10:00');
    INSERT INTO tasks (id, workspace_id, title, type, due_date, priority, status)
      VALUES (1, 1, 'Dataset A Task', 'assignment', '2026-11-01', 'high', 'pending');
    INSERT INTO workspace_timeline (id, workspace_id, event_type, title)
      VALUES (1, 1, 'milestone', 'Scheduling');
  `);
}

function makeDatasetBPayload() {
  const b = emptyBackup();
  b.tables.students = [{ id: 2, name: 'Rohan', branch: 'ECE', currentSemester: 3 }];
  b.tables.semesters = [{ id: 2, number: 3, name: 'Sem 3', startDate: '2026-08-01', isActive: 1 }];
  b.tables.workspaces = [{ id: 2, semesterId: 2, name: 'Signals', color: '#10B981', targetAttendance: 80 }];
  b.tables.course_components = [{ id: 2, workspaceId: 2, type: 'lab', durationMinutes: 120 }];
  b.tables.tasks = [
    { id: 20, workspaceId: 2, title: 'Dataset B Lab', type: 'lab', dueDate: '2026-12-01', priority: 'medium', status: 'pending' },
  ];
  return JSON.stringify(b);
}

function snapshotTables(sqlite: any, tableList: readonly string[] = CANONICAL_BACKUP_TABLES) {
  const out: Record<string, any[]> = {};
  for (const t of tableList) {
    out[t] = sqlite.prepare(`SELECT * FROM "${t}"`).all();
  }
  return out;
}

describe('backup & clearData adversarial decision-tree suite', () => {
  beforeEach(() => {
    deleteAllOwnFilesMock.mockClear();
    geminiSaveMock.mockClear();
    prefsClearAllMock.mockClear();
  });

  describe('Branch A: corrupt/truncated JSON, missing required tables/fields, and version mismatches', () => {
    it('rejects truncated JSON at multiple cut points and malformed root shapes', () => {
      const validStr = JSON.stringify(emptyBackup());
      const truncations = [
        '',
        '{',
        validStr.slice(0, 12),
        validStr.slice(0, Math.floor(validStr.length / 2)),
        validStr.slice(0, validStr.length - 1),
      ];
      for (const sample of truncations) {
        const res = validateBackupStructural(sample);
        expect(res.valid).toBe(false);
        expect(res.error).toMatch(/Failed to parse backup JSON/);
      }

      for (const badRoot of ['null', '[]', '123', '"hello"', 'true']) {
        const res = validateBackupStructural(badRoot);
        expect(res.valid).toBe(false);
        expect(res.error).toMatch(/Not a UniOS backup/);
      }
    });

    it('rejects wrong format, missing tables object, and unsupported versions (old & future)', () => {
      expect(validateBackupStructural(JSON.stringify(emptyBackup({ format: 'other-app' }))).valid).toBe(false);
      expect(validateBackupStructural(JSON.stringify({ format: 'unios-backup', version: 2, exportedAt: '2026-10-14T00:00:00Z' })).error)
        .toMatch(/corrupted or missing required schema properties/);
      expect(validateBackupStructural(JSON.stringify(emptyBackup({ version: 1 }))).error).toMatch(/version 1 is not supported/);
      expect(validateBackupStructural(JSON.stringify(emptyBackup({ version: 99 }))).error).toMatch(/version 99 is from a newer version/);
    });

    it('rejects missing required canonical tables while allowing optional tables to be omitted', () => {
      for (const table of CANONICAL_BACKUP_TABLES) {
        const payload = emptyBackup();
        delete (payload.tables as any)[table];
        const res = validateBackupStructural(JSON.stringify(payload));
        if (OPTIONAL_BACKUP_TABLES.includes(table)) {
          expect(res.valid).toBe(true);
          expect(res.parsed?.tables[table]).toEqual([]);
        } else {
          expect(res.valid).toBe(false);
          expect(res.error).toMatch(new RegExp(`missing canonical table array: ${table}`));
        }
      }

      // Non-array table value must always fail
      const nonArray = emptyBackup();
      (nonArray.tables as any).tasks = { id: 1 };
      expect(validateBackupStructural(JSON.stringify(nonArray)).error).toMatch(/missing canonical table array: tasks/);
    });
  });

  describe('Branch B: foreign-key violations (Level B & SQLite mid-tx), unexpected/oversized types, and rollback', () => {
    it('blocks Level-B relational FK violations & duplicate PKs without touching existing DB', async () => {
      const h = createDeviceDb();
      mockDevice.db = h.db;
      mockDevice.expoDb = h.expoDb;
      seedDatasetA(h.sqlite);
      const before = snapshotTables(h.sqlite);

      const badCases: Array<[string, () => any, RegExp]> = [
        [
          'orphan workspace -> semester',
          () => {
            const p = emptyBackup();
            p.tables.workspaces = [{ id: 1, semesterId: 999, name: 'Orphan', color: '#000', targetAttendance: 75 }];
            return p;
          },
          /missing semester ID 999/,
        ],
        [
          'orphan attendance -> component',
          () => {
            const p = emptyBackup();
            p.tables.attendance = [{ id: 1, componentId: 888, occurrenceId: 'rec_1_2026-10-01', identityStatus: 'resolved', date: '2026-10-01', status: 'present' }];
            return p;
          },
          /missing component ID 888/,
        ],
        [
          'duplicate primary key in tasks',
          () => {
            const p = emptyBackup();
            p.tables.semesters = [{ id: 1, number: 5, name: 'Sem 5', startDate: '2026-07-01', isActive: 1 }];
            p.tables.workspaces = [{ id: 1, semesterId: 1, name: 'OS', color: '#000', targetAttendance: 75 }];
            p.tables.tasks = [
              { id: 7, workspaceId: 1, title: 'T1', type: 'assignment', priority: 'high', status: 'pending' },
              { id: 7, workspaceId: 1, title: 'T2', type: 'assignment', priority: 'high', status: 'pending' },
            ];
            return p;
          },
          /Duplicate primary key 7/,
        ],
      ];

      for (const [_label, build, errRe] of badCases) {
        await expect(importBackup(JSON.stringify(build()))).rejects.toThrow(errRe);
        expect(snapshotTables(h.sqlite)).toEqual(before);
        expect(h.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      }

      h.sqlite.close();
    });

    it('rolls back atomically on SQLite-level mid-transaction FK violation (workspace_timeline -> missing workspace)', async () => {
      const h = createDeviceDb();
      mockDevice.db = h.db;
      mockDevice.expoDb = h.expoDb;
      seedDatasetA(h.sqlite);
      const before = snapshotTables(h.sqlite);

      // Passes Level B relational check, then hits SQLite FOREIGN KEY constraint mid-transaction after wipeUserTables()
      const fkMidTx = emptyBackup();
      fkMidTx.tables.students = [{ id: 9, name: 'Temp', branch: 'ME', currentSemester: 2 }];
      fkMidTx.tables.semesters = [{ id: 9, number: 2, name: 'Sem 2', startDate: '2026-01-01', isActive: 1 }];
      fkMidTx.tables.workspace_timeline = [{ id: 1, workspaceId: 9999, eventType: 'milestone', title: 'Orphan' }];

      await expect(importBackup(JSON.stringify(fkMidTx))).rejects.toThrow(/FOREIGN KEY constraint failed/);
      expect(snapshotTables(h.sqlite)).toEqual(before);
      expect(h.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      h.sqlite.close();
    });

    it('rolls back atomically on NOT NULL violation, unexpected types, and mid-transaction SQLite trigger abort', async () => {
      const h = createDeviceDb();
      mockDevice.db = h.db;
      mockDevice.expoDb = h.expoDb;
      seedDatasetA(h.sqlite);
      const before = snapshotTables(h.sqlite);

      // 1. NOT NULL violation in child table
      const brokenNotNull = emptyBackup();
      brokenNotNull.tables.students = [{ id: 2, name: 'Should Roll Back', branch: 'ECE', currentSemester: 3 }];
      brokenNotNull.tables.semesters = [{ id: 10, number: 3, name: 'Sem 3', startDate: '2026-07-01', isActive: 1 }];
      brokenNotNull.tables.workspaces = [{ id: 10, semesterId: 10, name: 'DBMS', color: '#000', targetAttendance: 75 }];
      brokenNotNull.tables.tasks = [{ id: 10, workspaceId: 10, title: null, type: 'assignment', priority: 'high', status: 'pending' }];
      await expect(importBackup(JSON.stringify(brokenNotNull))).rejects.toThrow(/NOT NULL constraint failed/);
      expect(snapshotTables(h.sqlite)).toEqual(before);

      // 2. Unexpected nested object type in a SQLite scalar column
      const unexpectedType = emptyBackup();
      unexpectedType.tables.students = [{ id: 2, name: { nested: 'object' }, branch: 'CSE', currentSemester: 5 }];
      await expect(importBackup(JSON.stringify(unexpectedType))).rejects.toThrow();
      expect(snapshotTables(h.sqlite)).toEqual(before);

      // 3. Simulated interrupted DB write mid-transaction via BEFORE INSERT trigger on tasks
      h.sqlite.exec(`
        CREATE TRIGGER fail_task_insert
        BEFORE INSERT ON tasks
        BEGIN
          SELECT RAISE(ABORT, 'simulated mid-tx I/O interruption');
        END;
      `);
      await expect(importBackup(makeDatasetBPayload())).rejects.toThrow(/simulated mid-tx I\/O interruption/);
      expect(snapshotTables(h.sqlite)).toEqual(before);
      expect(h.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      h.sqlite.close();
    });

    it('handles oversized datasets (>110 rows across 3+ chunks), long strings, and Level-C sanitization on restore', async () => {
      const h = createDeviceDb();
      mockDevice.db = h.db;
      mockDevice.expoDb = h.expoDb;

      const validUpload = '3f2b8c1e-9d4a-4e7b-8c2d-1a2b3c4d5e6f.pdf';
      const longTitle = 'A'.repeat(4096);
      const payload = emptyBackup();
      payload.tables.students = [
        { id: 1, name: 'Student', branch: 'CSE', currentSemester: 5, heroPortraitUri: '../../SQLite/unios.db' },
      ];
      payload.tables.semesters = [{ id: 1, number: 5, name: 'Sem 5', startDate: '2026-07-01', isActive: 1 }];
      payload.tables.workspaces = [{ id: 1, semesterId: 1, name: 'OS', color: '#000', targetAttendance: 75 }];
      payload.tables.tasks = Array.from({ length: 115 }, (_, idx) => ({
        id: idx + 1,
        workspaceId: 1,
        title: idx === 114 ? longTitle : `Task #${idx + 1}`,
        type: 'assignment',
        dueDate: '2026-11-15',
        priority: 'medium',
        status: 'pending',
      }));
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
      expect((h.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(115);
      expect((h.sqlite.prepare('SELECT title FROM tasks WHERE id = 115').get() as { title: string }).title).toBe(longTitle);
      expect((h.sqlite.prepare('SELECT hero_portrait_uri FROM students WHERE id = 1').get() as any).hero_portrait_uri).toBeNull();
      expect((h.sqlite.prepare('SELECT uri FROM resources WHERE id = 1').get() as any).uri).toBeNull();
      expect((h.sqlite.prepare('SELECT uri FROM resources WHERE id = 2').get() as any).uri).toBe(validUpload);
      expect((h.sqlite.prepare('SELECT uri FROM resources WHERE id = 3').get() as any).uri).toBe('https://example.edu/notes');
      expect((h.sqlite.prepare('SELECT action_url FROM notifications WHERE id = 1').get() as any).action_url).toBeNull();
      expect((h.sqlite.prepare('SELECT action_url FROM notifications WHERE id = 2').get() as any).action_url).toBe('/(main)/today');
      expect(h.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      h.sqlite.close();
    });

    it('aborts importBackup when PRAGMA foreign_keys = OFF and rejects async callbacks in atomic()', async () => {
      const h = createDeviceDb();
      mockDevice.db = h.db;
      mockDevice.expoDb = h.expoDb;
      seedDatasetA(h.sqlite);
      const before = counts(h.sqlite, CORE_TABLES);
      const validPayload = await exportBackup();

      h.sqlite.pragma('foreign_keys = OFF');
      await expect(importBackup(validPayload)).rejects.toThrow(/foreign_keys pragma is disabled/);
      h.sqlite.pragma('foreign_keys = ON');
      expect(counts(h.sqlite, CORE_TABLES)).toEqual(before);

      expect(() => atomic(async () => 'nope')).toThrow(/callback must be synchronous/);
      h.sqlite.close();
    });
  });

  describe('Branch C: lifecycle sequences (export->restore->re-export, double-clear, clear->import, import-over-existing, failing clear)', () => {
    it('branches cleanly across valid export -> import-over-existing -> re-export -> double-clear -> clear-then-import', async () => {
      const h = createDeviceDb();
      mockDevice.db = h.db;
      mockDevice.expoDb = h.expoDb;
      seedDatasetA(h.sqlite);

      // Step 1: export A
      const exportA1 = await exportBackup();
      const parsedA1 = JSON.parse(exportA1);

      // Step 2: import B directly over existing A (import-over-existing-data)
      await importBackup(makeDatasetBPayload());
      expect((h.sqlite.prepare('SELECT name FROM students').all() as any[]).map((r) => r.name)).toEqual(['Rohan']);
      expect((h.sqlite.prepare('SELECT title FROM tasks').all() as any[]).map((r) => r.title)).toEqual(['Dataset B Lab']);

      // Step 3: restore A over B, then re-export and verify exact table equivalence
      await importBackup(exportA1);
      const exportA2 = await exportBackup();
      expect(JSON.parse(exportA2).tables).toEqual(parsedA1.tables);

      // Step 4: seed archive row, then double-clear
      h.sqlite.exec(`
        INSERT INTO attendance_0014_duplicate_archive (id, component_id, occurrence_id, date, status)
          VALUES (1, 1, 'rec_1_2026-10-01', '2026-10-01', 'present');
      `);
      await clearAllData();
      await clearAllData();
      for (const table of CANONICAL_BACKUP_TABLES) {
        expect((h.sqlite.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n).toBe(0);
      }
      expect((h.sqlite.prepare('SELECT COUNT(*) AS n FROM attendance_0014_duplicate_archive').get() as { n: number }).n).toBe(0);
      expect(deleteAllOwnFilesMock).toHaveBeenCalledTimes(2);
      expect(geminiSaveMock).toHaveBeenCalledTimes(2);
      expect(prefsClearAllMock).toHaveBeenCalledTimes(2);

      // Step 5: clear-then-import A and verify re-export matches A1
      await importBackup(exportA1);
      const exportA3 = await exportBackup();
      expect(JSON.parse(exportA3).tables).toEqual(parsedA1.tables);
      expect(h.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      h.sqlite.close();
    });

    it('rolls back clearAllData completely and skips file/key/prefs cleanup when DB wipe throws mid-transaction', async () => {
      const h = createDeviceDb();
      mockDevice.db = h.db;
      mockDevice.expoDb = h.expoDb;
      seedDatasetA(h.sqlite);

      const before = counts(h.sqlite, CORE_TABLES);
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
      expect(counts(h.sqlite, CORE_TABLES)).toEqual(before);
      expect(deleteAllOwnFilesMock).not.toHaveBeenCalled();
      expect(geminiSaveMock).not.toHaveBeenCalled();
      expect(prefsClearAllMock).not.toHaveBeenCalled();
      h.sqlite.close();
    });
  });

  describe('Branch D: fast-check randomized state-machine over backup & clear operations', () => {
    type Op =
      | 'export_and_reimport'
      | 'import_dataset_b'
      | 'import_corrupt_json'
      | 'import_missing_table'
      | 'import_fk_mid_tx'
      | 'clear_all'
      | 'clear_failing_mid_tx';

    it('preserves atomicity, snapshot fidelity, and FK integrity across arbitrary multi-step sequences', async () => {
      const opArb = fc.constantFrom<Op>(
        'export_and_reimport',
        'import_dataset_b',
        'import_corrupt_json',
        'import_missing_table',
        'import_fk_mid_tx',
        'clear_all',
        'clear_failing_mid_tx',
      );

      await fc.assert(
        fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 10 }), async (ops) => {
          const h = createDeviceDb();
          mockDevice.db = h.db;
          mockDevice.expoDb = h.expoDb;
          seedDatasetA(h.sqlite);

          try {
            const payloadB = makeDatasetBPayload();

            for (const op of ops) {
              const before = snapshotTables(h.sqlite);
              const beforeDeletes = deleteAllOwnFilesMock.mock.calls.length;

              if (op === 'export_and_reimport') {
                const exported = await exportBackup();
                await importBackup(exported);
                expect(JSON.parse(await exportBackup()).tables).toEqual(JSON.parse(exported).tables);
              } else if (op === 'import_dataset_b') {
                await importBackup(payloadB);
                const exportedB = await exportBackup();
                const parsedExport = JSON.parse(exportedB);
                expect(parsedExport.tables.students.map((s: any) => s.name)).toEqual(['Rohan']);
                expect(parsedExport.tables.tasks.map((t: any) => t.title)).toEqual(['Dataset B Lab']);
                // Re-importing the canonical export must produce an identical re-export
                await importBackup(exportedB);
                expect(JSON.parse(await exportBackup()).tables).toEqual(parsedExport.tables);
              } else if (op === 'import_corrupt_json') {
                await expect(importBackup('{"format":"unios-backup","version":2,"tables":')).rejects.toThrow();
                expect(snapshotTables(h.sqlite)).toEqual(before);
              } else if (op === 'import_missing_table') {
                const bad = emptyBackup();
                delete (bad.tables as any).workspaces;
                await expect(importBackup(JSON.stringify(bad))).rejects.toThrow(/missing canonical table array: workspaces/);
                expect(snapshotTables(h.sqlite)).toEqual(before);
              } else if (op === 'import_fk_mid_tx') {
                const badFk = emptyBackup();
                badFk.tables.workspace_timeline = [{ id: 1, workspaceId: 4242, eventType: 'milestone', title: 'Bad' }];
                await expect(importBackup(JSON.stringify(badFk))).rejects.toThrow(/FOREIGN KEY constraint failed/);
                expect(snapshotTables(h.sqlite)).toEqual(before);
              } else if (op === 'clear_all') {
                await clearAllData();
                for (const t of CANONICAL_BACKUP_TABLES) {
                  expect((h.sqlite.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get() as { n: number }).n).toBe(0);
                }
                expect(deleteAllOwnFilesMock.mock.calls.length).toBe(beforeDeletes + 1);
              } else if (op === 'clear_failing_mid_tx') {
                h.sqlite.exec(`
                  CREATE TRIGGER tmp_fail_clear
                  BEFORE DELETE ON attendance_0014_duplicate_archive
                  BEGIN
                    SELECT RAISE(ABORT, 'injected failure');
                  END;
                  INSERT OR REPLACE INTO attendance_0014_duplicate_archive (id, component_id, occurrence_id, date, status)
                    VALUES (99, 1, 'rec_1_2026-10-01', '2026-10-01', 'present');
                `);
                await expect(clearAllData()).rejects.toThrow(/Failed to run the query/);
                h.sqlite.exec(`DROP TRIGGER tmp_fail_clear; DELETE FROM attendance_0014_duplicate_archive WHERE id = 99;`);
                expect(snapshotTables(h.sqlite)).toEqual(before);
                expect(deleteAllOwnFilesMock.mock.calls.length).toBe(beforeDeletes);
              }

              expect(h.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
            }
          } finally {
            h.sqlite.close();
          }
        }),
        { numRuns: 12 },
      );
    });
  });
});
