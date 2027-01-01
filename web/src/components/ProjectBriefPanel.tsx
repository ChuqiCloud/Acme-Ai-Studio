import { useEffect, useMemo, useState, type JSX } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { CreativeBrief, CreativeBriefResponse } from '../lib/types';
import { useStudio } from '../state/store';

const FIELD_LABELS: Array<{ key: keyof CreativeBrief; label: string; placeholder: string; rows?: number; group: string }> = [
  { key: 'subGenre', label: '细分题材 / 子类型', placeholder: '如：古风玄幻漫剧、都市逆袭真人短剧、SaaS 效率工具产品片', group: '定位与受众' },
  { key: 'purpose', label: '创作目的', placeholder: '如：抖音涨粉追更 / 付费短剧投流 / 品牌周年庆形象展示 / 新品发布拉新注册', group: '定位与受众' },
  { key: 'targetAudience', label: '目标受众画像', placeholder: '如：18-35 岁一二线城市职场人，关注效率工具与 AI 应用', group: '定位与受众' },
  { key: 'platform', label: '投放平台 / 播放场景', placeholder: '如：抖音/快手/红果（竖屏），或官网/发布会大屏/展会（横屏）', group: '定位与受众' },
  { key: 'visualStyle', label: '视觉画风与质感', placeholder: '如：国漫厚涂高饱和 / 真人电影感浅景深 / 极简苹果科技风 + 玻璃拟态', rows: 2, group: '风格与规格' },
  { key: 'tone', label: '情绪基调', placeholder: '如：热血高燃、悬疑反转、温暖治愈、专业可信、极简未来感', group: '风格与规格' },
  { key: 'durationTarget', label: '时长规格', placeholder: '如：60-90 秒/集、30 秒广告、2 分钟企业宣传片', group: '风格与规格' },
  { key: 'pacing', label: '叙事与剪辑节奏', placeholder: '如：前 3 秒强冲突钩子、高频快切卡点、沉稳大气长镜头推进', group: '风格与规格' },
  { key: 'startStage', label: '当前希望 AI 先做到哪一步', placeholder: '如：先一起打磨故事大纲 / 直接写第一集剧本并拆分镜 / 先出 3 个概念风格样片', group: '风格与规格' },
  { key: 'coreContent', label: '核心故事梗概 / 产品卖点', placeholder: '写清主要剧情线、主角设定，或者软件/品牌的核心功能亮点与差异化优势…', rows: 3, group: '核心内容与约束' },
  { key: 'keyElements', label: '必须体现的元素', placeholder: '品牌全称、Slogan、产品核心界面、主角标志性造型、必须出现的数据或口号…', rows: 2, group: '核心内容与约束' },
  { key: 'constraints', label: '禁忌与红线（不能出现什么）', placeholder: '如：严禁低俗擦边、不要出现竞品 logo、不要血腥暴力、不要卡通感、不要动漫风…', rows: 2, group: '核心内容与约束' },
  { key: 'referencesNote', label: '参考对标', placeholder: '对标作品名、账号、风格参考说明（例如「参考《凡人修仙传》动画质感」「参考苹果 WWDC 开场片」）', rows: 2, group: '核心内容与约束' },
];

export function ProjectBriefPanel({ projectId, conversationId }: { projectId: string; conversationId?: string | undefined }): JSX.Element {
  const queryClient = useQueryClient();
  const uiMode = useStudio((s) => s.mode);
  const setPanel = useStudio((s) => s.setPanel);
  const requestChatPrompt = useStudio((s) => s.requestChatPrompt);
  const [draft, setDraft] = useState<CreativeBrief | null>(null);
  const [customCatLabel, setCustomCatLabel] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  const briefQuery = useQuery({
    queryKey: ['creative-brief', projectId],
    queryFn: async (): Promise<CreativeBriefResponse> => api.getCreativeBrief(projectId),
  });

  // Restore unsaved local brief edits for this project if newer than server copy
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem('acme.draft.brief.' + projectId);
      if (raw) {
        const parsed = JSON.parse(raw) as { brief: CreativeBrief; savedAt: string };
        if (parsed.brief && (!briefQuery.data?.updatedAt || new Date(parsed.savedAt).getTime() > new Date(briefQuery.data.updatedAt).getTime() + 1000)) {
          setDraft(parsed.brief);
          setMsg('已恢复本页未保存的定位草稿，点「保存创作定位」正式生效。');
          return;
        }
      }
    } catch { /* ignore */ }
    if (briefQuery.data?.brief) {
      setDraft(briefQuery.data.brief);
      const cat = (briefQuery.data.categories ?? []).find((c) => c.id === briefQuery.data?.brief.category);
      setCustomCatLabel(cat ? '' : (briefQuery.data.brief.category || ''));
    }
  }, [briefQuery.data?.brief, briefQuery.data?.updatedAt, projectId]);

  useEffect(() => {
    if (!draft) return undefined;
    const t = window.setTimeout(() => {
      try { window.localStorage.setItem('acme.draft.brief.' + projectId, JSON.stringify({ brief: draft, savedAt: new Date().toISOString() })); } catch { /* ignore */ }
    }, 500);
    return () => window.clearTimeout(t);
  }, [draft, projectId]);

  const categories = briefQuery.data?.categories ?? [];
  const aspectChoices = briefQuery.data?.aspectChoices ?? ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
  const completeness = briefQuery.data?.completeness;

  const saveMut = useMutation({
    mutationFn: async (patch: Partial<CreativeBrief>) => api.updateCreativeBrief(projectId, patch as Record<string, unknown>),
    onSuccess: (res) => {
      try { window.localStorage.removeItem('acme.draft.brief.' + projectId); } catch { /* ignore */ }
      setDraft(res.brief);
      void queryClient.invalidateQueries({ queryKey: ['creative-brief', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      setMsg('已保存创作定位，AI 后续所有创作都会严格对齐此定位。');
      window.setTimeout(() => setMsg(null), 3500);
    },
    onError: (e) => setMsg('保存失败：' + (e instanceof Error ? e.message : String(e))),
  });

  const chosenCat = useMemo(() => categories.find((c) => c.id === draft?.category), [categories, draft?.category]);

  const VERTICAL_PLATFORMS = ['抖音 / 快手 / 红果等竖屏短剧平台', '抖音 / 快手 / 微信小程序短剧', '抖音 / 快手 / 视频号等竖屏平台'];
  const HORIZONTAL_PLATFORMS = ['官网 / 发布会大屏 / 展会 / 视频号 B站', '官网 / 发布会大屏 / 视频号 B站'];

  const applyCategory = (catId: string): void => {
    if (!draft) return;
    const cat = categories.find((c) => c.id === catId);
    if (!cat) return;
    const presetPlatform = (cat.id === 'comic_drama' || cat.id === 'live_drama' || cat.id === 'ecommerce_ad') ? '抖音 / 快手 / 视频号等竖屏平台' : '官网 / 发布会大屏 / 视频号 B站';
    const prevWasPreset = !draft.platform || VERTICAL_PLATFORMS.includes(draft.platform) || HORIZONTAL_PLATFORMS.includes(draft.platform);
    const next: CreativeBrief = {
      ...draft,
      category: cat.id,
      aspect: cat.defaultAspect,
      platform: prevWasPreset ? presetPlatform : draft.platform,
    };
    setCustomCatLabel('');
    setDraft(next);
  };

  const updateField = (key: keyof CreativeBrief, val: string): void => {
    if (!draft) return;
    setDraft({ ...draft, [key]: val });
  };

  const [starting, setStarting] = useState(false);
  const [saveStartErr, setSaveStartErr] = useState<string | null>(null);
  const persistBrief = async (): Promise<CreativeBrief> => {
    if (!draft) throw new Error('创作定位尚未加载');
    const payload = { ...draft, category: chosenCat ? draft.category : (customCatLabel.trim() || 'other') } as Partial<CreativeBrief>;
    const res = await api.updateCreativeBrief(projectId, payload as Record<string, unknown>);
    setDraft(res.brief);
    await queryClient.invalidateQueries({ queryKey: ['creative-brief', projectId] });
    await queryClient.invalidateQueries({ queryKey: ['projects'] });
    return res.brief;
  };

  const askAiToHelp = async (mode: 'fill' | 'start'): Promise<void> => {
    // 「保存后去对话让 AI 开拍」必须先真正保存成功，再跳转并发消息；保存失败留在原页显示错误。
    if (mode === 'start') {
      setStarting(true);
      setMsg(null);
      setSaveStartErr(null);
      try {
        await persistBrief();
      } catch (err) {
        const m = '保存创作定位失败，已留在本页（未发送开拍指令）：' + (err instanceof Error ? err.message : String(err));
        setSaveStartErr(m);
        setMsg(m);
        setStarting(false);
        return;
      }
      setStarting(false);
    } else {
      // fill 模式也把用户已经填好的草稿先保存，避免 AI 读到的还是旧定位
      try { if (draft) await persistBrief(); } catch { /* fill 仍可继续 */ }
    }
    const prompt = mode === 'fill'
      ? '请帮我一起完善当前项目的「创作定位」（刚刚已保存到服务端，请先调 get_project_brief 读取最新已保存内容）：结合项目名和对话历史判断还缺什么关键信息；缺的关键项请用 ask_user_question 生成可点选的选项提问卡问我（标好推荐项），或者你能合理推断的部分直接用 update_project_brief 帮我补齐，并把建议的画风与受众方向简要告诉我。'
      : '创作定位刚刚已保存到服务端（请先调 get_project_brief 读取最新保存的画幅/风格/受众，再 read_skill_doc 读对应片种规范），请帮我制定第一集/第一支片子的创意大纲和分镜规划，并告诉我准备怎么执行与预计费用；只有定位里仍然缺关键方向时才用 ask_user_question 问我 1~3 个核心选项。';
    requestChatPrompt(prompt, true, conversationId ?? useStudio.getState().activeConversationId, 'main');
    setPanel('chat');
  };

  const groups = ['定位与受众', '风格与规格', '核心内容与约束'];

  return (
    <div className={'pb-wrap' + (uiMode === 'normal' ? ' is-normal-mode' : '')} data-testid="project-brief-panel">
      <div className="pb-hero">
        <div className="pb-hero-text">
          <h2>创作定位 <small>先定方向，AI 才能拍得准、不跑偏</small></h2>
          <p>告诉 AI 你要做<b>漫剧、真人短剧、企业宣传片还是软件产品宣传片</b>，给谁看、在哪播、什么画风。定位会自动注入每一轮对话，AI 也可以在聊天里用「选项卡」向你提问补全。</p>
        </div>
        <div className="pb-hero-actions">
          <button type="button" className="flat pb-ai-btn" onClick={() => askAiToHelp('fill')} data-testid="brief-ask-ai-btn">✦ 让 AI 辅助我完善定位</button>
          <button type="button" className="solid pb-save-btn" disabled={saveMut.isPending || !draft} onClick={() => draft && saveMut.mutate({ ...draft, category: chosenCat ? draft.category : (customCatLabel.trim() || 'other') })} data-testid="brief-save-btn">
            {saveMut.isPending ? '保存中…' : '保存创作定位'}
          </button>
        </div>
      </div>

      {saveStartErr ? <div className="pb-msg" role="alert" data-testid="brief-save-error">{saveStartErr}</div> : null}
      {msg && msg !== saveStartErr ? <div className="pb-msg" role="status">{msg}</div> : null}

      <div className="pb-quickguide" data-testid="brief-quick-guide">
        <div className="pb-qg-row">
          <span className="pb-qg-label">你想制作什么？</span>
          <div className="pb-qg-btns">
            {([['comic_drama', 'AI 漫剧', '9:16'], ['live_drama', '真人短剧', '9:16'], ['brand_film', '企业宣传片', '16:9'], ['product_promo', '产品宣传', '16:9']] as Array<[string, string, string]>).map(([cid, label, asp]) => (
              <button key={cid} type="button" className={'flat pb-qg-btn' + (draft?.category === cid ? ' on' : '')} onClick={() => {
                if (!draft) return;
                const cat = categories.find((c) => c.id === cid);
                setDraft({ ...draft, category: cid, aspect: cat?.defaultAspect || asp });
              }}>{label}</button>
            ))}
            <button type="button" className={'flat pb-qg-btn' + (draft?.subGenre.includes('小说') ? ' on' : '')} onClick={() => draft && setDraft({ ...draft, subGenre: draft.subGenre || '小说改编短剧', aspect: '9:16' })}>小说改编</button>
          </div>
        </div>
        <div className="pb-qg-row">
          <span className="pb-qg-label">画面比例</span>
          <div className="pb-qg-btns">
            {aspectChoices.slice(0, 5).map((a) => <button key={a} type="button" className={'flat pb-qg-btn' + (draft?.aspect === a ? ' on' : '')} onClick={() => draft && updateField('aspect', a)}>{a}</button>)}
          </div>
        </div>
        <div className="pb-qg-row">
          <span className="pb-qg-label">目标时长</span>
          <div className="pb-qg-btns">
            {['30秒', '1分钟', '2分钟', '3-5分钟'].map((d) => <button key={d} type="button" className={'flat pb-qg-btn' + (draft?.durationTarget.includes(d) ? ' on' : '')} onClick={() => updateField('durationTarget', d + ' / 集')}>{d}</button>)}
          </div>
        </div>
        <p className="muted small pb-qg-tip">只需先选这三项（自动保存到本地草稿，点「保存创作定位」或「保存后去对话让 AI 开拍」正式入库），其余可让 AI 辅助补齐。</p>
      </div>

      <section className="pb-section pb-quick-section">
        <div className="pb-sec-head">
          <h3>1. 选择片子类型（点击卡片快速设定推荐画幅与平台）</h3>
          <span className={'pb-score-chip score-' + (completeness && completeness.score >= 70 ? 'high' : completeness && completeness.score >= 40 ? 'mid' : 'low')}>
            完善度 {completeness?.score ?? 0}% · {completeness?.summaryLabel ?? '读取中…'}
          </span>
        </div>
        <div className="pb-cats" data-testid="brief-categories">
          {categories.map((c) => {
            const active = draft?.category === c.id;
            return (
              <button
                key={c.id}
                type="button"
                className={'pb-cat' + (active ? ' is-active' : '')}
                aria-pressed={active}
                data-testid={'brief-cat-' + c.id}
                onClick={() => applyCategory(c.id)}
              >
                <b>{c.shortLabel}</b>
                <span>{c.label}</span>
                <small>推荐画幅 {c.defaultAspect}</small>
              </button>
            );
          })}
        </div>
        {completeness && completeness.missingLabels.length > 0 ? (
          <p className="pb-missing-hint">还可补充：{completeness.missingLabels.slice(0, 6).join('、')}{completeness.missingLabels.length > 6 ? ' 等' : ''}</p>
        ) : (
          <p className="pb-missing-hint is-ok">✓ 核心定位要素已全部填写，AI 已能完整感知本片方向。</p>
        )}
      </section>

      <section className="pb-section">
        <div className="pb-sec-head"><h3>2. 基础画幅与平台</h3><small className="muted">画幅修改保存后会自动同步项目默认生成比例</small></div>
        <div className="pb-form-grid">
          <label className="pb-field">
            <span>画幅比例（视频默认生成比例）</span>
            <select value={draft?.aspect ?? '16:9'} data-testid="brief-aspect-select" onChange={(e) => updateField('aspect', e.target.value)}>
              {aspectChoices.map((a) => <option key={a} value={a}>{a}{a === '16:9' ? '（横屏 · 宣传片/官网）' : a === '9:16' ? '（竖屏 · 短剧/漫剧）' : ''}</option>)}
            </select>
          </label>
          <label className="pb-field">
            <span>自定义类型标签（选「其他」或补充说明时填写）</span>
            <input type="text" data-testid="brief-custom-cat" value={customCatLabel} placeholder={chosenCat ? chosenCat.label : '如：古风玄幻漫剧 / 医疗科普短片'} onChange={(e) => setCustomCatLabel(e.target.value)} />
          </label>
        </div>
      </section>

      {groups.map((g) => (
        <section key={g} className="pb-section">
          <div className="pb-sec-head"><h3>{g}</h3></div>
          <div className="pb-form-grid">
            {FIELD_LABELS.filter((f) => f.group === g).map((f) => (
              <label key={f.key} className={'pb-field' + (f.rows && f.rows > 2 ? ' is-wide' : '')}>
                <span>{f.label}</span>
                {f.rows ? (
                  <textarea rows={f.rows} value={draft?.[f.key] ?? ''} placeholder={f.placeholder} maxLength={2000} onChange={(e) => updateField(f.key, e.target.value)} />
                ) : (
                  <input type="text" value={draft?.[f.key] ?? ''} placeholder={f.placeholder} maxLength={600} onChange={(e) => updateField(f.key, e.target.value)} />
                )}
              </label>
            ))}
          </div>
        </section>
      ))}

      {conversationId ? (
        <div className="pb-bottom-actions">
          <button type="button" className="solid" disabled={starting || !draft} data-testid="brief-save-and-start-btn" onClick={() => void askAiToHelp('start')}>{starting ? '正在保存定位…' : '保存后去对话让 AI 开拍 →'}</button>
        </div>
      ) : null}
    </div>
  );
}
