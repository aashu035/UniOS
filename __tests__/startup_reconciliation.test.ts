/**
 * Regression tests for startup reconciliation gating, filtered legacy repair,
 * and batched mark reconciliation across 14-day clusters.
 */
import { createDeviceDb } from '../testing/expoSqliteHarness';

const mockDevice: { db?: any; expoDb?: any } = {};
jest.mock('../core/db/client', () => ({
  get db() { return mockDevice.db; },
  get expoDb() { return mockDevice.expoDb; },
}));

const mockMigrate = jest.fn(async (..._args: unknown[]) => {});
jest.mock('drizzle-orm/expo-sqlite/migrator', () => ({
  migrate: (...args: unknown[]) => mockMigrate(...args),
}));

const journal = require('../drizzle/meta/_journal.json');
jest.mock('../drizzle/migrations', () => ({
  __esModule: true,
  default: { journal, migrations: {} },
}));

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///data/user/0/app/files/',
  readDirectoryAsync: async () => [],
  deleteAsync: async () => {},
  getInfoAsync: async () => ({ exists: false }),
}));
jest.mock('react-native-get-random-values', () => ({}));
jest.mock('uuid', () => ({ v4: () => '00000000-0000-4000-8000-000000000000' }));
jest.mock('expo-secure-store', () => ({
  getItemAsync: async () => null,
  setItemAsync: async () => {},
  deleteItemAsync: async () => {},
}));

const { Prefs } = require('../core/settings/prefs');
const { initializeDatabase } = require('../core/db/coordinator');
const { exportBackup, importBackup } = require('../core/db/backup');
const { clearAllData } = require('../core/db/clearData');
const { AttendanceRepairService } = require('../domains/attendance/repair');
const marksModule = require('../domains/calendar/marks');
const { reconcileAllMarks } = marksModule;
const { CalendarService } = require('../domains/calendar/service');
const { atomic } = require('../core/db/atomic');

const LATEST_TAG: string = journal.entries[journal.entries.length - 1].tag;

function setupFreshDeviceDb() {
  const h = createDeviceDb();
  const executedSql: string[] = [];
  const origPrepareSync = h.expoDb.prepareSync.bind(h.expoDb);
  const origGetFirstSync = h.expoDb.getFirstSync.bind(h.expoDb);

  const trackedExpoDb = {
    ...h.expoDb,
    prepareSync(sql: string) {
      executedSql.push(sql);
      return origPrepareSync(sql);
    },
    getFirstSync: jest.fn((sql: string) => {
      executedSql.push(sql);
      return origGetFirstSync(sql);
    }),
  };

  // Re-bind drizzle over the tracked expoDb so every Drizzle query is recorded.
  const { drizzle } = require('drizzle-orm/expo-sqlite');
  const schema = require('../core/db/schema');
  const trackedDb = drizzle(trackedExpoDb as any, { schema });

  mockDevice.db = trackedDb;
  mockDevice.expoDb = trackedExpoDb;

  return { sqlite: h.sqlite, db: trackedDb, expoDb: trackedExpoDb, executedSql };
}

function addDays(iso: string, offset: number): string {
  const d = new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + offset));
  return d.toISOString().slice(0, 10);
}

beforeEach(() => {
  Prefs.clearAll();
  mockMigrate.mockClear();
  jest.restoreAllMocks();
});

describe('Database coordinator startup maintenance sentinel', () => {
  it('runs maintenance on first cold start and skips repair, reconcileAllMarks, and invariant checks on second cold start', async () => {
    const { expoDb } = setupFreshDeviceDb();
    const repairSpy = jest.spyOn(AttendanceRepairService, 'repairLegacyIdentities');
    const reconcileSpy = jest.spyOn(marksModule, 'reconcileAllMarks');

    // Cold start 1: sentinel is missing -> full maintenance runs.
    const firstResult = await initializeDatabase();
    expect(firstResult).not.toBeNull();
    expect(mockMigrate).toHaveBeenCalledTimes(1);
    expect(repairSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);

    const invariantCallsFirst = expoDb.getFirstSync.mock.calls.filter(
      ([sql]: [string]) => !sql.trim().toUpperCase().startsWith('PRAGMA')
    );
    expect(invariantCallsFirst).toHaveLength(3);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    // Cold start 2: sentinel matches latest migration tag and dirty is false -> skip maintenance.
    repairSpy.mockClear();
    reconcileSpy.mockClear();
    expoDb.getFirstSync.mockClear();

    const secondResult = await initializeDatabase();
    expect(secondResult).toBeNull();
    expect(mockMigrate).toHaveBeenCalledTimes(2);
    expect(repairSpy).not.toHaveBeenCalled();
    expect(reconcileSpy).not.toHaveBeenCalled();

    const invariantCallsSecond = expoDb.getFirstSync.mock.calls.filter(
      ([sql]: [string]) => !sql.trim().toUpperCase().startsWith('PRAGMA')
    );
    expect(invariantCallsSecond).toHaveLength(0);
  });

  it('re-runs maintenance when the migration tag changes', async () => {
    setupFreshDeviceDb();
    Prefs.setStartupMaintenance({ migrationTag: '0015_stiff_newton_destine', dirty: false });

    const repairSpy = jest.spyOn(AttendanceRepairService, 'repairLegacyIdentities');
    const reconcileSpy = jest.spyOn(marksModule, 'reconcileAllMarks');

    await initializeDatabase();

    expect(repairSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });
  });

  it('marks sentinel dirty on importBackup so the next startup runs full maintenance', async () => {
    const { sqlite } = setupFreshDeviceDb();
    sqlite.exec(`
      INSERT INTO students (id, name, branch, current_semester) VALUES (1, 'Student', 'CSE', 5);
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-07-01', 1);
      INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#000', 75);
      INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 1, 'theory', 60);
      INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES (1, 1, 1, '09:00', '10:00');
    `);

    await initializeDatabase();
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    const backupJson = await exportBackup();
    await importBackup(backupJson);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: true });

    const repairSpy = jest.spyOn(AttendanceRepairService, 'repairLegacyIdentities');
    const reconcileSpy = jest.spyOn(marksModule, 'reconcileAllMarks');

    await initializeDatabase();
    expect(repairSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });
  });

  it('clears sentinel on clearAllData and Prefs.clearAll() (DatabaseErrorScreen reset) so next startup runs maintenance', async () => {
    setupFreshDeviceDb();
    await initializeDatabase();
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    await clearAllData();
    expect(Prefs.getStartupMaintenance()).toBeNull();

    const repairSpy = jest.spyOn(AttendanceRepairService, 'repairLegacyIdentities');
    const reconcileSpy = jest.spyOn(marksModule, 'reconcileAllMarks');

    await initializeDatabase();
    expect(repairSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    // Simulate DatabaseErrorScreen reset clearing Prefs.
    Prefs.clearAll();
    expect(Prefs.getStartupMaintenance()).toBeNull();

    repairSpy.mockClear();
    reconcileSpy.mockClear();
    await initializeDatabase();
    expect(repairSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
  });

  it('does not persist a clean sentinel if reconcileAllMarks fails', async () => {
    setupFreshDeviceDb();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const reconcileSpy = jest.spyOn(marksModule, 'reconcileAllMarks').mockImplementationOnce(() => {
      throw new Error('simulated failure');
    });

    await initializeDatabase();
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(Prefs.getStartupMaintenance()).toBeNull();

    // Next startup retries and succeeds, then marks sentinel clean.
    await initializeDatabase();
    expect(reconcileSpy).toHaveBeenCalledTimes(2);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });
    errorSpy.mockRestore();
  });
});

describe('AttendanceRepairService.repairLegacyIdentities Phase 0 SQL filtering', () => {
  it('filters blank occurrence_id rows in SQL instead of loading all attendance rows', async () => {
    const { sqlite, db, executedSql } = setupFreshDeviceDb();
    sqlite.exec(`
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-07-01', 1);
      INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#000', 75);
      INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 1, 'theory', 60);
      INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES (1, 1, 1, '09:00', '10:00');
      INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status)
      VALUES (1, 'rec_1_2026-08-17', 'resolved', '2026-08-17', 'present'),
             (1, 'rec_1_2026-08-24', 'resolved', '2026-08-24', 'absent');
    `);

    executedSql.length = 0;
    const result = await AttendanceRepairService.repairLegacyIdentities(db);

    expect(result.invalid_blank_identity).toBe(0);
    expect(result.total_legacy_rows).toBe(0);

    // Every attendance query must have a WHERE clause (no full-table SELECT without WHERE).
    const attendanceSelects = executedSql.filter((sql) => /select\b/i.test(sql) && /from\s+"?attendance"?/i.test(sql));
    expect(attendanceSelects.length).toBeGreaterThanOrEqual(2);
    for (const sql of attendanceSelects) {
      expect(sql).toMatch(/\bwhere\b/i);
    }
    expect(attendanceSelects[0]).toMatch(/occurrence_id/i);
  });
});

describe('reconcileAllMarks batched table scans (2-semester benchmark)', () => {
  function seedTwoSemesterDataset(sqlite: any) {
    sqlite.exec(`
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-01-01', 1);
      INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES
        (1, 1, 'OS', '#000', 75),
        (2, 1, 'CN', '#000', 75),
        (3, 1, 'DBMS', '#000', 75),
        (4, 1, 'Algo', '#000', 75);
      INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES
        (1, 1, 'theory', 60),
        (2, 2, 'theory', 60),
        (3, 3, 'theory', 60),
        (4, 4, 'theory', 60);
      INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES
        (1, 1, 1, '09:00', '10:00'),
        (2, 2, 1, '10:00', '11:00'),
        (3, 3, 2, '09:00', '10:00'),
        (4, 4, 2, '10:00', '11:00'),
        (5, 1, 3, '09:00', '10:00'),
        (6, 2, 3, '10:00', '11:00'),
        (7, 3, 4, '09:00', '10:00'),
        (8, 4, 4, '10:00', '11:00'),
        (9, 1, 5, '09:00', '10:00'),
        (10, 2, 5, '10:00', '11:00');
    `);

    // 1,200 attendance rows across ~600 days (~2 semesters+ of classes on Mon-Fri).
    const insertAtt = sqlite.prepare(
      `INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status, notes, marked_at)
       VALUES (?, ?, 'resolved', ?, ?, ?, '2026-01-01T10:00:00Z')`
    );
    const slotsByDow: Record<number, Array<{ recId: number; compId: number }>> = {
      1: [{ recId: 1, compId: 1 }, { recId: 2, compId: 2 }],
      2: [{ recId: 3, compId: 3 }, { recId: 4, compId: 4 }],
      3: [{ recId: 5, compId: 1 }, { recId: 6, compId: 2 }],
      4: [{ recId: 7, compId: 3 }, { recId: 8, compId: 4 }],
      5: [{ recId: 9, compId: 1 }, { recId: 10, compId: 2 }],
    };

    const insertMany = sqlite.transaction(() => {
      let inserted = 0;
      let dayOffset = 0;
      while (inserted < 1200) {
        const d = addDays('2026-01-05', dayOffset++);
        const dow = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))).getUTCDay();
        const slots = slotsByDow[dow];
        if (!slots) continue;
        for (const s of slots) {
          if (inserted >= 1200) break;
          insertAtt.run(s.compId, `rec_${s.recId}_${d}`, d, inserted % 4 === 0 ? 'absent' : 'present', null);
          inserted++;
        }
      }

      // 15 day_rules clusters spaced 20 days apart (> 14-day cluster threshold).
      const insertRule = sqlite.prepare(
        `INSERT INTO day_rules (date, kind, follows_weekday, reason, created_at) VALUES (?, ?, ?, ?, '2026-01-01')`
      );
      for (let i = 0; i < 15; i++) {
        // Pick a weekday (Mon) every 21 days so every cluster has attendance marks on that day.
        const ruleDate = addDays('2026-01-05', i * 21);
        if (i % 3 === 0) {
          insertRule.run(ruleDate, 'off', null, `Holiday ${i}`);
        } else {
          insertRule.run(ruleDate, 'follow', 2, `Follow Tuesday ${i}`);
        }
      }
    });
    insertMany();
  }

  it('scans attendance and schedule_exceptions once across 15 clusters, stays under 25 ms median, and preserves exact mark correctness', async () => {
    const { sqlite, executedSql } = setupFreshDeviceDb();
    seedTwoSemesterDataset(sqlite);

    executedSql.length = 0;
    atomic((tx: any) => reconcileAllMarks(tx));

    const selectSqls = executedSql.filter((sql) => /^\s*select\b/i.test(sql));
    const attendanceScans = selectSqls.filter((sql) => /from\s+"?attendance"?/i.test(sql));
    const exceptionScans = selectSqls.filter((sql) => /from\s+"?schedule_exceptions"?/i.test(sql));
    const dayRuleScans = selectSqls.filter((sql) => /from\s+"?day_rules"?/i.test(sql));

    // Must be a single pass, completely independent of the 15 clusters (previously 95 queries).
    expect(attendanceScans).toHaveLength(1);
    expect(exceptionScans).toHaveLength(1);
    expect(dayRuleScans).toHaveLength(1);
    expect(selectSqls.length).toBeLessThanOrEqual(6);

    // Verify correctness: every mark on each of the 15 rule dates was shadowed properly.
    for (let i = 0; i < 15; i++) {
      const ruleDate = addDays('2026-01-05', i * 21);
      const running = new Set((await CalendarService.getEffectiveSchedule(ruleDate, ruleDate)).map((o: any) => o.id));
      const dayMarks = sqlite
        .prepare('SELECT occurrence_id, status, notes FROM attendance WHERE date = ?')
        .all(ruleDate) as Array<{ occurrence_id: string; status: string; notes: string | null }>;

      expect(dayMarks.length).toBeGreaterThan(0);
      for (const m of dayMarks) {
        const counts = ['present', 'absent', 'exempt'].includes(m.status);
        const shadowed = /^was:(present|absent|exempt)$/.test(m.notes ?? '');
        if (running.has(m.occurrence_id)) {
          expect(counts).toBe(true);
          expect(shadowed).toBe(false);
        } else {
          expect(m.status).toBe('cancelled');
          expect(shadowed).toBe(true);
        }
      }
    }

    // Benchmark median latency over 9 runs on the 1,200-row / 15-cluster dataset.
    const samplesMs: number[] = [];
    for (let i = 0; i < 9; i++) {
      const t0 = performance.now();
      atomic((tx: any) => reconcileAllMarks(tx));
      samplesMs.push(performance.now() - t0);
    }
    samplesMs.sort((a, b) => a - b);
    const medianMs = samplesMs[Math.floor(samplesMs.length / 2)];
    expect(medianMs).toBeLessThan(25);
  });
});
