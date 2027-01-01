import { create } from 'zustand';
import type { AuthSession, BatchProgress, BudgetExceededDetails, FrozenQuote, ShotOverrideInput } from '../lib/types';

/**
 * Only transient editing state lives here: the ticked skills, the narrowed shot range, the quote
 * on screen and the confirmation in flight. Server-owned data (messages, plans, batches) stays in
 * TanStack Query so a reload re-reads the truth instead of trusting a stale local copy.
 */
export interface SelectionDraft {
  packageIds: string[];
  /** null means "the conversation scope", which the server resolves and persists. */
  shotIds: string[] | null;
  /** Per-shot overrides (P3-12): each carries its reason; empty entries are pruned on send. */
  shotOverrides: Record<string, ShotOverrideInput>;
  /** Existing approved asset revisions the user chose per input slot (select existing asset remedy). */
  externalInputs: Record<string, string>;
  /** Name of the preset currently applied, for display only. */
  presetName: string | null;
}

export interface QuoteFailure {
  code: string;
  detailCode: string | null;
  message: string;
  budget: BudgetExceededDetails | null;
}

export interface QuoteState {
  quote: FrozenQuote | null;
  failure: QuoteFailure | null;
  pending: boolean;
  /** True when the quote on screen was re-priced and the previous one is therefore superseded. */
  repriced: boolean;
}

interface StudioState {
  session: AuthSession | null;
  activeProjectId: string | null;
  activeConversationId: string | null;
  selection: SelectionDraft;
  quoted: QuoteState;
  /** The selection the quote on screen was priced from, so a changed tick is visibly stale. */
  pricedKey: string | null;
  /** Idempotency key of the confirmation in flight, so a retry cannot reserve twice. */
  confirmKey: string | null;
  batchId: string | null;
  batch: BatchProgress | null;
  notice: string | null;
  /** null = auto: the home page when the account has no projects yet, otherwise the studio. */
  view: 'home' | 'studio' | null;
  /** Template the import wizard was opened for; null keeps the wizard closed. */
  wizardTemplate: string | null;
  /** Which studio panel the workspace shows: the chat, the screenplay workbench, the asset library, the desktop bridge or the admin capability catalog. */
  panel: 'chat' | 'script' | 'books' | 'assets' | 'continuity' | 'brief' | 'pro' | 'cut' | 'catalog' | 'ops' | 'desktop';
  setPanel(panel: 'chat' | 'script' | 'books' | 'assets' | 'continuity' | 'brief' | 'pro' | 'cut' | 'catalog' | 'ops' | 'desktop'): void;
  /** One-shot prompt handed to the next visible ChatPanel (from video workspaces or flow cards). */
  pendingChatPrompt: { text: string; autoSend: boolean; nonce: number } | null;
  requestChatPrompt(text: string, autoSend?: boolean): void;
  clearPendingChatPrompt(): void;

  setView(view: 'home' | 'studio' | null): void;
  openWizard(templateId: string | null): void;
  setSession(session: AuthSession | null): void;
  setProject(projectId: string | null): void;
  setConversation(conversationId: string | null): void;
  setSelection(patch: Partial<SelectionDraft>): void;
  togglePackage(packageId: string): void;
  toggleShot(shotId: string): void;
  setShotOverride(shotId: string, override: ShotOverrideInput | null): void;
  clearShotOverride(shotId: string): void;
  setExternalInput(slot: string, value: string | null): void;
  applyPreset(presetName: string | null, packageIds: string[], options?: { shotIds?: string[] | null }): void;
  setQuote(state: Partial<QuoteState>): void;
  setPricedKey(key: string | null): void;
  resetQuote(): void;
  setConfirmKey(key: string | null): void;
  setBatch(batch: BatchProgress | null): void;
  setNotice(notice: string | null): void;
}

export const useStudio = create<StudioState>((set, get) => ({
  session: null,
  activeProjectId: null,
  activeConversationId: null,
  selection: { packageIds: [], shotIds: null, shotOverrides: {}, externalInputs: {}, presetName: null },
  quoted: { quote: null, failure: null, pending: false, repriced: false },
  pricedKey: null,
  confirmKey: null,
  batchId: null,
  batch: null,
  notice: null,
  view: null,
  wizardTemplate: null,
  panel: 'chat',

  pendingChatPrompt: null,
  requestChatPrompt: (text, autoSend = false) => set({ pendingChatPrompt: { text, autoSend, nonce: Date.now() + Math.random() } }),
  clearPendingChatPrompt: () => set({ pendingChatPrompt: null }),
  setView: (view) => set({ view }),
  setPanel: (panel) => set({ panel }),
  openWizard: (wizardTemplate) => set({ wizardTemplate }),
  setSession: (session) => set({ session }),
  setProject: (activeProjectId) => set({ activeProjectId, activeConversationId: null, batchId: null, batch: null }),
  setConversation: (activeConversationId) => set({ activeConversationId, quoted: { quote: null, failure: null, pending: false, repriced: false }, batchId: null, batch: null }),
  setSelection: (patch) => set({ selection: { ...get().selection, ...patch } }),
  togglePackage: (packageId) => {
    const { packageIds } = get().selection;
    const next = packageIds.includes(packageId) ? packageIds.filter((id) => id !== packageId) : [...packageIds, packageId].sort();
    set({ selection: { ...get().selection, packageIds: next } });
  },
  toggleShot: (shotId) => {
    const current = get().selection.shotIds;
    const base = current === null ? [] : current;
    const next = base.includes(shotId) ? base.filter((id) => id !== shotId) : [...base, shotId];
    set({ selection: { ...get().selection, shotIds: next } });
  },
  setShotOverride: (shotId, override) => {
    const current = get().selection.shotOverrides;
    const next = { ...current };
    if (override === null) delete next[shotId];
    else next[shotId] = override;
    set({ selection: { ...get().selection, shotOverrides: next } });
  },
  clearShotOverride: (shotId) => {
    const next = { ...get().selection.shotOverrides };
    delete next[shotId];
    set({ selection: { ...get().selection, shotOverrides: next } });
  },
  setExternalInput: (slot, value) => {
    const next = { ...get().selection.externalInputs };
    if (value === null || value.length === 0) delete next[slot];
    else next[slot] = value;
    set({ selection: { ...get().selection, externalInputs: next } });
  },
  applyPreset: (presetName, packageIds, options) => {
    const current = get().selection;
    const selected = new Set(packageIds);
    const overrides: Record<string, ShotOverrideInput> = {};
    for (const [shotId, entry] of Object.entries(current.shotOverrides)) {
      const remaining = (entry.skipPackageIds ?? []).filter((id) => selected.has(id));
      const kept = { ...entry, ...(entry.skipPackageIds === undefined ? {} : { skipPackageIds: remaining }) };
      if ((kept.skipPackageIds?.length ?? 0) > 0 || (kept.durationSeconds ?? null) !== null) overrides[shotId] = kept;
    }
    set({
      selection: {
        ...current,
        packageIds: [...selected].sort(),
        shotOverrides: overrides,
        presetName,
        ...(options?.shotIds === undefined ? {} : { shotIds: options.shotIds }),
      },
    });
  },
  setQuote: (patch) => set({ quoted: { ...get().quoted, ...patch } }),
  setPricedKey: (pricedKey) => set({ pricedKey }),
  resetQuote: () => set({ quoted: { quote: null, failure: null, pending: false, repriced: false }, pricedKey: null, confirmKey: null }),
  setConfirmKey: (confirmKey) => set({ confirmKey }),
  setBatch: (batch) => set({ batch, batchId: batch?.batchId ?? null }),
  setNotice: (notice) => set({ notice }),
}));
