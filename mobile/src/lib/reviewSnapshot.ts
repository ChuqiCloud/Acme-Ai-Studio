import type { ProjectReviewState } from './types';

/**
 * Last-known review snapshot for offline recovery (P4-04).
 *
 * When the phone had loaded a project's review state before losing connectivity or being
 * killed, the snapshot lets the reviewer reopen the shot, see the version they were looking at
 * and compose an offline draft pinned to it. It is a cache only: every write still goes through
 * the server's version guards when connectivity returns. Corrupt or foreign snapshots are
 * dropped rather than trusted.
 */

export const SNAPSHOT_VERSION = 1;

export function encodeReviewSnapshot(projectId: string, state: ProjectReviewState): string {
  return JSON.stringify({ version: SNAPSHOT_VERSION, projectId, savedAt: new Date().toISOString(), state });
}

export function decodeReviewSnapshot(raw: string | null, projectId: string): ProjectReviewState | null {
  if (raw === null || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const body = parsed as { version?: unknown; projectId?: unknown; state?: unknown };
  if (body.version !== SNAPSHOT_VERSION) return null;
  if (body.projectId !== projectId) return null;
  const state = body.state;
  if (typeof state !== 'object' || state === null) return null;
  const s = state as Partial<ProjectReviewState>;
  if (s.projectId !== projectId) return null;
  if (!Array.isArray(s.shots) || !Array.isArray(s.candidates) || !Array.isArray(s.annotations) || !Array.isArray(s.decisions)) return null;
  if (typeof s.counts !== 'object' || s.counts === null) return null;
  return state as ProjectReviewState;
}

/** Safe file-system alias for a project id (never a path; non-alphanumerics become '_'). */
export function snapshotFileKey(projectId: string): string {
  const cleaned = projectId.replace(/[^A-Za-z0-9_-]/g, '_');
  return cleaned.length > 0 ? cleaned.slice(0, 80) : 'project';
}
