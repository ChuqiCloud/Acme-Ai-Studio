import { create } from 'zustand';
import type { AuthSession, BatchProgress, BudgetExceededDetails, FrozenQuote } from '../lib/types';

/**
 * Only transient editing state lives here: the ticked skills, the narrowed shot range, the quote
 * on screen and the confirmation in flight. Server-owned data (messages, plans, batches) stays in
 * TanStack Query so a reload re-reads the truth instead of trusting a stale local copy.
 */
export interface SelectionDraft {
  packageIds: string[];
  /** null means "the conversation scope", which the server resolves and persists. */
  shotIds: string[] | null;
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
  /** Which studio panel the workspace shows: the chat, the screenplay workbench, the asset library or the admin capability catalog. */
  panel: 'chat' | 'script' | 'assets' | 'pro' | 'cut' | 'catalog';
  setPanel(panel: 'chat' | 'script' | 'assets' | 'pro' | 'cut' | 'catalog'): void;

  setView(view: 'home' | 'studio' | null): void;
  openWizard(templateId: string | null): void;
  setSession(session: AuthSession | null): void;
  setProject(projectId: string | null): void;
  setConversation(conversationId: string | null): void;
  setSelection(patch: Partial<SelectionDraft>): void;
  togglePackage(packageId: string): void;
  toggleShot(shotId: string): void;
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
  selection: { packageIds: [], shotIds: null },
  quoted: { quote: null, failure: null, pending: false, repriced: false },
  pricedKey: null,
  confirmKey: null,
  batchId: null,
  batch: null,
  notice: null,
  view: null,
  wizardTemplate: null,
  panel: 'chat',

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
  setQuote: (patch) => set({ quoted: { ...get().quoted, ...patch } }),
  setPricedKey: (pricedKey) => set({ pricedKey }),
  resetQuote: () => set({ quoted: { quote: null, failure: null, pending: false, repriced: false }, pricedKey: null, confirmKey: null }),
  setConfirmKey: (confirmKey) => set({ confirmKey }),
  setBatch: (batch) => set({ batch, batchId: batch?.batchId ?? null }),
  setNotice: (notice) => set({ notice }),
}));
