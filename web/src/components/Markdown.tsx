import { Fragment, type JSX } from 'react';

/**
 * Secure zero-dependency Markdown renderer.
 *
 * Renders Markdown into React elements only (never dangerouslySetInnerHTML, never HTML strings),
 * so raw HTML in model output is shown as inert text. Links are restricted to http(s) and mailto.
 * Supports headings, paragraphs, bold/italic/strikethrough/inline code, fenced and indented code
 * blocks, ordered/unordered lists (nested), blockquotes, horizontal rules, GFM tables and links.
 */

function safeHref(raw: string): string | null {
  const url = raw.trim();
  if (!url) return null;
  if (/^https?:\/\//i.test(url) || /^mailto:[^\s]+$/i.test(url) || url.startsWith('#')) return url;
  return null;
}

function renderInline(text: string, keyPrefix: string): Array<JSX.Element | string> {
  const out: Array<JSX.Element | string> = [];
  let i = 0;
  let buf = '';
  let k = 0;
  const flush = (): void => {
    if (buf) { out.push(buf); buf = ''; }
  };
  const pushEl = (el: JSX.Element): void => { flush(); out.push(el); };

  while (i < text.length) {
    const ch = text[i]!;
    // Escaped character
    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}\[\]()#+\-.!~|>]/.test(text[i + 1]!)) {
      buf += text[i + 1]!;
      i += 2;
      continue;
    }
    // Inline code
    if (ch === '`') {
      let run = 1;
      while (text[i + run] === '`') run += 1;
      const fence = '`'.repeat(run);
      const end = text.indexOf(fence, i + run);
      if (end > i + run) {
        pushEl(<code key={keyPrefix + 'c' + (k++)}>{text.slice(i + run, end)}</code>);
        i = end + run;
        continue;
      }
    }
    // Bold + italic ***...*** or **...** or __...__
    if ((ch === '*' || ch === '_') && text[i + 1] === ch) {
      const triple = text[i + 2] === ch;
      const marker = triple ? ch.repeat(3) : ch.repeat(2);
      const end = text.indexOf(marker, i + marker.length);
      if (end > i + marker.length) {
        const inner = text.slice(i + marker.length, end);
        if (triple) {
          pushEl(<strong key={keyPrefix + 'bi' + (k++)}><em>{renderInline(inner, keyPrefix + 'bi' + k + '-')}</em></strong>);
        } else {
          pushEl(<strong key={keyPrefix + 'b' + (k++)}>{renderInline(inner, keyPrefix + 'b' + k + '-')}</strong>);
        }
        i = end + marker.length;
        continue;
      }
    }
    // Italic *...* or _..._ (only when boundary looks safe to avoid snake_case breakage)
    if (ch === '*' || (ch === '_' && !/[A-Za-z0-9]/.test(text[i - 1] ?? '') && !/[A-Za-z0-9]/.test(text[i + 1] ?? ''))) {
      const end = text.indexOf(ch, i + 1);
      if (end > i + 1 && text[i + 1] !== ' ') {
        const inner = text.slice(i + 1, end);
        pushEl(<em key={keyPrefix + 'i' + (k++)}>{renderInline(inner, keyPrefix + 'i' + k + '-')}</em>);
        i = end + 1;
        continue;
      }
    }
    // Strikethrough ~~...~~
    if (ch === '~' && text[i + 1] === '~') {
      const end = text.indexOf('~~', i + 2);
      if (end > i + 2) {
        pushEl(<del key={keyPrefix + 'd' + (k++)}>{renderInline(text.slice(i + 2, end), keyPrefix + 'd' + k + '-')}</del>);
        i = end + 2;
        continue;
      }
    }
    // Link or image: [label](url) / ![alt](url)
    if (ch === '[' || (ch === '!' && text[i + 1] === '[')) {
      const isImage = ch === '!';
      const start = isImage ? i + 1 : i;
      const labelEnd = text.indexOf(']', start + 1);
      if (labelEnd > start && text[labelEnd + 1] === '(') {
        const urlEnd = text.indexOf(')', labelEnd + 2);
        if (urlEnd > labelEnd) {
          const label = text.slice(start + 1, labelEnd);
          const href = safeHref(text.slice(labelEnd + 2, urlEnd));
          if (href) {
            if (isImage) {
              pushEl(<a key={keyPrefix + 'im' + (k++)} href={href} target="_blank" rel="noreferrer noopener">[图片：{label || href}]</a>);
            } else {
              pushEl(<a key={keyPrefix + 'a' + (k++)} href={href} target="_blank" rel="noreferrer noopener">{renderInline(label, keyPrefix + 'a' + k + '-')}</a>);
            }
            i = urlEnd + 1;
            continue;
          }
        }
      }
    }
    buf += ch;
    i += 1;
  }
  flush();
  return out;
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

interface ListItemNode {
  text: string;
  childOrdered: boolean;
  children: ListItemNode[];
}

function parseList(lines: string[], start: number, baseIndent: number, ordered: boolean): { nodes: ListItemNode[]; next: number } {
  const nodes: ListItemNode[] = [];
  let i = start;
  const itemRe = ordered ? /^(\s*)(\d+)[.)]\s+(.*)$/ : /^(\s*)[-*+]\s+(.*)$/;
  while (i < lines.length) {
    const line = lines[i]!;
    const m = itemRe.exec(line);
    if (!m) {
      if (line.trim() === '') { i += 1; continue; }
      break;
    }
    const indent = m[1]!.length;
    if (indent < baseIndent) break;
    if (indent > baseIndent && nodes.length > 0) {
      // Nested list under the last item
      const nestedOrdered = ordered ? /^(\s*)[-*+]\s+/.test(line) : /^(\s*)\d+[.)]\s+/.test(line);
      const nested = parseList(lines, i, indent, nestedOrdered);
      const last = nodes[nodes.length - 1]!;
      last.childOrdered = nestedOrdered;
      last.children.push(...nested.nodes);
      i = nested.next;
      continue;
    }
    const text = ordered ? m[3]! : m[2]!;
    nodes.push({ text, childOrdered: false, children: [] });
    i += 1;
  }
  return { nodes, next: i };
}

function renderListNodes(nodes: ListItemNode[], ordered: boolean, keyPrefix: string): JSX.Element {
  return ordered ? (
    <ol key={keyPrefix}>{nodes.map((n, idx) => (
      <li key={keyPrefix + idx}>{renderInline(n.text, keyPrefix + idx + '-')}{n.children.length > 0 ? renderListNodes(n.children, n.childOrdered, keyPrefix + idx + 'n') : null}</li>
    ))}</ol>
  ) : (
    <ul key={keyPrefix}>{nodes.map((n, idx) => (
      <li key={keyPrefix + idx}>{renderInline(n.text, keyPrefix + idx + '-')}{n.children.length > 0 ? renderListNodes(n.children, n.childOrdered, keyPrefix + idx + 'n') : null}</li>
    ))}</ul>
  );
}

function renderBlocks(src: string, keyPrefix: string): Array<JSX.Element> {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const blocks: Array<JSX.Element> = [];
  let i = 0;
  let k = 0;
  const nextKey = (): string => keyPrefix + 'b' + (k++);

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === '') { i += 1; continue; }

    // Fenced code block
    const fence = /^\s*(```|~~~)\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const lang = fence[2] ?? '';
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !new RegExp('^\\s*' + marker).test(lines[i]!)) {
        buf.push(lines[i]!);
        i += 1;
      }
      i += 1; // skip closing fence
      blocks.push(
        <pre key={nextKey()} className="md-code" data-lang={lang || undefined}><code>{buf.join('\n')}</code></pre>,
      );
      continue;
    }

    // Heading
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const content = renderInline(heading[2]!, nextKey() + 'h');
      if (level === 1) blocks.push(<h1 key={nextKey()}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={nextKey()}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={nextKey()}>{content}</h3>);
      else if (level === 4) blocks.push(<h4 key={nextKey()}>{content}</h4>);
      else blocks.push(<h5 key={nextKey()}>{content}</h5>);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push(<hr key={nextKey()} />);
      i += 1;
      continue;
    }

    // Blockquote (collect consecutive > lines)
    if (/^\s*>/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) {
        buf.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push(<blockquote key={nextKey()}>{renderBlocks(buf.join('\n'), nextKey() + 'q')}</blockquote>);
      continue;
    }

    // GFM table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const header = splitTableRow(line);
      const aligns = splitTableRow(lines[i + 1]!).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left'));
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim() !== '') {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      blocks.push(
        <div key={nextKey()} className="md-table-wrap">
          <table>
            <thead><tr>{header.map((h, hi) => <th key={hi} style={{ textAlign: aligns[hi] ?? 'left' }}>{renderInline(h, nextKey() + 'th' + hi)}</th>)}</tr></thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>{r.map((c, ci) => <td key={ci} style={{ textAlign: aligns[ci] ?? 'left' }}>{renderInline(c, nextKey() + 'td' + ri + '-' + ci)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const res = parseList(lines, i, line.length - line.trimStart().length, false);
      blocks.push(renderListNodes(res.nodes, false, nextKey()));
      i = res.next;
      continue;
    }
    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const res = parseList(lines, i, line.length - line.trimStart().length, true);
      blocks.push(renderListNodes(res.nodes, true, nextKey()));
      i = res.next;
      continue;
    }

    // Paragraph: gather until blank line or block starter
    const buf: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const l = lines[i]!;
      if (l.trim() === '') break;
      if (/^\s*(```|~~~)/.test(l) || /^#{1,6}\s+/.test(l) || /^\s*>/.test(l) || /^\s*[-*+]\s+/.test(l) || /^\s*\d+[.)]\s+/.test(l) || /^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) break;
      if (l.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) break;
      buf.push(l);
      i += 1;
    }
    blocks.push(<p key={nextKey()}>{renderInline(buf.join('\n'), nextKey() + 'p')}</p>);
  }

  return blocks;
}

export function Markdown({ content, className }: { content: string; className?: string }): JSX.Element {
  const blocks = renderBlocks(content, 'm');
  return <div className={'md-body' + (className ? ' ' + className : '')}>{blocks.length === 0 ? <p /> : blocks}</div>;
}

export const MarkdownFragment = Fragment;
