/**
 * Screenplay workbench rules (task P3-02): version diff, item-by-item adoption, impacted shots
 * and the structured shot breakdown draft.
 *
 * A script revision is an immutable snapshot of ordered paragraphs. Editing always produces a
 * new revision whose parent is the revision it was derived from; a paragraph kept across a
 * revision keeps its `paragraphId`, which is exactly how shot source spans point back at the
 * script. Everything here is pure and integer-indexed so the browser and the unit tests agree
 * on which paragraph changed and which shots are therefore affected.
 */
export interface ParagraphInput {
  paragraphId?: string;
  text: string;
}

export type DeltaKind = 'same' | 'modified' | 'added' | 'removed';

/** One entry of the merged paragraph sequence; `key` is stable within a single diff result. */
export interface ScriptDelta {
  key: string;
  kind: DeltaKind;
  /** Paragraph id in the base revision, when the entry comes from the base. */
  paragraphId: string | null;
  baseIndex: number | null;
  nextIndex: number | null;
  baseText: string;
  nextText: string;
}

export interface ShotSpanRef {
  revisionId: string;
  paragraphId: string;
  startOffset: number;
  endOffset: number;
}

export interface ShotForImpact {
  id: string;
  shotNo: number;
  title: string;
  lockVersion: number;
  sourceSpans?: ShotSpanRef[];
}

export interface ShotImpact {
  shotId: string;
  shotNo: number;
  title: string;
  lockVersion: number;
  reasons: Array<{ paragraphId: string; kind: 'modified' | 'removed'; span: ShotSpanRef }>;
}

export interface ChangeCounts {
  modified: number;
  added: number;
  removed: number;
}

/**
 * Two paragraphs anchor each other when they describe the same paragraph: the same id, or the
 * same text when at least one side carries no id. Edited text under one id is still the same
 * paragraph (it anchors, then reports as modified).
 */
function anchorMatch(a: ParagraphInput, b: ParagraphInput): boolean {
  if (a.paragraphId !== undefined && b.paragraphId !== undefined) return a.paragraphId === b.paragraphId;
  return a.text === b.text;
}

/** Two paragraphs with different ids are different paragraphs, even if their text collides. */
function idConflict(a: ParagraphInput, b: ParagraphInput): boolean {
  return a.paragraphId !== undefined && b.paragraphId !== undefined && a.paragraphId !== b.paragraphId;
}

/**
 * Diffs two ordered paragraph lists. Matching is an LCS over ids/text, so untouched paragraphs
 * stay aligned even when paragraphs are inserted or removed around them; the unmatched runs
 * between anchors are paired positionally as edits (never across two different ids), with
 * leftovers reported as added or removed.
 */
export function diffParagraphs(base: ParagraphInput[], next: ParagraphInput[]): ScriptDelta[] {
  const n = base.length;
  const m = next.length;
  // dp[i][j] = LCS length of base[i..] and next[j..]
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = anchorMatch(base[i], next[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const anchors: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (anchorMatch(base[i], next[j])) {
      anchors.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }

  const items: ScriptDelta[] = [];
  let keySeq = 0;
  const push = (item: Omit<ScriptDelta, 'key'>): void => {
    keySeq += 1;
    items.push({ key: 'k' + keySeq, ...item });
  };
  const flushGap = (bStart: number, bEnd: number, nStart: number, nEnd: number): void => {
    let b = bStart;
    let x = nStart;
    while (b < bEnd && x < nEnd) {
      const left = base[b];
      const right = next[x];
      if (idConflict(left, right)) {
        // Different paragraph ids in the same gap: the base one was removed and a new one added.
        push({ kind: 'removed', paragraphId: left.paragraphId ?? null, baseIndex: b, nextIndex: null, baseText: left.text, nextText: '' });
        push({ kind: 'added', paragraphId: null, baseIndex: null, nextIndex: x, baseText: '', nextText: right.text });
      } else if (left.text === right.text) {
        push({ kind: 'same', paragraphId: left.paragraphId ?? null, baseIndex: b, nextIndex: x, baseText: left.text, nextText: right.text });
      } else {
        push({ kind: 'modified', paragraphId: left.paragraphId ?? null, baseIndex: b, nextIndex: x, baseText: left.text, nextText: right.text });
      }
      b += 1;
      x += 1;
    }
    while (b < bEnd) {
      push({ kind: 'removed', paragraphId: base[b].paragraphId ?? null, baseIndex: b, nextIndex: null, baseText: base[b].text, nextText: '' });
      b += 1;
    }
    while (x < nEnd) {
      push({ kind: 'added', paragraphId: null, baseIndex: null, nextIndex: x, baseText: '', nextText: next[x].text });
      x += 1;
    }
  };

  let bCursor = 0;
  let nCursor = 0;
  for (const [ai, aj] of anchors) {
    flushGap(bCursor, ai, nCursor, aj);
    const left = base[ai];
    const right = next[aj];
    if (left.text === right.text) {
      push({ kind: 'same', paragraphId: left.paragraphId ?? null, baseIndex: ai, nextIndex: aj, baseText: left.text, nextText: right.text });
    } else {
      push({ kind: 'modified', paragraphId: left.paragraphId ?? null, baseIndex: ai, nextIndex: aj, baseText: left.text, nextText: right.text });
    }
    bCursor = ai + 1;
    nCursor = aj + 1;
  }
  flushGap(bCursor, n, nCursor, m);
  return items;
}

export function countChanges(items: ScriptDelta[]): ChangeCounts {
  const counts: ChangeCounts = { modified: 0, added: 0, removed: 0 };
  for (const item of items) {
    if (item.kind === 'modified') counts.modified += 1;
    else if (item.kind === 'added') counts.added += 1;
    else if (item.kind === 'removed') counts.removed += 1;
  }
  return counts;
}

/**
 * Aligns plain-text draft paragraphs to the base revision's paragraph ids.
 *
 * The editor is plain text, so ids are recovered by anchoring on identical text (LCS) and then
 * pairing the remaining base and draft paragraphs positionally inside each gap: an edited
 * paragraph keeps the id of the base paragraph it replaced, which is what lets a shot citation
 * follow the edit. Draft paragraphs past the paired run are new and carry no id.
 */
export function alignDraft(base: ParagraphInput[], draftTexts: string[]): ParagraphInput[] {
  const n = base.length;
  const m = draftTexts.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = base[i].text === draftTexts[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const anchors: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (base[i].text === draftTexts[j]) {
      anchors.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  const out: ParagraphInput[] = new Array<ParagraphInput>(m);
  const fillGap = (bStart: number, bEnd: number, nStart: number, nEnd: number): void => {
    const pair = Math.min(bEnd - bStart, nEnd - nStart);
    for (let k = 0; k < pair; k += 1) {
      const id = base[bStart + k].paragraphId;
      out[nStart + k] = id === undefined ? { text: draftTexts[nStart + k] } : { paragraphId: id, text: draftTexts[nStart + k] };
    }
    for (let k = pair; k < nEnd - nStart; k += 1) {
      out[nStart + k] = { text: draftTexts[nStart + k] };
    }
  };
  let bCursor = 0;
  let nCursor = 0;
  for (const [ai, aj] of anchors) {
    fillGap(bCursor, ai, nCursor, aj);
    const id = base[ai].paragraphId;
    out[aj] = id === undefined ? { text: draftTexts[aj] } : { paragraphId: id, text: draftTexts[aj] };
    bCursor = ai + 1;
    nCursor = aj + 1;
  }
  fillGap(bCursor, n, nCursor, m);
  return out;
}

/**
 * Builds the paragraph list of the new revision from the merged sequence, applying only the
 * changes the author adopted. A modified paragraph keeps the base paragraph id so every shot
 * span that pointed at it still resolves; added paragraphs get no id and the server assigns one.
 */
export function assembleRevision(items: ScriptDelta[], adopted: ReadonlySet<string>): ParagraphInput[] {
  const out: ParagraphInput[] = [];
  for (const item of items) {
    const take = adopted.has(item.key);
    if (item.kind === 'same') {
      out.push(item.paragraphId === null ? { text: item.baseText } : { paragraphId: item.paragraphId, text: item.baseText });
    } else if (item.kind === 'modified') {
      const text = take ? item.nextText : item.baseText;
      out.push(item.paragraphId === null ? { text } : { paragraphId: item.paragraphId, text });
    } else if (item.kind === 'removed') {
      if (!take) out.push(item.paragraphId === null ? { text: item.baseText } : { paragraphId: item.paragraphId, text: item.baseText });
    } else if (take) {
      out.push({ text: item.nextText });
    }
  }
  return out;
}

/**
 * Shots that cite a paragraph of `baseRevisionId` which the diff modifies or removes. A shot
 * citing an added paragraph cannot exist yet; a shot citing untouched paragraphs is unaffected.
 */
export function impactedShots(shots: ShotForImpact[], items: ScriptDelta[], baseRevisionId: string): ShotImpact[] {
  const changed = new Map<string, 'modified' | 'removed'>();
  for (const item of items) {
    if ((item.kind === 'modified' || item.kind === 'removed') && item.paragraphId !== null) changed.set(item.paragraphId, item.kind);
  }
  const out: ShotImpact[] = [];
  for (const shot of shots) {
    const reasons: ShotImpact['reasons'] = [];
    for (const span of shot.sourceSpans ?? []) {
      if (span.revisionId !== baseRevisionId) continue;
      const kind = changed.get(span.paragraphId);
      if (kind === undefined) continue;
      // The same paragraph may be cited twice by one shot (two spans); keep each span once.
      if (reasons.some((r) => r.span.paragraphId === span.paragraphId && r.span.startOffset === span.startOffset && r.span.endOffset === span.endOffset)) continue;
      reasons.push({ paragraphId: span.paragraphId, kind, span });
    }
    if (reasons.length > 0) {
      out.push({ shotId: shot.id, shotNo: shot.shotNo, title: shot.title, lockVersion: shot.lockVersion, reasons });
    }
  }
  return out.sort((a, b) => a.shotNo - b.shotNo || a.shotId.localeCompare(b.shotId));
}

/**
 * Re-points the spans of an impacted shot at a newer revision for the paragraphs whose change
 * was adopted. Paragraphs that were deleted cannot be re-pointed and are left as-is so the shot
 * stays visibly flagged. Offsets past the new text are clamped to its length.
 */
export function rebaseShotSpans(
  spans: ShotSpanRef[],
  baseRevisionId: string,
  newRevisionId: string,
  newTexts: ReadonlyMap<string, string>,
): ShotSpanRef[] {
  return spans.map((span) => {
    if (span.revisionId !== baseRevisionId) return span;
    const text = newTexts.get(span.paragraphId);
    if (text === undefined) return span;
    const endOffset = Math.min(span.endOffset, text.length);
    const startOffset = Math.min(span.startOffset, Math.max(0, endOffset - 1));
    return { revisionId: newRevisionId, paragraphId: span.paragraphId, startOffset, endOffset };
  });
}

export interface SentenceSpan {
  start: number;
  end: number;
  text: string;
}

/** Splits paragraph text into sentence spans with offsets into the original text. */
export function segmentSentences(text: string): SentenceSpan[] {
  const out: SentenceSpan[] = [];
  const pattern = /[^。！？!?…\n]+[。！？!?…]*/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const raw = match[0];
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const lead = raw.length - raw.trimStart().length;
    const start = match.index + lead;
    out.push({ start, end: start + trimmed.length, text: trimmed });
  }
  return out;
}

export interface BreakdownParagraph {
  paragraphId: string;
  ordinal: number;
  text: string;
}

export interface DraftShotSource {
  paragraphId: string;
  startOffset: number;
  endOffset: number;
  excerpt: string;
}

export interface DraftShot {
  key: string;
  title: string;
  description: string;
  paragraphId: string;
  paragraphOrdinal: number;
  sentenceCount: number;
  sources: DraftShotSource[];
}

const SHOT_MAX_CHARS = 64;
const SHOT_MAX_SENTENCES = 3;
const TITLE_MAX_CHARS = 24;

function clipTitle(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= TITLE_MAX_CHARS ? flat : flat.slice(0, TITLE_MAX_CHARS) + '…';
}

/**
 * Deterministic structured shot breakdown: each paragraph is cut on sentence boundaries into
 * shots of at most three sentences or 64 characters, every shot citing the exact source span it
 * was derived from. Re-running it on the same revision always yields the same shot list.
 */
export function breakdownShots(paragraphs: BreakdownParagraph[]): DraftShot[] {
  const out: DraftShot[] = [];
  for (const paragraph of paragraphs) {
    const sentences = segmentSentences(paragraph.text);
    let group: SentenceSpan[] = [];
    let chars = 0;
    const flush = (): void => {
      if (group.length === 0) return;
      const startOffset = group[0].start;
      const endOffset = group[group.length - 1].end;
      const description = group.map((s) => s.text).join('');
      out.push({
        key: paragraph.paragraphId + ':' + startOffset + '-' + endOffset,
        title: clipTitle(group[0].text),
        description,
        paragraphId: paragraph.paragraphId,
        paragraphOrdinal: paragraph.ordinal,
        sentenceCount: group.length,
        sources: [{ paragraphId: paragraph.paragraphId, startOffset, endOffset, excerpt: description }],
      });
      group = [];
      chars = 0;
    };
    for (const sentence of sentences) {
      if (group.length > 0 && (group.length >= SHOT_MAX_SENTENCES || chars + sentence.text.length > SHOT_MAX_CHARS)) flush();
      group.push(sentence);
      chars += sentence.text.length;
    }
    flush();
  }
  return out;
}

/** Server-validatable `shots` draft: only fields the draft schema knows are included. */
export function shotsDraftPayload(drafts: DraftShot[]): { shots: Array<{ title: string; description: string; sources: DraftShotSource[] }> } {
  return {
    shots: drafts.map((draft) => ({
      title: draft.title,
      description: draft.description,
      sources: draft.sources.map((source) => ({ ...source })),
    })),
  };
}
