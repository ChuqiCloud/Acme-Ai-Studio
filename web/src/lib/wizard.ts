/**
 * Pure helpers behind the import wizard (task P3-01: 导入向导).
 *
 * Everything the wizard validates before calling `POST /v1/projects` lives here so the browser
 * and the unit tests run the same rules: script text is split into paragraphs on blank lines
 * (the shape `POST /script-revisions` accepts), and a yuan budget string becomes an integer
 * number of minor units because money is never stored as a float.
 */
export const MAX_PARAGRAPHS = 500;
export const MAX_PARAGRAPH_CHARS = 50000;

/** Splits pasted or file-loaded script text into trimmed, non-empty paragraphs. */
export function splitScript(text: string): string[] {
  return text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n[ \t]*\r?\n/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
}

/** Returns a user-facing reason the paragraphs would be rejected, or null when they fit. */
export function scriptProblem(paragraphs: string[]): string | null {
  if (paragraphs.length > MAX_PARAGRAPHS) {
    return '剧本分段过多：' + paragraphs.length + ' 段，最多 ' + MAX_PARAGRAPHS + ' 段';
  }
  const tooLong = paragraphs.findIndex((paragraph) => paragraph.length > MAX_PARAGRAPH_CHARS);
  if (tooLong >= 0) {
    return '第 ' + (tooLong + 1) + ' 段超过 ' + MAX_PARAGRAPH_CHARS + ' 字上限';
  }
  return null;
}

/**
 * Parses a yuan amount typed by the user into integer minor units (cents). An empty field is
 * zero (the server accepts a zero budget). Anything other than digits with up to two decimals
 * returns null so the wizard can point at the field instead of sending a rounded amount.
 */
/** Encodes bytes as standard base64 without spreading a large array onto the call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

export function parseBudgetInput(raw: string): number | null {
  const text = raw.trim();
  if (text === '') return 0;
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  const minor = Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
  return Number.isSafeInteger(minor) ? minor : null;
}
