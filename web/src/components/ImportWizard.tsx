import { useEffect, useMemo, useRef, useState, type ChangeEvent, type JSX, type KeyboardEvent } from 'react';
import { trapTabIndex } from '../lib/a11y';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { pickGrantDirectory, desktopAvailable } from '../lib/desktop';
import { useStudio } from '../state/store';
import { ASPECT_OPTIONS, PROJECT_TEMPLATES, templateDefaultAspect, templateMeta } from '../lib/templates';
import { bytesToBase64, parseBudgetInput, scriptProblem, splitScript } from '../lib/wizard';
import { money } from '../lib/format';

/**
 * Import wizard (task P3-01): one pass from a template entry to an editable project.
 *
 * Step 1 collects the project facts, step 2 turns pasted or loaded script text into paragraphs
 * (the exact shape POST /script-revisions expects), step 3 creates the project, the first
 * episode, the script revision, an optional uploaded source file, and a conversation bound to
 * that episode, then lands in the studio. Every value is checked before the first write so a
 * typo never leaves a half-built project behind; if a later write still fails the project id is
 * kept and the wizard says exactly how far it got.
 */
const MAX_FILE_BYTES = 4 * 1024 * 1024;

export function ImportWizard({ templateId }: { templateId: string }): JSX.Element {
  const [workspaceDir, setWorkspaceDir] = useState('');
  const queryClient = useQueryClient();
  const setProject = useStudio((state) => state.setProject);
  const setConversation = useStudio((state) => state.setConversation);
  const setView = useStudio((state) => state.setView);
  const openWizard = useStudio((state) => state.openWizard);
  const setNotice = useStudio((state) => state.setNotice);

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [template, setTemplate] = useState(templateId);
  const initialAspect = templateMeta(templateId)?.defaultAspect ?? '16:9';
  const [aspect, setAspect] = useState<string>(initialAspect);
  const [name, setName] = useState('');
  const [budgetRaw, setBudgetRaw] = useState('');
  const [scriptText, setScriptText] = useState('');
  const [episodeTitle, setEpisodeTitle] = useState('第 1 集');
  const [sourceFile, setSourceFile] = useState<{ name: string; type: string; base64: string; byteSize: number } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [createdProjectId, setCreatedProjectId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const dialogRef = useRef<HTMLElement | null>(null);
  // Captured during the first render, before the name field's autoFocus can steal focus, so the
  // control that opened the wizard is the one restored when the dialog closes.
  const openerRef = useRef<HTMLElement | null>(typeof document === 'undefined' ? null : document.activeElement instanceof HTMLElement ? document.activeElement : null);

  // P4-01 keyboard dialog behaviour: the wizard is a modal, so it moves focus inside when it
  // opens, keeps Tab/Shift+Tab inside its own controls, closes on Escape and returns focus to the
  // control that opened it.
  useEffect(() => {
    const first = dialogRef.current?.querySelector<HTMLElement>('input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])');
    if (first !== undefined && first !== null && dialogRef.current?.contains(document.activeElement) !== true) first.focus();
    return () => {
      const opener = openerRef.current;
      if (opener !== null && opener.isConnected) opener.focus();
    };
  }, []);

  function onDialogKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (event.key === 'Escape') {
      event.stopPropagation();
      openWizard(null);
      return;
    }
    if (event.key !== 'Tab') return;
    const root = dialogRef.current;
    if (root === null) return;
    const focusables = Array.from(root.querySelectorAll<HTMLElement>('input, select, textarea, button, [href], [tabindex]:not([tabindex="-1"])'))
      .filter((el) => !el.hasAttribute('disabled') && el.tabIndex !== -1 && el.getClientRects().length > 0);
    if (focusables.length === 0) return;
    const index = focusables.indexOf(document.activeElement as HTMLElement);
    if (index < 0) {
      event.preventDefault();
      focusables[0]?.focus();
      return;
    }
    const next = trapTabIndex(index, focusables.length, event.shiftKey ? -1 : 1);
    const wraps = event.shiftKey ? index === 0 : index === focusables.length - 1;
    if (wraps) {
      event.preventDefault();
      focusables[next]?.focus();
    }
  }

  const paragraphs = useMemo(() => splitScript(scriptText), [scriptText]);
  const problem = useMemo(() => scriptProblem(paragraphs), [paragraphs]);
  const budget = parseBudgetInput(budgetRaw);
  const meta = templateMeta(template);

  function pickTemplate(next: string): void {
    setTemplate(next);
    setAspect(templateDefaultAspect(next as (typeof PROJECT_TEMPLATES)[number]['id']));
  }

  async function onFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    if (file === undefined) return;
    setFileError(null);
    if (file.size > MAX_FILE_BYTES) {
      setFileError('文件超过 4 MB 上限，请拆小或直接粘贴文本');
      return;
    }
    const buffer = new Uint8Array(await file.arrayBuffer());
    const text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
    setSourceFile({ name: file.name, type: file.type || 'text/plain', base64: bytesToBase64(buffer), byteSize: file.size });
    if (text.trim().length > 0 && scriptText.trim().length === 0) setScriptText(text);
  }

  function stepOneProblem(): string | null {
    if (name.trim().length === 0) return '请填写项目名称';
    if (!workspaceDir.trim()) return '创建项目需要先选择项目目录路径（授权 Agent 在该目录内读写文件）';
    if (budget === null) return '预算请填写数字，最多两位小数（元）';
    return null;
  }

  async function create(): Promise<void> {
    const one = stepOneProblem();
    if (one !== null) {
      setStep(1);
      setError(one);
      return;
    }
    if (problem !== null) {
      setStep(2);
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    let projectId = createdProjectId;
    try {
      if (projectId === null) {
      if (!workspaceDir.trim()) {
        setError('创建项目需要先选择项目目录路径（Agent 将在该授权目录内读写文件）');
        setBusy(false);
        return;
      }
        const project = await api.createProject({
          name: name.trim(),
          template,
          aspect,
          budgetLimit: budget ?? 0,
          workspaceRoot: workspaceDir.trim(),
        });
        projectId = project.id;
        setCreatedProjectId(projectId);
      }
      let episodeId: string | undefined;
      let revisionNote = '仅建立项目与空对话';
      if (paragraphs.length > 0) {
        const episode = await api.createEpisode(projectId, { title: episodeTitle.trim() || '第 1 集' });
        episodeId = episode.id;
        const revision = await api.createScriptRevision(projectId, {
          episodeId,
          paragraphs: paragraphs.map((text) => ({ text })),
          title: '导入剧本',
        });
        revisionNote = '已导入 ' + paragraphs.length + ' 段剧本（第 ' + revision.revisionNo + ' 版）';
      }
      let fileNote = '';
      if (sourceFile !== null) {
        await api.uploadFile(projectId, { name: sourceFile.name, contentType: sourceFile.type, contentBase64: sourceFile.base64 });
        fileNote = '，源文件已上传';
      }
      const conversation = await api.createConversation(projectId, {
        title: name.trim() + ' · ' + (episodeTitle.trim() || '第 1 集'),
        ...(episodeId === undefined ? {} : { episodeId }),
      });
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      await queryClient.invalidateQueries({ queryKey: ['project-events', projectId] });
      setProject(projectId);
      setConversation(conversation.id);
      openWizard(null);
      setView('studio');
      setNotice(revisionNote + fileNote + '，可以开始编辑了');
    } catch (cause) {
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      setError(
        (projectId === null ? '创建项目失败：' : '项目已创建，但后续导入未完成：') +
        (cause instanceof ApiError ? cause.message : '无法连接服务端'),
      );
    } finally {
      setBusy(false);
    }
  }

  async function continueWithoutImport(): Promise<void> {
    if (createdProjectId === null) return;
    const conversation = await api.createConversation(createdProjectId, { title: name.trim() + ' · 新对话' }).catch(() => null);
    setProject(createdProjectId);
    if (conversation !== null) setConversation(conversation.id);
    openWizard(null);
    setView('studio');
  }

  const fileSize = (size: number): string => size < 1024 ? size + ' B' : (size / 1024).toFixed(1) + ' KB';

  return (
    <section className="wizard" role="dialog" aria-modal="true" aria-label="导入向导" ref={dialogRef} onKeyDown={onDialogKeyDown}>
      <header className="wizardhead">
        <div>
          <h2>导入向导</h2>
          <p className="muted">{meta?.label ?? template} · {meta?.blurb ?? ''}</p>
        </div>
        <button className="icon" type="button" title="关闭向导" onClick={() => openWizard(null)}>✕</button>
      </header>

      <ol className="wizardsteps" aria-label="导入步骤">
        <li aria-current={step === 1 ? 'step' : undefined}><b>1</b>项目信息</li>
        <li aria-current={step === 2 ? 'step' : undefined}><b>2</b>导入剧本</li>
        <li aria-current={step === 3 ? 'step' : undefined}><b>3</b>确认创建</li>
      </ol>

      {step === 1 ? (
        <div className="wizardbody">
          <label>
            模板
            <select value={template} onChange={(e) => pickTemplate(e.target.value)}>
              {PROJECT_TEMPLATES.map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </select>
          </label>
          <label>
            项目名称
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：雾港夜航" maxLength={120} autoFocus />
          </label>
          <div className="wizardrow">
            <label>
              画幅
              <select value={aspect} onChange={(e) => setAspect(e.target.value)}>
                {ASPECT_OPTIONS.map((option) => <option key={option} value={option}>{option}</option>)}
              </select>
            </label>
            <label>
              预算（元，可留空）
              <input value={budgetRaw} onChange={(e) => setBudgetRaw(e.target.value)} inputMode="decimal" placeholder="0.00" />
            </label>
          </div>
          <label>
            项目目录路径（必选，授权 Agent 读写此目录）
            <span style={{ display: 'flex', gap: 6, marginTop: 4 }}>
              <input value={workspaceDir} onChange={(e) => setWorkspaceDir(e.target.value)} placeholder="选择本地文件夹或输入绝对路径，如 D:/projects/my-drama" aria-label="导入向导项目目录" style={{ flex: 1 }} />
              {desktopAvailable() ? (
                <button type="button" className="flat" onClick={() => { void pickGrantDirectory().then((d) => { if (d) setWorkspaceDir(d); }).catch(() => undefined); }}>选择目录…</button>
              ) : null}
            </span>
          </label>
          <p className="hint">模板决定默认画幅和后续推荐步骤；项目将绑定上面选择的本地目录。</p>
          {error === null ? null : <p className="error" role="alert">{error}</p>}
          <div className="wizardfoot">
            <button className="solid" type="button" onClick={() => {
              const one = stepOneProblem();
              if (one !== null) { setError(one); return; }
              setError(null);
              setStep(2);
            }}>下一步：导入剧本</button>
          </div>
        </div>
      ) : null}

      {step === 2 ? (
        <div className="wizardbody">
          <label>
            剧集标题
            <input value={episodeTitle} onChange={(e) => setEpisodeTitle(e.target.value)} maxLength={200} />
          </label>
          <label>
            剧本正文（空行分段；也可以选择 .txt / .md 文件）
            <textarea
              className="scriptbox"
              value={scriptText}
              onChange={(e) => setScriptText(e.target.value)}
              placeholder="把剧本粘贴到这里，段与段之间空一行。"
            />
          </label>
          <div className="wizardrow">
            <input type="file" accept=".txt,.md,text/plain,text/markdown" onChange={(e) => void onFile(e)} aria-label="选择剧本文件" />
            {sourceFile === null ? null : (
              <span className="fileinfo">
                附带文件：{sourceFile.name}（{fileSize(sourceFile.byteSize)}）
                <button className="link" type="button" onClick={() => setSourceFile(null)}>移除</button>
              </span>
            )}
          </div>
          {fileError === null ? null : <p className="error" role="alert">{fileError}</p>}
          <div className="scriptpreview" aria-live="polite">
            <b>解析结果：{paragraphs.length} 段</b>
            {problem === null ? null : <p className="error" role="alert">{problem}</p>}
            {paragraphs.length === 0 ? (
              <p className="muted">还没有正文：可以直接创建空项目，剧本以后再导入。</p>
            ) : (
              <ul>
                {paragraphs.slice(0, 3).map((paragraph, index) => (
                  <li key={index}><span>{index + 1}</span>{paragraph.length > 80 ? paragraph.slice(0, 80) + '…' : paragraph}</li>
                ))}
                {paragraphs.length > 3 ? <li className="muted">…… 其余 {paragraphs.length - 3} 段在创建时一并写入</li> : null}
              </ul>
            )}
          </div>
          {error === null ? null : <p className="error" role="alert">{error}</p>}
          <div className="wizardfoot">
            <button className="flat" type="button" onClick={() => setStep(1)}>上一步</button>
            <button className="solid" type="button" disabled={problem !== null} onClick={() => { setError(null); setStep(3); }}>
              下一步：确认
            </button>
          </div>
        </div>
      ) : null}

      {step === 3 ? (
        <div className="wizardbody">
          <dl className="summary">
            <div><dt>模板</dt><dd>{meta?.label ?? template}</dd></div>
            <div><dt>项目</dt><dd>{name.trim()}</dd></div>
            <div><dt>画幅</dt><dd>{aspect}</dd></div>
            <div><dt>预算</dt><dd>{money(budget ?? 0)}</dd></div>
            <div><dt>剧集</dt><dd>{paragraphs.length > 0 ? episodeTitle.trim() || '第 1 集' : '—'}</dd></div>
            <div><dt>剧本</dt><dd>{paragraphs.length} 段</dd></div>
            <div><dt>源文件</dt><dd>{sourceFile === null ? '—' : sourceFile.name + '（' + fileSize(sourceFile.byteSize) + '）'}</dd></div>
                      <div><dt>项目目录</dt><dd>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <input value={workspaceDir} onChange={(e) => setWorkspaceDir(e.target.value)} placeholder="必填：本地目录绝对路径（授权 Agent 读写此目录）" style={{ minWidth: 260 }} aria-label="导入项目目录路径" />
                {desktopAvailable() ? (
                  <button type="button" className="flat" onClick={() => { void pickGrantDirectory().then((d) => { if (d) setWorkspaceDir(d); }).catch(() => undefined); }}>选择目录…</button>
                ) : null}
              </div>
            </dd></div>
          </dl>
          <p className="hint">创建后直接进入工作台；项目活动记录会写下创建、剧本修订与文件上传。</p>
          {error === null ? null : <p className="error" role="alert">{error}</p>}
          <div className="wizardfoot">
            <button className="flat" type="button" disabled={busy} onClick={() => setStep(2)}>上一步</button>
            {createdProjectId !== null && error !== null ? (
              <button className="flat" type="button" onClick={() => void continueWithoutImport()}>进入已创建的项目</button>
            ) : null}
            <button className="solid" type="button" disabled={busy} onClick={() => void create()}>
              {busy ? '创建中…' : '创建项目并导入'}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
