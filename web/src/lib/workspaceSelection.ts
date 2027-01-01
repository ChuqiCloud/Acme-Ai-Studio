const KEY = 'acme.workspace.sel.v1';

interface ProjectSelMap {
  [projectId: string]: {
    panel?: string;
    shotId?: string;
    bookId?: string;
    chapterNo?: number;
    updatedAt?: string;
  };
}

function loadAll(): ProjectSelMap {
  try { return JSON.parse(window.localStorage.getItem(KEY) || '{}') as ProjectSelMap; } catch { return {}; }
}

export function readProjectSelection(projectId: string): ProjectSelMap[string] {
  return loadAll()[projectId] || {};
}

export function patchProjectSelection(projectId: string, patch: Partial<ProjectSelMap[string]>): void {
  try {
    const all = loadAll();
    all[projectId] = { ...(all[projectId] || {}), ...patch, updatedAt: new Date().toISOString() };
    // Keep only 30 most recently touched projects
    const entries = Object.entries(all).sort((a, b) => String(b[1].updatedAt || '').localeCompare(String(a[1].updatedAt || '')));
    const trimmed = Object.fromEntries(entries.slice(0, 30));
    window.localStorage.setItem(KEY, JSON.stringify(trimmed));
  } catch { /* ignore */ }
}
