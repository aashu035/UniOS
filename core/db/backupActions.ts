import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { getLocalDateString } from '../utils/date';

/** A backup holds database rows only (no files), so 100 MB is far above any real one. */
export const MAX_BACKUP_BYTES = 100 * 1024 * 1024;
const EXPORT_NAME = /^unios-backup-\d{4}-\d{2}-\d{2}\.json$/;

/**
 * Backup actions shared by More → Backup & export and the Profile screen, so
 * there is one way to export and one way to restore.
 */
export async function exportAndShare(): Promise<'shared' | 'saved'> {
  const { exportBackup } = await import('./backup');
  const json = await exportBackup();
  // A dated name, so backups sent over WhatsApp are easy to tell apart.
  const name = `unios-backup-${getLocalDateString(new Date())}.json`;
  const uri = `${FileSystem.cacheDirectory}${name}`;
  // Each export is a full copy of the student's data. Keep only the newest one in
  // the cache: the share sheet may still be reading this one after it returns.
  const old = await FileSystem.readDirectoryAsync(FileSystem.cacheDirectory ?? '').catch(() => [] as string[]);
  for (const f of old) if (EXPORT_NAME.test(f) && f !== name) await FileSystem.deleteAsync(`${FileSystem.cacheDirectory}${f}`, { idempotent: true }).catch(() => {});
  await FileSystem.writeAsStringAsync(uri, json);
  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(uri, { mimeType: 'application/json', dialogTitle: 'Save or send your UniOS backup', UTI: 'public.json' });
    return 'shared';
  }
  return 'saved';
}

/**
 * Let the user pick a backup file and return its text, or null if cancelled.
 * Any file type is allowed: WhatsApp and Drive often rename the .json file
 * (e.g. "DOC-20261007-WA0003._"), and the backup's own format check decides.
 */
export async function pickBackupText(): Promise<string | null> {
  const DocumentPicker = await import('expo-document-picker');
  const result = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true });
  if (result.canceled || !result.assets?.length) return null;
  const { uri, size } = result.assets[0];
  try {
    // Reading a huge file (a video picked by mistake) into one string would crash the app.
    const bytes = size ?? ((await FileSystem.getInfoAsync(uri)) as { size?: number }).size ?? 0;
    if (bytes > MAX_BACKUP_BYTES) throw new Error('That file is too large to be a UniOS backup. Pick the .json file you exported from UniOS.');
    return await FileSystem.readAsStringAsync(uri);
  } finally {
    // The picker's copy in the cache is no longer needed.
    await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
  }
}

export async function restoreFromText(json: string): Promise<void> {
  const { importBackup } = await import('./backup');
  await importBackup(json);
}
