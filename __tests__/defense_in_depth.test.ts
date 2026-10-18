/**
 * Defense-in-depth checks (review of 2026-10-18). The app's own screens already
 * block each case below; these tests pin the same rule one layer down, where a
 * crafted backup, a future screen or a direct call could otherwise reach it.
 */
import { createDeviceDb } from '../testing/expoSqliteHarness';

// ---- shared mocks ---------------------------------------------------------
const fsCalls = { deleted: [] as string[], copied: [] as string[], read: [] as string[], written: [] as string[] };
let cacheFiles: string[] = [];
let pickedAsset: { uri: string; size?: number } | null = null;
let infoSize = 0;

jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  documentDirectory: 'file:///docs/',
  EncodingType: { Base64: 'base64' },
  writeAsStringAsync: jest.fn(async (uri: string) => { fsCalls.written.push(uri); }),
  readAsStringAsync: jest.fn(async (uri: string) => { fsCalls.read.push(uri); return '{"format":"unios-backup"}'; }),
  readDirectoryAsync: jest.fn(async () => cacheFiles),
  deleteAsync: jest.fn(async (uri: string) => { fsCalls.deleted.push(uri); }),
  copyAsync: jest.fn(async ({ to }: { to: string }) => { fsCalls.copied.push(to); }),
  getInfoAsync: jest.fn(async () => ({ exists: true, size: infoSize, isDirectory: true })),
  makeDirectoryAsync: jest.fn(async () => {}),
}));
jest.mock('expo-sharing', () => ({ isAvailableAsync: async () => true, shareAsync: async () => {} }));
jest.mock('expo-document-picker', () => ({
  getDocumentAsync: async () => (pickedAsset ? { canceled: false, assets: [pickedAsset] } : { canceled: true, assets: [] }),
}));
jest.mock('react-native-get-random-values', () => ({}));
jest.mock('uuid', () => ({ v4: () => '0a1b2c3d-1111-4aaa-8bbb-000000000001' }));
jest.mock('react-native-blob-util', () => ({ default: { fs: { hash: async () => 'hash' } } }));

const mockDevice: { db?: any; expoDb?: any } = {};
jest.mock('../core/db/client', () => ({
  get db() { return mockDevice.db; },
  get expoDb() { return mockDevice.expoDb; },
}));
jest.mock('../core/db/backup', () => ({ exportBackup: async () => '{}', importBackup: async () => {} }));

beforeEach(() => {
  fsCalls.deleted.length = 0; fsCalls.copied.length = 0; fsCalls.read.length = 0; fsCalls.written.length = 0;
  cacheFiles = []; pickedAsset = null; infoSize = 0;
});

// ---- 1. exported backups do not pile up in the cache ----------------------
describe('backup export', () => {
  const { exportAndShare } = require('../core/db/backupActions');

  it('deletes earlier exports from the cache and keeps only the new one', async () => {
    cacheFiles = ['unios-backup-2026-10-01.json', 'unios-backup-2026-10-10.json', 'DocumentPicker', 'other.json'];
    await exportAndShare();
    const written = fsCalls.written[0];
    expect(written).toMatch(/^file:\/\/\/cache\/unios-backup-\d{4}-\d{2}-\d{2}\.json$/);
    expect(fsCalls.deleted.sort()).toEqual(['file:///cache/unios-backup-2026-10-01.json', 'file:///cache/unios-backup-2026-10-10.json']);
    expect(fsCalls.deleted).not.toContain(written);
  });
});

// ---- 2. restore refuses a file too large to be a backup -------------------
describe('backup restore size limit', () => {
  const { pickBackupText, MAX_BACKUP_BYTES } = require('../core/db/backupActions');

  it('refuses an oversized file without reading it, and deletes the picked copy', async () => {
    pickedAsset = { uri: 'file:///cache/DocumentPicker/big.json', size: MAX_BACKUP_BYTES + 1 };
    await expect(pickBackupText()).rejects.toThrow(/too large/i);
    expect(fsCalls.read).toEqual([]);
    expect(fsCalls.deleted).toEqual(['file:///cache/DocumentPicker/big.json']);
  });

  it('checks the size on disk when the picker does not report one', async () => {
    pickedAsset = { uri: 'file:///cache/DocumentPicker/nosize.json' };
    infoSize = MAX_BACKUP_BYTES + 1;
    await expect(pickBackupText()).rejects.toThrow(/too large/i);
    expect(fsCalls.read).toEqual([]);
  });

  it('reads a normal backup, then deletes the picked copy', async () => {
    pickedAsset = { uri: 'file:///cache/DocumentPicker/ok.json', size: 2048 };
    await expect(pickBackupText()).resolves.toBe('{"format":"unios-backup"}');
    expect(fsCalls.deleted).toEqual(['file:///cache/DocumentPicker/ok.json']);
  });

  it('allows a backup exactly at the limit', async () => {
    pickedAsset = { uri: 'file:///cache/DocumentPicker/edge.json', size: MAX_BACKUP_BYTES };
    await expect(pickBackupText()).resolves.toBe('{"format":"unios-backup"}');
  });
});

// ---- 3. saveFile only writes names the app can later open and delete -----
describe('FileManager.saveFile', () => {
  const { FileManager } = require('../core/fs/FileManager');

  it.each(['/../../SQLite/unios.db', 'pdf/../../x', 'pdf%2F..%2Fx', 'a:b', ''])('refuses extension %p and copies nothing', async (ext) => {
    await expect(FileManager.saveFile('file:///cache/pick.pdf', ext, undefined, 'hash')).rejects.toThrow();
    expect(fsCalls.copied).toEqual([]);
  });

  it('refuses a reused name that is not a stored upload', async () => {
    await expect(FileManager.saveFile('file:///cache/pick.pdf', 'pdf', '../SQLite/unios.db', 'hash')).rejects.toThrow();
    expect(fsCalls.copied).toEqual([]);
  });

  it('saves a normal file under <uuid>.<ext>', async () => {
    infoSize = 10;
    const r = await FileManager.saveFile('file:///cache/pick.pdf', 'pdf', undefined, 'hash');
    expect(r.filename).toMatch(/^[0-9a-f-]{36}\.pdf$/);
    expect(fsCalls.copied).toEqual([`file:///docs/resources/${r.filename}`]);
  });
});

// ---- 4a. the data layer refuses present/absent for a future day ----------
describe('attendance in the future', () => {
  const { AttendanceRepository } = require('../domains/attendance/repository');
  const TODAY = '2026-10-28', PAST = '2026-10-22', FUTURE = '2026-10-29'; // all Thursdays except TODAY (Wed)

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date(`${TODAY}T10:00:00`), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask'] });
    const h = createDeviceDb();
    mockDevice.db = h.db; mockDevice.expoDb = h.expoDb;
    h.sqlite.exec(`
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-07-01', 1);
      INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#000', 75);
      INSERT INTO course_components (id, workspace_id, type, duration_minutes) VALUES (1, 1, 'theory', 60);
      INSERT INTO recurring_schedules (id, component_id, day_of_week, start_time, end_time) VALUES (1, 1, 4, '09:00', '10:00');
      INSERT INTO attendance (component_id, occurrence_id, identity_status, date, status) VALUES (1, 'rec_1_2026-11-05', 'resolved', '2026-11-05', 'exempt');
    `);
  });
  afterEach(() => jest.useRealTimers());

  it.each(['present', 'absent'])('refuses %p for a future class', async (status) => {
    await expect(AttendanceRepository.markAttendance(1, FUTURE, status, `rec_1_${FUTURE}`, 1)).rejects.toThrow(/hasn't happened yet/);
  });

  it.each(['exempt', 'cancelled', 'holiday'])('allows %p for a future class (leave or Off can be known ahead)', async (status) => {
    await expect(AttendanceRepository.markAttendance(1, FUTURE, status, `rec_1_${FUTURE}`, 1)).resolves.toBeTruthy();
  });

  it('allows present for a past class', async () => {
    await expect(AttendanceRepository.markAttendance(1, PAST, 'present', `rec_1_${PAST}`, 1)).resolves.toBeTruthy();
  });

  it('refuses to change an existing future mark to present', async () => {
    await expect(AttendanceRepository.updateExistingStatus('rec_1_2026-11-05', 'present')).rejects.toThrow(/hasn't happened yet/);
    await expect(AttendanceRepository.updateExistingStatus('rec_1_2026-11-05', 'cancelled')).resolves.toBe(true);
  });
});

// ---- 4b. attendance target stays in 1–100 ---------------------------------
describe('attendance target', () => {
  const { WorkspaceRepository } = require('../domains/workspace/repository');
  const { sanitizeRestoredValues } = require('../core/db/backupValidation');
  const { isAttendanceTarget } = require('../domains/academic/logic');

  beforeEach(() => {
    const h = createDeviceDb();
    mockDevice.db = h.db; mockDevice.expoDb = h.expoDb;
    h.sqlite.exec(`
      INSERT INTO semesters (id, number, name, start_date, is_active) VALUES (1, 5, 'Sem 5', '2026-07-01', 1);
      INSERT INTO workspaces (id, semester_id, name, color, target_attendance) VALUES (1, 1, 'OS', '#000', 75);
    `);
  });

  it.each([0, -5, 101, 150, NaN, Infinity])('updateCourseIdentity refuses %p', async (t) => {
    await expect(WorkspaceRepository.updateCourseIdentity(1, { targetAttendance: t })).rejects.toThrow(/target/i);
  });

  it.each([1, 60, 75, 100])('updateCourseIdentity accepts %p', async (t) => {
    const row = await WorkspaceRepository.updateCourseIdentity(1, { targetAttendance: t });
    expect(row.targetAttendance).toBe(t);
  });

  it('a restored backup with a bad target falls back to the default', () => {
    const backup: any = { tables: { students: [], resources: [], notifications: [], workspaces: [
      { id: 1, targetAttendance: 0 }, { id: 2, targetAttendance: -1 }, { id: 3, targetAttendance: 85 }, { id: 4, targetAttendance: null },
    ] } };
    expect(sanitizeRestoredValues(backup)).toBe(2);
    expect(backup.tables.workspaces.map((w: any) => w.targetAttendance)).toEqual([null, null, 85, null]);
  });

  it('isAttendanceTarget', () => {
    expect([1, 75, 100].every(isAttendanceTarget)).toBe(true);
    expect([0, 100.5, -1, NaN, '75', null].some(isAttendanceTarget)).toBe(false);
  });
});

// ---- 5. no dead notification call on every mark ---------------------------
describe('notifications', () => {
  it('has no no-op attendanceMarked hook left', () => {
    const { NotificationService } = require('../domains/notification/service');
    expect(NotificationService.attendanceMarked).toBeUndefined();
  });
});
