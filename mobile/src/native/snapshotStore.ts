import { Directory, File, Paths } from 'expo-file-system';
import { decodeReviewSnapshot, encodeReviewSnapshot, snapshotFileKey } from '../lib/reviewSnapshot';
import type { ProjectReviewState } from '../lib/types';

/**
 * On-device last-known review snapshot (P4-04). One small JSON file per project under the
 * document directory; used only to show what the reviewer was looking at while offline. Never
 * trusted for writes: every draft still carries its pinned versions and the server enforces
 * them on sync.
 */

const SNAPSHOT_DIR = 'acme-review-snapshots';

function snapshotFile(projectId: string): File {
  const dir = new Directory(Paths.document, SNAPSHOT_DIR);
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return new File(dir, snapshotFileKey(projectId) + '.json');
}

export async function loadReviewSnapshot(projectId: string): Promise<ProjectReviewState | null> {
  try {
    const file = snapshotFile(projectId);
    if (!file.exists) return null;
    return decodeReviewSnapshot(await file.text(), projectId);
  } catch {
    return null;
  }
}

export async function saveReviewSnapshot(projectId: string, state: ProjectReviewState): Promise<void> {
  try {
    const file = snapshotFile(projectId);
    if (!file.exists) file.create({ intermediates: true, overwrite: true });
    await file.write(encodeReviewSnapshot(projectId, state));
  } catch {
    // Snapshot persistence is best-effort; a failure must not interrupt review.
  }
}

/**
 * P4-05 credential revocation / sign-out: removes every cached review snapshot so a shared
 * device keeps no traces of the previous reviewer's projects. Best-effort by design.
 */
export async function clearReviewSnapshots(): Promise<void> {
  try {
    const dir = new Directory(Paths.document, SNAPSHOT_DIR);
    if (dir.exists) dir.delete();
  } catch {
    // Cleanup is best-effort; sign-out must still complete.
  }
}
