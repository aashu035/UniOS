/**
 * Multi-branching state-machine tests for startup reconciliation gating,
 * sentinel invalidation, mid-maintenance failure recovery, filtered legacy
 * repair, and differential reconcileAllMarks equivalence + query bounds.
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

const baseJournal = require('../drizzle/meta/_journal.json');
let mockJournalEntries: Array<{ tag: string }> = [...baseJournal.entries];
jest.mock('../drizzle/migrations', () => ({
  __esModule: true,
  default: {
    journal: {
      ...baseJournal,
      get entries() {
        return mockJournalEntries;
      },
    },
    migrations: {},
  },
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
const { reconcileAllMarks, reconcileMarks } = marksModule;
const { atomic } = require('../core/db/atomic');

const LATEST_TAG: string = baseJournal.entries[baseJournal.entries.length - 1].tag;

function setupFreshDeviceDb() {
  const h = createDeviceDb();
  const executedSql: string[] = [];
  const origPrepareSync = h.expoDb.prepareSync.bind(h.expoDb);
  const origGetFirstSync = h.expoDb.getFirstSync.bind(h.expoDb);

  const trackedExpoDb = {
    ...h.expoDb,
    prepareSync: jest.fn((sql: string) => {
      executedSql.push(sql);
      return origPrepareSync(sql);
    }),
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

function nonPragmaGetFirstCalls(expoDb: { getFirstSync: jest.Mock }) {
  return expoDb.getFirstSync.mock.calls.filter(
    ([sql]: [string]) => !sql.trim().toUpperCase().startsWith('PRAGMA')
  );
}

function maintenanceSqlQueries(executedSql: string[]) {
  return executedSql.filter(
    (sql) =>
      !/^\s*pragma\b/i.test(sql) &&
      /\b(attendance|day_rules|schedule_exceptions|component_venue_assignments|component_faculty_assignments)\b/i.test(sql)
  );
}

/**
 * Reference per-cluster reconciliation using the original `reconcileMarks`
 * (backed by `CalendarService.scheduleIn`) so we can differentially verify
 * row-for-row equivalence against batched `reconcileAllMarks`.
 */
function runReferenceReconcileAllMarks(sqlite: any, tx: any) {
  const WAS = /^was:(present|absent|exempt)$/;
  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  const dateOfId = (id: string) => /_(\d{4}-\d{2}-\d{2})$/.exec(id)?.[1];
  const daysBetween = (a: string, b: string) =>
    Math.round(
      (Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) -
        Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) /
        86400000
    );

  const rules = sqlite.prepare('SELECT date, borrowed_date FROM day_rules').all() as Array<{
    date: string;
    borrowed_date: string | null;
  }>;
  const exceptions = sqlite.prepare('SELECT specific_date, target_date FROM schedule_exceptions').all() as Array<{
    specific_date: string;
    target_date: string | null;
  }>;
  const att = sqlite.prepare('SELECT date, occurrence_id, notes FROM attendance').all() as Array<{
    date: string;
    occurrence_id: string | null;
    notes: string | null;
  }>;

  const dates = new Set<string>();
  for (const r of rules) {
    dates.add(r.date);
    if (r.borrowed_date) dates.add(r.borrowed_date);
  }
  for (const e of exceptions) {
    dates.add(e.specific_date);
    if (e.target_date) dates.add(e.target_date);
  }
  for (const m of att) {
    if (WAS.test(m.notes ?? '')) {
      dates.add(m.date);
      const own = dateOfId(m.occurrence_id ?? '');
      if (own) dates.add(own);
    }
  }

  const sorted = [...dates].filter((d) => ISO.test(d)).sort();
  if (!sorted.length) return;

  let group: string[] = [];
  for (const d of sorted) {
    if (group.length && daysBetween(group[group.length - 1], d) > 14) {
      reconcileMarks(tx, group);
      group = [];
    }
    group.push(d);
  }
  reconcileMarks(tx, group);
}

function snapshotAttendance(sqlite: any) {
  return sqlite
    .prepare(
      'SELECT id, component_id, occurrence_id, identity_status, date, status, notes FROM attendance ORDER BY id'
    )
    .all();
}

beforeEach(() => {
  Prefs.clearAll();
  mockJournalEntries = [...baseJournal.entries];
  mockMigrate.mockClear();
  jest.restoreAllMocks();
});

describe('Startup reconciliation state machine', () => {
  it('transitions: fresh boot -> sentinel written -> clean warm skip (0 maintenance/overlap queries) -> migration tag bump -> full maintenance -> subsequent skip', async () => {
    const { expoDb, executedSql } = setupFreshDeviceDb();
    const repairSpy = jest.spyOn(AttendanceRepairService, 'repairLegacyIdentities');
    const reconcileSpy = jest.spyOn(marksModule, 'reconcileAllMarks');

    // State 1: Fresh DB boot (sentinel missing) -> full maintenance runs.
    const boot1 = await initializeDatabase();
    expect(boot1).not.toBeNull();
    expect(mockMigrate).toHaveBeenCalledTimes(1);
    expect(repairSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(nonPragmaGetFirstCalls(expoDb)).toHaveLength(3);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    // State 2: Second clean boot -> 0 repair, 0 reconcile, 0 overlap/blank queries.
    repairSpy.mockClear();
    reconcileSpy.mockClear();
    expoDb.getFirstSync.mockClear();
    executedSql.length = 0;

    const boot2 = await initializeDatabase();
    expect(boot2).toBeNull();
    expect(mockMigrate).toHaveBeenCalledTimes(2);
    expect(repairSpy).not.toHaveBeenCalled();
    expect(reconcileSpy).not.toHaveBeenCalled();
    expect(nonPragmaGetFirstCalls(expoDb)).toHaveLength(0);
    expect(maintenanceSqlQueries(executedSql)).toHaveLength(0);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    // State 3: Schema migration tag bump -> full maintenance runs and advances sentinel.
    const BUMPED_TAG = '0017_schema_migration_bump';
    mockJournalEntries.push({ tag: BUMPED_TAG });
    repairSpy.mockClear();
    reconcileSpy.mockClear();
    expoDb.getFirstSync.mockClear();
    executedSql.length = 0;

    const boot3 = await initializeDatabase();
    expect(boot3).not.toBeNull();
    expect(mockMigrate).toHaveBeenCalledTimes(3);
    expect(repairSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(nonPragmaGetFirstCalls(expoDb)).toHaveLength(3);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: BUMPED_TAG, dirty: false });

    // State 4: Subsequent boot on bumped tag -> skips again with 0 maintenance/overlap queries.
    repairSpy.mockClear();
    reconcileSpy.mockClear();
    expoDb.getFirstSync.mockClear();
    executedSql.length = 0;

    const boot4 = await initializeDatabase();
    expect(boot4).toBeNull();
    expect(mockMigrate).toHaveBeenCalledTimes(4);
    expect(repairSpy).not.toHaveBeenCalled();
    expect(reconcileSpy).not.toHaveBeenCalled();
    expect(nonPragmaGetFirstCalls(expoDb)).toHaveLength(0);
    expect(maintenanceSqlQueries(executedSql)).toHaveLength(0);
  });

  it('transitions through importBackup (mid-import failure rollback AND success dirtying) and refuses to clear dirty sentinel if post-import maintenance fails mid-way', async () => {
    const { sqlite, expoDb, executedSql } = setupFreshDeviceDb();
    sqlite.exec(`
      INSERT INTO students (id, name, branch, current_semester) VALUES (1, 'Alice', 'CSE', 5);
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-07-01', 1);
      INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#000', 75);
      INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 1, 'theory', 60);
      INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES (1, 1, 1, '09:00', '10:00');
      INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status)
      VALUES (1, 'rec_1_2026-08-17', 'resolved', '2026-08-17', 'present');
    `);

    // Reach clean warm sentinel state.
    await initializeDatabase();
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    const backupJson = await exportBackup();

    // Branch A: importBackup fails mid-transaction (after wipeUserTables & parent table inserts).
    const origPrepare = expoDb.prepareSync.getMockImplementation()!;
    let failedMidImport = false;
    expoDb.prepareSync.mockImplementation((sql: string) => {
      if (!failedMidImport && /^\s*insert\s+into\s+"?workspaces"?/i.test(sql)) {
        failedMidImport = true;
        throw new Error('simulated mid-import SQLite failure');
      }
      return origPrepare(sql);
    });

    await expect(importBackup(backupJson)).rejects.toThrow('simulated mid-import SQLite failure');
    expoDb.prepareSync.mockImplementation(origPrepare);

    // Rollback preserved pre-import rows and sentinel was NOT dirtied by the aborted import.
    expect(sqlite.prepare('SELECT name FROM students WHERE id = 1').get()).toEqual({ name: 'Alice' });
    expect(sqlite.prepare('SELECT COUNT(*) as cnt FROM attendance').get()).toEqual({ cnt: 1 });
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    // Immediate boot after aborted import still skips cleanly.
    const repairSpy = jest.spyOn(AttendanceRepairService, 'repairLegacyIdentities');
    const reconcileSpy = jest.spyOn(marksModule, 'reconcileAllMarks');
    expoDb.getFirstSync.mockClear();
    executedSql.length = 0;

    expect(await initializeDatabase()).toBeNull();
    expect(repairSpy).not.toHaveBeenCalled();
    expect(reconcileSpy).not.toHaveBeenCalled();
    expect(nonPragmaGetFirstCalls(expoDb)).toHaveLength(0);
    expect(maintenanceSqlQueries(executedSql)).toHaveLength(0);

    // Branch B: Succeeding importBackup marks sentinel dirty.
    await importBackup(backupJson);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: true });

    // Next boot runs maintenance, but reconcileAllMarks throws mid-way -> sentinel MUST stay dirty.
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    reconcileSpy.mockImplementationOnce(() => {
      throw new Error('simulated post-import reconcile crash');
    });

    await initializeDatabase();
    expect(repairSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: true });

    // Second retry where repairLegacyIdentities throws -> rejects and sentinel STILL stays dirty.
    repairSpy.mockRejectedValueOnce(new Error('simulated post-import repair crash'));
    await expect(initializeDatabase()).rejects.toThrow('simulated post-import repair crash');
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: true });

    // Third retry succeeds -> full maintenance runs and clears dirty flag.
    repairSpy.mockClear();
    reconcileSpy.mockClear();
    expoDb.getFirstSync.mockClear();

    const recovered = await initializeDatabase();
    expect(recovered).not.toBeNull();
    expect(repairSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(nonPragmaGetFirstCalls(expoDb)).toHaveLength(3);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    // Subsequent boot skips cleanly again.
    repairSpy.mockClear();
    reconcileSpy.mockClear();
    expoDb.getFirstSync.mockClear();
    executedSql.length = 0;

    expect(await initializeDatabase()).toBeNull();
    expect(repairSpy).not.toHaveBeenCalled();
    expect(reconcileSpy).not.toHaveBeenCalled();
    expect(nonPragmaGetFirstCalls(expoDb)).toHaveLength(0);
    expect(maintenanceSqlQueries(executedSql)).toHaveLength(0);
    errorSpy.mockRestore();
  });

  it('transitions through clearAllData and DatabaseErrorScreen reset: clears sentinel, forces full maintenance on next boot, then skips again', async () => {
    let { expoDb, executedSql } = setupFreshDeviceDb();
    const repairSpy = jest.spyOn(AttendanceRepairService, 'repairLegacyIdentities');
    const reconcileSpy = jest.spyOn(marksModule, 'reconcileAllMarks');

    // Warm up sentinel and confirm skip.
    await initializeDatabase();
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    repairSpy.mockClear();
    reconcileSpy.mockClear();
    expoDb.getFirstSync.mockClear();
    expect(await initializeDatabase()).toBeNull();
    expect(repairSpy).not.toHaveBeenCalled();
    expect(reconcileSpy).not.toHaveBeenCalled();

    // Branch A: clearAllData clears sentinel -> next boot runs full maintenance.
    await clearAllData();
    expect(Prefs.getStartupMaintenance()).toBeNull();

    expoDb.getFirstSync.mockClear();
    const afterClear = await initializeDatabase();
    expect(afterClear).not.toBeNull();
    expect(repairSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(nonPragmaGetFirstCalls(expoDb)).toHaveLength(3);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    // Branch B: DatabaseErrorScreen reset deletes DB and calls Prefs.clearAll() -> fresh DB + cleared sentinel.
    Prefs.clearAll();
    expect(Prefs.getStartupMaintenance()).toBeNull();
    ({ expoDb, executedSql } = setupFreshDeviceDb());

    repairSpy.mockClear();
    reconcileSpy.mockClear();
    expoDb.getFirstSync.mockClear();

    const afterReset = await initializeDatabase();
    expect(afterReset).not.toBeNull();
    expect(repairSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(nonPragmaGetFirstCalls(expoDb)).toHaveLength(3);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    // Subsequent boot after reset skips cleanly.
    repairSpy.mockClear();
    reconcileSpy.mockClear();
    expoDb.getFirstSync.mockClear();
    executedSql.length = 0;

    expect(await initializeDatabase()).toBeNull();
    expect(repairSpy).not.toHaveBeenCalled();
    expect(reconcileSpy).not.toHaveBeenCalled();
    expect(nonPragmaGetFirstCalls(expoDb)).toHaveLength(0);
    expect(maintenanceSqlQueries(executedSql)).toHaveLength(0);
  });

  it('never advances sentinel on mid-maintenance failures (repair throw, reconcile throw, invariant violation) across both fresh boot and tag bump', async () => {
    const { sqlite, expoDb } = setupFreshDeviceDb();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const repairSpy = jest.spyOn(AttendanceRepairService, 'repairLegacyIdentities');
    const reconcileSpy = jest.spyOn(marksModule, 'reconcileAllMarks');

    // Branch A: Fresh DB boot, repair throws -> sentinel stays null.
    repairSpy.mockRejectedValueOnce(new Error('repair boom'));
    await expect(initializeDatabase()).rejects.toThrow('repair boom');
    expect(Prefs.getStartupMaintenance()).toBeNull();

    // Branch B: Retry on fresh DB, reconcileAllMarks throws -> sentinel STILL stays null.
    reconcileSpy.mockImplementationOnce(() => {
      throw new Error('reconcile boom');
    });
    await initializeDatabase();
    expect(Prefs.getStartupMaintenance()).toBeNull();

    // Branch C: Retry succeeds -> sentinel advances to LATEST_TAG.
    await initializeDatabase();
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    // Branch D: Bump migration tag, then fail during repair, then during reconcile, then during Phase 3 overlap check.
    const NEXT_TAG = '0018_failure_recovery_tag';
    mockJournalEntries.push({ tag: NEXT_TAG });

    repairSpy.mockRejectedValueOnce(new Error('upgrade repair boom'));
    await expect(initializeDatabase()).rejects.toThrow('upgrade repair boom');
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    reconcileSpy.mockImplementationOnce(() => {
      throw new Error('upgrade reconcile boom');
    });
    await initializeDatabase();
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

    // Inject overlapping venue assignments to trigger Phase 3 invariant failure.
    sqlite.exec(`
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-07-01', 1);
      INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#000', 75);
      INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 1, 'theory', 60);
      INSERT INTO venues (id, name) VALUES (1, 'LH-1'), (2, 'LH-2');
      INSERT INTO component_venue_assignments (id, component_id, venue_id, effective_from, effective_until)
      VALUES (1, 1, 1, '2026-07-01', '2026-12-31'),
             (2, 1, 2, '2026-08-01', '2026-12-31');
    `);
    const prevDev = (globalThis as any).__DEV__;
    try {
      // Dev mode: throws and does not advance sentinel.
      (globalThis as any).__DEV__ = true;
      await expect(initializeDatabase()).rejects.toThrow(/INVARIANT_VIOLATION.*overlapping venue/i);
      expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });

      // Production mode: logs error instead of crashing, and STILL does not advance sentinel.
      (globalThis as any).__DEV__ = false;
      await initializeDatabase();
      expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: LATEST_TAG, dirty: false });
    } finally {
      if (prevDev === undefined) delete (globalThis as any).__DEV__;
      else (globalThis as any).__DEV__ = prevDev;
    }

    // Fix the overlap -> retry now succeeds and advances sentinel to NEXT_TAG.
    sqlite.exec(`DELETE FROM component_venue_assignments WHERE id = 2;`);
    repairSpy.mockClear();
    reconcileSpy.mockClear();
    expoDb.getFirstSync.mockClear();

    const finalBoot = await initializeDatabase();
    expect(finalBoot).not.toBeNull();
    expect(repairSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(nonPragmaGetFirstCalls(expoDb)).toHaveLength(3);
    expect(Prefs.getStartupMaintenance()).toEqual({ migrationTag: NEXT_TAG, dirty: false });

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

    // Every attendance SELECT must have a WHERE clause (no full-table SELECT without WHERE).
    const attendanceSelects = executedSql.filter((sql) => /select\b/i.test(sql) && /from\s+"?attendance"?/i.test(sql));
    expect(attendanceSelects.length).toBeGreaterThanOrEqual(2);
    for (const sql of attendanceSelects) {
      expect(sql).toMatch(/\bwhere\b/i);
    }
    expect(attendanceSelects[0]).toMatch(/occurrence_id/i);
  });
});

describe('reconcileAllMarks equivalence and bounded query count', () => {
  it('handles an empty DB with bounded queries and zero schedule input loads', () => {
    const { sqlite, executedSql } = setupFreshDeviceDb();

    executedSql.length = 0;
    atomic((tx: any) => reconcileAllMarks(tx));

    const selectSqls = executedSql.filter((sql) => /^\s*select\b/i.test(sql));
    const updateSqls = executedSql.filter((sql) => /^\s*update\b/i.test(sql));
    expect(selectSqls).toHaveLength(3); // day_rules, schedule_exceptions, attendance only
    expect(updateSqls).toHaveLength(0);
    expect(snapshotAttendance(sqlite)).toEqual([]);
  });

  it('matches reference per-cluster reconcileMarks on a single cluster with overlapping rules, exceptions, shadowed marks, and orphaned blank/null rows', () => {
    const seedSingleCluster = (sqlite: any) => {
      sqlite.exec(`
        INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-01-01', 1);
        INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES
          (1, 1, 'OS', '#000', 75),
          (2, 1, 'CN', '#111', 75);
        INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES
          (1, 1, 'theory', 60),
          (2, 2, 'theory', 60);
        INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES
          (1, 1, 1, '09:00', '10:00'),
          (2, 2, 2, '10:00', '11:00');

        -- Single 14-day cluster: Mon 2026-02-02 (holiday), Tue 2026-02-03 (cancel), Wed 2026-02-04 (follow Mon),
        -- Thu 2026-02-05 (extra class), Mon 2026-02-09 (move to Fri 2026-02-13).
        INSERT INTO day_rules (date, kind, follows_weekday, borrowed_date, reason, created_at) VALUES
          ('2026-02-02', 'off', NULL, NULL, 'Holiday', '2026-01-01'),
          ('2026-02-04', 'follow', 1, '2026-02-02', 'Follow Monday', '2026-01-01');
        INSERT INTO schedule_exceptions (id, component_id, recurring_schedule_id, specific_date, target_date, action, start_time, end_time, reason) VALUES
          (10, 2, 2, '2026-02-03', NULL, 'cancel', NULL, NULL, 'Cancelled'),
          (11, 1, NULL, '2026-02-05', NULL, 'extra', '14:00', '15:00', 'Extra'),
          (12, 1, 1, '2026-02-09', '2026-02-13', 'move', '11:00', '12:00', 'Moved');

        INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status, notes, marked_at) VALUES
          -- Holiday mark -> must shadow
          (1, 'rec_1_2026-02-02', 'resolved', '2026-02-02', 'present', NULL, '2026-02-02T10:00:00Z'),
          -- Cancelled class -> must shadow
          (2, 'rec_2_2026-02-03', 'resolved', '2026-02-03', 'absent', NULL, '2026-02-03T11:00:00Z'),
          -- Previously shadowed mark on a now-running follow-Monday slot -> must restore
          (1, 'rec_1_2026-02-04', 'resolved', '2026-02-04', 'cancelled', 'was:present', '2026-02-04T10:00:00Z'),
          -- Previously shadowed extra class that IS running -> must restore
          (1, 'ex_11', 'resolved', '2026-02-05', 'cancelled', 'was:exempt', '2026-02-05T15:00:00Z'),
          -- Moved class stored on target date -> still running, must stay present
          (1, 'rec_1_2026-02-09', 'resolved', '2026-02-13', 'present', NULL, '2026-02-13T12:00:00Z'),
          -- Orphaned blank occurrence_id row on holiday -> must remain untouched
          (1, '', 'unresolved_legacy', '2026-02-02', 'present', NULL, '2026-02-02T10:00:00Z');
      `);
    };

    // DB A: batched reconcileAllMarks
    const dbA = setupFreshDeviceDb();
    seedSingleCluster(dbA.sqlite);
    dbA.executedSql.length = 0;
    atomic((tx: any) => reconcileAllMarks(tx));

    const selectSqls = dbA.executedSql.filter((sql) => /^\s*select\b/i.test(sql));
    expect(selectSqls.length).toBeLessThanOrEqual(6);
    const snapshotA = snapshotAttendance(dbA.sqlite);

    // DB B: reference per-cluster reconcileMarks
    const dbB = setupFreshDeviceDb();
    seedSingleCluster(dbB.sqlite);
    atomic((tx: any) => runReferenceReconcileAllMarks(dbB.sqlite, tx));
    const snapshotB = snapshotAttendance(dbB.sqlite);

    expect(snapshotA).toEqual(snapshotB);

    // Explicitly verify orphaned blank occurrence_id row was untouched.
    const orphanBlank = snapshotA.find((r: any) => r.occurrence_id === '');
    expect(orphanBlank).toMatchObject({ status: 'present', notes: null });
  });

  function seedComplexMultiClusterDataset(sqlite: any) {
    sqlite.exec(`
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-01-01', 1);
      INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES
        (1, 1, 'OS', '#000', 75),
        (2, 1, 'CN', '#111', 75),
        (3, 1, 'DBMS', '#222', 75),
        (4, 1, 'Algo', '#333', 75);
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

    const insertAtt = sqlite.prepare(
      `INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status, notes, marked_at)
       VALUES (?, ?, ?, ?, ?, ?, '2026-01-01T10:00:00Z')`
    );
    const slotsByDow: Record<number, Array<{ recId: number; compId: number }>> = {
      1: [{ recId: 1, compId: 1 }, { recId: 2, compId: 2 }],
      2: [{ recId: 3, compId: 3 }, { recId: 4, compId: 4 }],
      3: [{ recId: 5, compId: 1 }, { recId: 6, compId: 2 }],
      4: [{ recId: 7, compId: 3 }, { recId: 8, compId: 4 }],
      5: [{ recId: 9, compId: 1 }, { recId: 10, compId: 2 }],
    };

    const insertRule = sqlite.prepare(
      `INSERT INTO day_rules (date, kind, follows_weekday, borrowed_date, reason, created_at)
       VALUES (?, ?, ?, ?, ?, '2026-01-01')`
    );
    const insertEx = sqlite.prepare(
      `INSERT INTO schedule_exceptions (id, component_id, recurring_schedule_id, specific_date, target_date, action, start_time, end_time, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    const insertMany = sqlite.transaction(() => {
      // 1,200 regular attendance rows across ~600 days (~2+ semesters).
      let inserted = 0;
      let dayOffset = 0;
      while (inserted < 1200) {
        const d = addDays('2026-01-05', dayOffset++);
        const dow = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))).getUTCDay();
        const slots = slotsByDow[dow];
        if (!slots) continue;
        for (const s of slots) {
          if (inserted >= 1200) break;
          insertAtt.run(s.compId, `rec_${s.recId}_${d}`, 'resolved', d, inserted % 4 === 0 ? 'absent' : 'present', null);
          inserted++;
        }
      }

      // 18 distinct clusters spaced 21 days apart (> 14-day threshold), mixing:
      // - holidays ('off')
      // - follow-weekday rules with borrowed_date
      // - overlapping adjacent rules within the same cluster
      // - cancel, replace, same-day move, cross-day move, cross-cluster move (> 14 days), extra on normal day, extra on holiday, move onto holiday
      // - previously shadowed marks ('was:present'/'was:absent'/'was:exempt')
      // - orphaned blank ('') and NULL occurrence_id rows
      let exId = 100;
      for (let i = 0; i < 18; i++) {
        const mon = addDays('2026-01-05', i * 21); // Monday
        const tue = addDays(mon, 1);
        const wed = addDays(mon, 2);
        const thu = addDays(mon, 3);
        const fri = addDays(mon, 4);

        if (i % 3 === 0) {
          // Holiday on Monday + extra class on that holiday (must NOT run) + extra class on Tuesday (runs).
          insertRule.run(mon, 'off', null, null, `Holiday ${i}`);
          const holidayExtraId = exId++;
          insertEx.run(holidayExtraId, 1, null, mon, null, 'extra', '14:00', '15:00', 'Extra on holiday');
          insertAtt.run(1, `ex_${holidayExtraId}`, 'resolved', mon, 'present', null);

          const normalExtraId = exId++;
          insertEx.run(normalExtraId, 2, null, tue, null, 'extra', '15:00', '16:00', 'Extra on normal day');
          insertAtt.run(2, `ex_${normalExtraId}`, 'resolved', tue, 'cancelled', 'was:present');
        } else if (i % 3 === 1) {
          // Follow Tuesday on Monday (with borrowed_date) + overlapping cancel on Wednesday + replace on Thursday.
          insertRule.run(mon, 'follow', 2, tue, `Follow Tuesday ${i}`);
          insertEx.run(exId++, 1, 5, wed, null, 'cancel', null, null, `Cancel ${i}`);
          insertEx.run(exId++, 3, 7, thu, null, 'replace', '11:00', '12:00', `Replace ${i}`);
          // Shadowed mark on the borrowed Tuesday slot running on Monday -> must restore.
          insertAtt.run(3, `rec_3_${mon}`, 'resolved', mon, 'cancelled', 'was:exempt');
          // Orphaned blank occurrence_id row on an affected date (occurrence_id has UNIQUE constraint, so insert once).
          if (i === 1) {
            insertAtt.run(1, '', 'unresolved_legacy', mon, 'present', null);
          }
        } else {
          // Cross-day move inside cluster (Mon -> Fri) + holiday on Thu + move onto Thu holiday (must shadow!).
          insertEx.run(exId++, 1, 1, mon, fri, 'move', '13:00', '14:00', `Move ${i}`);
          insertRule.run(thu, 'off', null, null, `Thu Holiday ${i}`);
          insertEx.run(exId++, 2, 2, mon, thu, 'move', '14:00', '15:00', `Move onto holiday ${i}`);
        }
      }

      // Cross-cluster move spanning > 14 days (bridges cluster 1 and cluster 2).
      const bridgeSrc = addDays('2026-01-05', 21 + 4); // Fri of cluster 1
      const bridgeDst = addDays('2026-01-05', 42 + 4); // Fri of cluster 2 (21 days later)
      insertEx.run(exId++, 1, 9, bridgeSrc, bridgeDst, 'move', '16:00', '17:00', 'Cross-cluster move');
      sqlite
        .prepare("UPDATE attendance SET date = ?, status = 'cancelled', notes = 'was:present' WHERE occurrence_id = ?")
        .run(bridgeDst, `rec_9_${bridgeSrc}`);
    });
    insertMany();
  }

  it('matches reference per-cluster reconcileMarks row-for-row across 18 complex clusters, stays within bounded single-pass queries, and runs under 25 ms median', () => {
    // DB A: batched reconcileAllMarks
    const dbA = setupFreshDeviceDb();
    seedComplexMultiClusterDataset(dbA.sqlite);

    dbA.executedSql.length = 0;
    atomic((tx: any) => reconcileAllMarks(tx));

    const selectSqls = dbA.executedSql.filter((sql) => /^\s*select\b/i.test(sql));
    const attendanceScans = selectSqls.filter((sql) => /from\s+"?attendance"?/i.test(sql));
    const exceptionScans = selectSqls.filter((sql) => /from\s+"?schedule_exceptions"?/i.test(sql));
    const dayRuleScans = selectSqls.filter((sql) => /from\s+"?day_rules"?/i.test(sql));

    // Bounded single-pass query count completely independent of the 18 clusters.
    expect(attendanceScans).toHaveLength(1);
    expect(exceptionScans).toHaveLength(1);
    expect(dayRuleScans).toHaveLength(1);
    expect(selectSqls.length).toBeLessThanOrEqual(6);

    const snapshotA = snapshotAttendance(dbA.sqlite);

    // DB B: reference per-cluster reconcileMarks (using CalendarService.scheduleIn)
    const dbB = setupFreshDeviceDb();
    seedComplexMultiClusterDataset(dbB.sqlite);
    atomic((tx: any) => runReferenceReconcileAllMarks(dbB.sqlite, tx));
    const snapshotB = snapshotAttendance(dbB.sqlite);

    // Exact functional equivalence across all 1,200+ attendance rows.
    expect(snapshotA).toEqual(snapshotB);

    // Sanity check that shadowed, restored, and orphaned blank rows actually exercised all transitions.
    expect(snapshotA.some((r: any) => r.status === 'cancelled' && /^was:(present|absent|exempt)$/.test(r.notes ?? ''))).toBe(true);
    expect(snapshotA.some((r: any) => r.occurrence_id === '' && r.status === 'present' && r.notes === null)).toBe(true);

    // Benchmark median latency over 9 runs on DB A.
    mockDevice.db = dbA.db;
    mockDevice.expoDb = dbA.expoDb;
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
