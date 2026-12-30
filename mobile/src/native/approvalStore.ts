import { Directory, File, Paths } from 'expo-file-system';
import { decodePendingApprovals, encodePendingApprovals, type PendingApprovalRecord } from '../lib/approval';

/**
 * On-device pending approval intents (P4-06). One small JSON file per signed-in user (scoped by
 * instance URL and user id, like offline drafts) holding at most one intent per project. These
 * are intents only, never confirmations: nothing here is sent automatically, and the file is
 * removed on sign-out or credential revocation.
 */

const APPROVAL_DIR = 'acme-pending-approvals';

function safeKey(value: string, fallback: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '_');
  return cleaned.length > 0 ? cleaned.slice(0, 40) : fallback;
}

function approvalsFile(userId: string, instanceUrl: string | undefined): File {
  const dir = new Directory(Paths.document, APPROVAL_DIR);
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  const userKey = safeKey(userId, 'anonymous');
  const name = instanceUrl === undefined || instanceUrl.length === 0
    ? 'approvals-' + userKey + '.json'
    : 'approvals-' + safeKey(instanceUrl, 'instance') + '-' + userKey + '.json';
  return new File(dir, name);
}

export async function loadPendingApprovals(userId: string, instanceUrl?: string): Promise<PendingApprovalRecord[]> {
  try {
    const file = approvalsFile(userId, instanceUrl);
    if (!file.exists) return [];
    return decodePendingApprovals(await file.text());
  } catch {
    return [];
  }
}

export async function savePendingApprovals(userId: string, instanceUrl: string | undefined, records: PendingApprovalRecord[]): Promise<void> {
  try {
    const file = approvalsFile(userId, instanceUrl);
    if (!file.exists) file.create({ intermediates: true, overwrite: true });
    await file.write(encodePendingApprovals(records));
  } catch {
    // Persistence is best-effort; the screen still holds the intent for this session.
  }
}

/** Sign-out / credential revocation: removes every stored intent. Best-effort. */
export async function clearPendingApprovals(): Promise<void> {
  try {
    const dir = new Directory(Paths.document, APPROVAL_DIR);
    if (dir.exists) dir.delete();
  } catch {
    // Cleanup is best-effort; sign-out must still complete.
  }
}
