import { useEffect, useRef, useState, type JSX } from 'react';
import { useStudio } from '../state/store';

/**
 * Floating toolbar when the user selects text inside creative surfaces (script editor, book reader, etc.)
 * and quick command menu on right-click over selected text.
 */
export function SelectionActionBar(): JSX.Element | null {
  const [sel, setSel] = useState<{ text: string; x: number; y: number } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const suppressUntil = useRef(0);
  const setFocus = useStudio((s) => s.setFocus);
  const setAssistantOpen = useStudio((s) => s.setAssistantOpen);

  useEffect(() => {
    const collect = (): void => {
      if (Date.now() < suppressUntil.current) return;
      const s = window.getSelection();
      if (!s || s.isCollapsed) { setSel(null); setMenuOpen(false); return; }
      const text = (s.toString() || '').trim();
      if (text.length < 2 || text.length > 2000) return;
      const anchor = s.anchorNode?.parentElement;
      if (!anchor) return;
      if (anchor.closest('input, textarea, .gda-dock, .cmdk-overlay')) return;
      const editable = anchor.closest('[contenteditable="true"]');
      // Allow textareas explicitly (script editor uses textarea!) via selectionStart check below
      const target = anchor as HTMLElement;
      void target;
      if (editable) return;
      const range = s.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      setSel({
        text,
        x: Math.max(120, Math.min(window.innerWidth - 120, rect.left + rect.width / 2)),
        y: Math.max(52, rect.top - 10),
      });
    };

    // Also handle textarea selection via mouseup/keyup
    const onMouseUp = (e: MouseEvent): void => {
      const t = e.target as HTMLElement | null;
      if (t && t.closest('.sel-act-bar')) return;
      const active = document.activeElement as HTMLTextAreaElement | HTMLInputElement | null;
      if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') && typeof active.selectionStart === 'number') {
        const a = active.selectionStart;
        const b = active.selectionEnd ?? a;
        const text = b > a ? (active.value || '').slice(a, b).trim() : '';
        if (text.length >= 2 && text.length <= 2000) {
          const r = active.getBoundingClientRect();
          setSel({ text, x: Math.max(140, Math.min(window.innerWidth - 140, r.left + r.width / 2)), y: Math.max(56, r.top + 24) });
          return;
        }
      }
      window.setTimeout(collect, 20);
    };
    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.key.startsWith('Arrow') || e.key === 'Shift') onMouseUp(e as unknown as MouseEvent);
    };
    const onMouseDown = (e: MouseEvent): void => {
      const t = e.target as HTMLElement | null;
      if (t && t.closest('.sel-act-bar')) return;
      setSel(null);
      setMenuOpen(false);
      if (t && t.closest('button, a, nav, .topbar, .tsb-root, .taskstatusbar, [role="tab"]')) {
        try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
      }
    };
    const onContextMenu = (e: MouseEvent): void => {
      const s = window.getSelection();
      const text = (s && !s.isCollapsed ? s.toString() : '').trim();
      const t = e.target as HTMLElement | null;
      if (text.length >= 2 && t && !t.closest('input, textarea, .gda-dock, button, .topbar')) {
        e.preventDefault();
        suppressUntil.current = Date.now() + 500;
        setSel({ text, x: Math.min(window.innerWidth - 140, e.clientX + 110), y: Math.min(window.innerHeight - 240, e.clientY + 10) });
        setMenuOpen(true);
      }
    };
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keyup', onKeyUp);
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('contextmenu', onContextMenu);
    return () => {
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keyup', onKeyUp);
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('contextmenu', onContextMenu);
    };
  }, []);

  useEffect(() => {
    if (!sel) return;
    const close = (): void => { setSel(null); setMenuOpen(false); };
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => { window.removeEventListener('resize', close); window.removeEventListener('scroll', close, true); };
  }, [sel]);

  if (!sel) return null;

  const act = (instruction: string, autoSend: boolean): void => {
    const quoted = '「' + sel.text + '」';
    setFocus({ scriptQuote: sel.text.slice(0, 1000) });
    setAssistantOpen(true);
    useStudio.getState().requestChatPrompt(instruction + quoted, autoSend, useStudio.getState().activeConversationId, 'global-assistant');
    setSel(null);
    setMenuOpen(false);
    suppressUntil.current = Date.now() + 600;
  };

  return (
    <div className="sel-act-bar" style={{ left: sel.x, top: sel.y }} data-testid="selection-action-bar" onMouseDown={(e) => e.preventDefault()}>
      <div className="sel-act-row">
        <span className="sel-act-brand">✦ AI 改写</span>
        <button type="button" onClick={() => act('请把下面这段内容改写得更自然、更口语化，保持原意：\n', false)}>更自然</button>
        <button type="button" onClick={() => act('请把下面这段内容改得更有情绪张力和戏剧冲突：\n', false)}>更有情绪</button>
        <button type="button" onClick={() => act('请结合当前角色设定，把下面这段台词改得更符合角色性格（先核对角色资产）：\n', false)}>符合角色</button>
        <button type="button" onClick={() => act('请精简下面这段对白，删掉冗余修饰但保留关键信息：\n', false)}>精简对白</button>
        <button type="button" onClick={() => act('请把下面这段原文/剧情转为专业分镜方案（画面、景别、运镜、台词、时长）：\n', true)}>转为分镜</button>
        <button type="button" className="sel-act-custom" onClick={() => setMenuOpen((v) => !v)}>自定义…</button>
      </div>
      {menuOpen ? (
        <div className="sel-act-custom-box">
          <button type="button" onClick={() => act('请根据项目定位扩展下面这段描写的细节与画面感（不要改变核心情节）：\n', false)}>扩写画面感</button>
          <button type="button" onClick={() => act('请分析下面这段内容里出场的人物、场景与关键道具，并检查项目里是否已有对应资产：\n', true)}>提取人物与资产</button>
          <button type="button" onClick={() => act('请把下面这段话翻译成英文（影视提示词风格）：\n', true)}>译为英文提示词</button>
          <button type="button" onClick={() => {
            const req = window.prompt('输入你对选中文本的具体修改要求：', '');
            if (req && req.trim()) act('请按以下要求修改：' + req.trim() + '\n原文：\n', false);
          }}>输入自定义要求…</button>
        </div>
      ) : null}
    </div>
  );
}
