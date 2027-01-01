export interface StoredScriptDraft {
  projectId: string;
  episodeId: string;
  baseRevisionId: string;
  text: string;
  updatedAt: string;
  userId?: string;
}

const PREFIX = 'acme.draft.script.v1';

function safeLs(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

export function scriptDraftKey(projectId: string, episodeId: string, baseRevisionId: string): string {
  return [PREFIX, projectId, episodeId, baseRevisionId].map(encodeURIComponent).join(':');
}

export function readScriptDraft(projectId: string, episodeId: string, baseRevisionId: string): StoredScriptDraft | null {
  const ls = safeLs();
  if (!ls) return null;
  try {
    const raw = ls.getItem(scriptDraftKey(projectId, episodeId, baseRevisionId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredScriptDraft;
    if (typeof parsed.text !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeScriptDraft(draft: StoredScriptDraft): boolean {
  const ls = safeLs();
  if (!ls) return false;
  try {
    ls.setItem(scriptDraftKey(draft.projectId, draft.episodeId, draft.baseRevisionId), JSON.stringify(draft));
    return true;
  } catch {
    // Quota exceeded -> prune oldest acme.draft.script keys once and retry
    try {
      const keys: string[] = [];
      for (let i = 0; i < ls.length; i++) {
        const k = ls.key(i);
        if (k && k.startsWith(PREFIX)) keys.push(k);
      }
      if (keys.length > 0) ls.removeItem(keys[0]!);
      ls.setItem(scriptDraftKey(draft.projectId, draft.episodeId, draft.baseRevisionId), JSON.stringify(draft));
      return true;
    } catch {
      return false;
    }
  }
}

export function clearScriptDraft(projectId: string, episodeId: string, baseRevisionId: string): void {
  const ls = safeLs();
  if (!ls) return;
  try { ls.removeItem(scriptDraftKey(projectId, episodeId, baseRevisionId)); } catch { /* ignore */ }
}

/** Remembers last work location per user+project so re-opening a project restores panel, episode and shot. */
export interface LastWorkLocation {
  panel?: string;
  episodeId?: string | null;
  shotId?: string | null;
  updatedAt: string;
}
const LOC_PREFIX = 'acme.lastLoc.v1';
export function readLastLocation(projectId: string, userId?: string): LastWorkLocation | null {
  const ls = safeLs();
  if (!ls) return null;
  try {
    const raw = ls.getItem(LOC_PREFIX + ':' + (userId || 'anon') + ':' + projectId);
    return raw ? (JSON.parse(raw) as LastWorkLocation) : null;
  } catch { return null; }
}
export function writeLastLocation(projectId: string, loc: LastWorkLocation, userId?: string): void {
  const ls = safeLs();
  if (!ls) return;
  try { ls.setItem(LOC_PREFIX + ':' + (userId || 'anon') + ':' + projectId, JSON.stringify(loc)); } catch { /* ignore */ }
}
