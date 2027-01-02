import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useStudio } from '../state/store';
import { suggestionsForPanel } from '../lib/workspaceFocus';

interface PaletteItem {
  id: string;
  group: string;
  title: string;
  hint?: string;
  run: () => void;
}

/**
 * Global Ctrl/Cmd+K quick Agent palette (随处唤起的快捷 Agent):
 * - Type freely + Enter -> sends to current conversation (with live workspace context attached)
 * - @ triggers asset reference picker (角色 / 场景 / 道具) -> inserts @资产名 chip into prompt
 * - / triggers Skill picker -> asks Agent to read_skill_doc and execute with that skill
 * - Prebuilt smart actions for current workspace
 */
export function QuickAgentPalette({ projectId }: { projectId: string }): JSX.Element | null {
  const open = useStudio((s) => s.cmdkOpen);
  const setOpen = useStudio((s) => s.setCmdkOpen);
  const panel = useStudio((s) => s.panel);
  const focus = useStudio((s) => s.focus);
  const setPanel = useStudio((s) => s.setPanel);
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQ('');
      setSelected(0);
      window.setTimeout(() => inputRef.current?.focus(), 30);
    }
  }, [open]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        useStudio.getState().setCmdkOpen(!useStudio.getState().cmdkOpen);
      } else if (e.key === 'Escape') {
        useStudio.getState().setCmdkOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const assetsQ = useQuery({ queryKey: ['assets', projectId], queryFn: async () => api.assets(projectId), enabled: open });
  const skillsQ = useQuery({ queryKey: ['skills', projectId], queryFn: async () => api.skills(projectId), enabled: open });

  const trigger = useMemo(() => {
    const at = q.lastIndexOf('@');
    const slash = q.lastIndexOf('/');
    if (at >= 0 && (at === 0 || q[at - 1] === ' ')) {
      const tail = q.slice(at + 1);
      if (!tail.includes(' ')) return { kind: 'asset' as const, filter: tail, prefix: q.slice(0, at) };
    }
    if (slash >= 0 && (slash === 0 || q[slash - 1] === ' ')) {
      const tail = q.slice(slash + 1);
      if (!tail.includes(' ') || slash === 0) return { kind: 'skill' as const, filter: tail, prefix: q.slice(0, slash) };
    }
    return null;
  }, [q]);

  const items = useMemo((): PaletteItem[] => {
    const dispatch = (text: string, autoSend: boolean): void => {
      setOpen(false);
      const activeConv = useStudio.getState().activeConversationId;
      if (panel === 'chat') {
        useStudio.getState().requestChatPrompt(text, autoSend, activeConv, 'main');
      } else {
        useStudio.getState().setAssistantOpen(true);
        useStudio.getState().requestChatPrompt(text, autoSend, activeConv, 'global-assistant');
      }
    };

    if (trigger?.kind === 'asset') {
      const list = (assetsQ.data?.assets ?? []).filter((a) => !trigger.filter || a.name.toLowerCase().includes(trigger.filter.toLowerCase())).slice(0, 14);
      return list.map((a) => ({
        id: 'asset-' + a.id,
        group: '@ 引用资产',
        title: '@' + a.name,
        hint: a.kind === 'character' ? '角色' : a.kind === 'scene' ? '场景' : a.kind === 'prop' ? '道具' : a.kind,
        run: () => {
          const nextQ = (trigger.prefix + '@' + a.name + ' ').trimStart();
          setQ(nextQ);
          setSelected(0);
          window.setTimeout(() => inputRef.current?.focus(), 20);
        },
      }));
    }
    if (trigger?.kind === 'skill') {
      const docs = (skillsQ.data?.skills ?? []) as unknown as Array<Record<string, unknown>>;
      const normalized: Array<{ id: string; title: string; pkg?: string }> = docs.map((d) => ({
        id: String(d.packageId || d.id || d.title || ''),
        title: String(d.title || d.name || d.id || ''),
        ...(d.packageId ? { pkg: String(d.packageId) } : d.id && String(d.id).startsWith('builtin.') ? { pkg: String(d.id) } : {}),
      })).filter((d) => d.title && (!trigger.filter || d.title.toLowerCase().includes(trigger.filter.toLowerCase()) || (d.pkg && d.pkg.toLowerCase().includes(trigger.filter.toLowerCase())))).slice(0, 14);
      const builtinFallback = [
        { id: 'builtin.screenplay-flow', title: '专业影视剧本全流程', pkg: 'builtin.screenplay-flow' },
        { id: 'builtin.prompt-craft', title: '图像与视频提示词工程', pkg: 'builtin.prompt-craft' },
        { id: 'builtin.pipeline-director', title: '多模型协作导演', pkg: 'builtin.pipeline-director' },
        { id: 'builtin.breakdown', title: '剧本拆镜', pkg: 'builtin.breakdown' },
        { id: 'builtin.character', title: '角色多视图一致性', pkg: 'builtin.character' },
        { id: 'builtin.scene', title: '场景参考设定', pkg: 'builtin.scene' },
        { id: 'builtin.motion', title: '镜头试拍', pkg: 'builtin.motion' },
        { id: 'builtin.genre-comic-drama', title: '漫剧 / 动态漫规范', pkg: 'builtin.genre-comic-drama' },
        { id: 'builtin.genre-live-drama', title: '真人短剧规范', pkg: 'builtin.genre-live-drama' },
      ];
      const merged = normalized.length > 0 ? normalized : builtinFallback.filter((b) => !trigger.filter || b.title.includes(trigger.filter) || b.pkg.includes(trigger.filter));
      return merged.map((s) => ({
        id: 'skill-' + s.id,
        group: '/ 调用 Skill',
        title: '/' + s.title,
        hint: s.pkg || s.id,
        run: () => dispatch('请先调用 read_skill_doc 读取规范 ' + (s.pkg || s.id) + ' 并严格按该规范执行：' + (trigger.prefix.trim() || '结合当前上下文帮我完成对应制作任务，先给出执行计划'), true),
      }));
    }

    const out: PaletteItem[] = [];
    for (const s of suggestionsForPanel(panel, focus, useStudio.getState().mode).slice(0, 4)) {
      out.push({ id: s.id, group: '当前工作区智能建议', title: s.label, hint: s.autoSend ? '直接执行' : '填入输入框', run: () => dispatch(s.prompt, Boolean(s.autoSend)) });
    }
    out.push(
      { id: 'nav-brief', group: '快速跳转', title: '打开创作定位', run: () => { setOpen(false); setPanel('brief'); } },
      { id: 'nav-books', group: '快速跳转', title: '打开原著小说库', run: () => { setOpen(false); setPanel('books'); } },
      { id: 'nav-script', group: '快速跳转', title: '打开编剧工作台', run: () => { setOpen(false); setPanel('script'); } },
      { id: 'nav-pro', group: '快速跳转', title: '打开视频制作', run: () => { setOpen(false); setPanel('pro'); } },
      { id: 'nav-cut', group: '快速跳转', title: '打开视频编辑', run: () => { setOpen(false); setPanel('cut'); } },
      { id: 'nav-nle', group: '快速跳转', title: '打开多轨剪辑（NLE）', run: () => { setOpen(false); setPanel('nle'); } },
      { id: 'nav-compare', group: '快速跳转', title: '打开多模型对比', run: () => { setOpen(false); setPanel('compare'); } },
      { id: 'nav-skill-studio', group: '快速跳转', title: '打开 Skill 市场与编排', run: () => { setOpen(false); setPanel('skill-studio'); } },
      { id: 'nav-image-studio', group: '快速跳转', title: '打开图片生成工作区', run: () => { setOpen(false); setPanel('image-studio'); } },
      { id: 'nav-storyboard', group: '快速跳转', title: '打开分镜三视图', run: () => { setOpen(false); setPanel('storyboard'); } },
      { id: 'nav-script-versions', group: '快速跳转', title: '打开编剧版本对比与恢复', run: () => { setOpen(false); setPanel('script-versions'); } },
    );
    if (q.trim() && !trigger) {
      out.unshift({
        id: 'ask-q',
        group: '发送给导演 Agent（自动附带当前上下文）',
        title: '✦ ' + q.trim(),
        hint: 'Enter 发送',
        run: () => {
          let text = q.trim();
          const mentions = [...text.matchAll(/@([^\s@]+)/g)].map((m) => m[1]!).filter(Boolean);
          if (mentions.length > 0) {
            const names = mentions.join('、');
            text += '\n（用户通过 @ 特别引用了项目资产：' + names + '，请先用 list_assets 查准对应资产 ID 并在本次操作中优先使用/绑定它们）';
          }
          dispatch(text, true);
        },
      });
    }
    return out;
  }, [q, trigger, assetsQ.data, skillsQ.data, panel, focus, setOpen, setPanel]);

  useEffect(() => { setSelected(0); }, [q]);
  if (!open) return null;

  return (
    <div className="cmdk-overlay" onClick={() => setOpen(false)} role="dialog" aria-modal="true" aria-label="快捷唤起 AI 导演" data-testid="quick-agent-palette">
      <div className="cmdk-box" onClick={(e) => e.stopPropagation()}>
        <div className="cmdk-input-row">
          <span className="cmdk-spark">✦</span>
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setSelected((i) => Math.min(items.length - 1, i + 1)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setSelected((i) => Math.max(0, i - 1)); }
              else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                const target = items[Math.min(selected, items.length - 1)];
                if (target) target.run();
              } else if (e.key === 'Escape') { setOpen(false); }
            }}
            placeholder="输入指令发给导演 Agent… 输入 @ 引用角色/场景资产，输入 / 调用 Skill"
            data-testid="cmdk-input"
          />
          <kbd>ESC</kbd>
        </div>
        <div className="cmdk-list" role="listbox">
          {items.map((it, idx) => (
            <button
              key={it.id}
              type="button"
              role="option"
              aria-selected={idx === selected}
              className={'cmdk-item' + (idx === selected ? ' on' : '')}
              onMouseEnter={() => setSelected(idx)}
              onClick={it.run}
            >
              <span className="cmdk-item-title">{it.title}</span>
              {it.hint ? <span className="cmdk-item-hint">{it.hint}</span> : null}
            </button>
          ))}
          {items.length === 0 ? <div className="cmdk-empty">没有匹配项；直接输入自然语言后按 Enter 发送。</div> : null}
        </div>
        <div className="cmdk-foot">↑↓ 选择 · Enter 执行 · 随时输入 <b>@</b> 引用资产 / <b>/</b> 调用 Skill</div>
      </div>
    </div>
  );
}
