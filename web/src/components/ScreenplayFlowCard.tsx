import type { JSX } from 'react';
import { MediaView } from './MediaView';

export interface ScreenplayFlowCardProps {
  card: Record<string, unknown>;
  projectId?: string | undefined;
  onOpenPanel?: ((panel: 'catalog' | 'script' | 'pro' | 'cut' | 'assets') => void) | undefined;
  onQuickPrompt?: ((text: string) => void) | undefined;
  busy?: boolean;
}

interface StageItem { key: string; label: string; done: boolean; current: boolean; detail: string }
interface ParagraphItem { ordinal: number; kind: string; speaker?: string; text: string }
interface ShotItem {
  shotId: string; shotNo: number; title: string; description: string; shotSize: string | null; cameraMove: string | null;
  durationFrames: number; durationSeconds: number; status: string; assetNames: string[];
  keyframeFileId: string | null; videoFileId: string | null;
}
interface AssetItem { assetId: string; kind: string; name: string; description: string; coverFileId: string | null }

function asArr<T = Record<string, unknown>>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}
function asObj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function n(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function nextStepPrompt(card: Record<string, unknown>): { label: string; prompt: string; panel?: 'script' | 'pro' | 'cut' | 'assets' } {
  const stages = asArr<StageItem>(card.stages);
  const has = (k: string) => stages.find((x) => x.key === k)?.done === true;
  const shots = asArr<ShotItem>(card.shots);
  if (!has('script')) return { label: '写第一集剧本', prompt: '帮我写第一集短剧剧本，保存到编剧，并拆分镜。', panel: 'script' };
  if (!has('breakdown')) return { label: '按剧本拆镜', prompt: '把当前最新剧本拆成 6-8 个分镜并创建到项目，标明景别与运镜。', panel: 'pro' };
  if (!has('assets')) return { label: '建角色与场景设定', prompt: '为这个项目创建主要角色和场景设定资产，并生成参考图。', panel: 'assets' };
  if (!has('keyframes')) {
    const first = shots[0];
    return { label: '生成分镜首帧', prompt: first ? '给第 ' + first.shotNo + ' 镜「' + first.title + '」生成首帧图。' : '给第 1 镜生成首帧图。', panel: 'pro' };
  }
  if (!has('video')) {
    const shot = shots.find((x) => x.keyframeFileId && !x.videoFileId) ?? shots[0];
    return { label: '用首帧生视频', prompt: shot ? '用第 ' + shot.shotNo + ' 镜的首帧图生成 5 秒视频。' : '用首帧图生成 5 秒视频镜头。', panel: 'pro' };
  }
  if (!has('cut')) return { label: '一键生成粗剪', prompt: '把当前分镜和已生成的视频串成粗剪时间线。', panel: 'cut' };
  if (!has('export')) return { label: '导出审片 MP4', prompt: '导出当前粗剪版本的审片 MP4。', panel: 'cut' };
  return { label: '刷新流程进度', prompt: '重新渲染当前项目的专业剧本流程看板。' };
}

export function ScreenplayFlowCard({ card, projectId, onOpenPanel, onQuickPrompt, busy }: ScreenplayFlowCardProps): JSX.Element {
  const episode = asObj(card.episode);
  const script = asObj(card.script);
  const cut = asObj(card.cut);
  const stages = asArr<StageItem>(card.stages);
  const paragraphs = asArr<ParagraphItem>(script.paragraphs);
  const shots = asArr<ShotItem>(card.shots);
  const assets = asArr<AssetItem>(card.assets);
  const renders = asArr<Record<string, unknown>>(card.renders);
  const next = nextStepPrompt(card);
  const doneCount = stages.filter((s0) => s0.done).length;
  const totalAssets = assets.length;

  return (
    <section className="sf-card" aria-label="专业剧本流程看板">
      <header className="sf-head">
        <div className="sf-head-title">
          <span className="sf-kicker">专业剧本流程</span>
          <h3>{episode.title ? String(episode.title) : (script.title ? String(script.title) : '当前剧集')}</h3>
          {script.revisionNo ? <small>第 {String(script.revisionNo)} 版剧本</small> : <small>尚未保存剧本</small>}
        </div>
        <div className="sf-progress">
          <span className="sf-progress-num">{doneCount}/{stages.length || 7}</span>
          <span className="sf-progress-label">阶段完成</span>
        </div>
      </header>

      <div className="sf-stages" role="list">
        {stages.map((st, idx) => (
          <div key={st.key} role="listitem" className={'sf-stage' + (st.done ? ' is-done' : '') + (st.current && !st.done ? ' is-current' : '')}>
            <span className="sf-stage-dot" aria-hidden="true">{st.done ? '✓' : idx + 1}</span>
            <div className="sf-stage-text">
              <b>{st.label}</b>
              <small>{st.detail}</small>
            </div>
          </div>
        ))}
      </div>

      {script.revisionId ? (
        <div className="sf-script">
          <div className="sf-section-head">
            <b>剧本正文</b>
            <small>{String(script.title ?? '')}{script.summary ? ' · ' + String(script.summary) : ''}</small>
          </div>
          <div className="sf-script-body">
            {paragraphs.length === 0 ? <p className="sf-para">剧本暂无段落。</p> : paragraphs.map((p) => {
              if (p.kind === 'scene_heading') return <div key={p.ordinal} className="sf-scene"><span className="sf-scene-bar" aria-hidden="true" />{p.text}</div>;
              if (p.kind === 'dialogue') return (
                <div key={p.ordinal} className="sf-dialogue">
                  {p.speaker ? <span className="sf-speaker">{p.speaker}</span> : null}
                  <span className="sf-line">{p.text}</span>
                </div>
              );
              if (p.kind === 'action') return <p key={p.ordinal} className="sf-action">{p.text}</p>;
              if (p.kind === 'parenthetical') return <p key={p.ordinal} className="sf-paren">{p.text}</p>;
              if (p.kind === 'transition') return <p key={p.ordinal} className="sf-transition">{p.text}</p>;
              return <p key={p.ordinal} className="sf-para">{p.text}</p>;
            })}
          </div>
        </div>
      ) : null}

      <div className="sf-shots-wrap">
        <div className="sf-section-head">
          <b>分镜卡</b>
          <small>{shots.length} / {n(card.totalShotCount, shots.length)} 镜 · 首帧与视频镜头实时预览</small>
        </div>
        {shots.length === 0 ? (
          <div className="sf-empty">还没有分镜。点击下方「{next.label}」或到「专业模式」手动创建。</div>
        ) : (
          <div className="sf-shots">
            {shots.map((shot, i) => (
              <article key={shot.shotId} className="sf-shot">
                <header className="sf-shot-head">
                  <span className="sf-shotno">#{shot.shotNo || i + 1}</span>
                  <b title={shot.title}>{shot.title}</b>
                  <span className={'sf-status sf-status-' + shot.status}>{shot.status === 'approved' ? '已核准' : shot.status === 'review' ? '待审' : shot.status === 'archived' ? '归档' : '待生成'}</span>
                </header>
                <div className="sf-shot-media">
                  {shot.videoFileId ? (
                    <MediaView projectId={projectId} fileId={shot.videoFileId} posterFileId={shot.keyframeFileId} kind="video" className="sf-media" alt={shot.title} />
                  ) : shot.keyframeFileId ? (
                    <MediaView projectId={projectId} fileId={shot.keyframeFileId} kind="image" className="sf-media" alt={shot.title} />
                  ) : (
                    <div className="sf-media-placeholder"><span>待生成首帧</span></div>
                  )}
                  {shot.videoFileId && shot.keyframeFileId ? (
                    <div className="sf-shot-keyframe-mini">
                      <MediaView projectId={projectId} fileId={shot.keyframeFileId} kind="image" className="sf-keyframe-thumb" alt="首帧" />
                    </div>
                  ) : null}
                </div>
                <div className="sf-shot-meta">
                  {shot.shotSize ? <span className="sf-tag">{shot.shotSize}</span> : null}
                  {shot.cameraMove ? <span className="sf-tag">{shot.cameraMove}</span> : null}
                  <span className="sf-tag sf-tag-time">{shot.durationSeconds || Math.round((shot.durationFrames / 24) * 10) / 10}s</span>
                </div>
                {shot.description ? <p className="sf-shot-desc">{shot.description}</p> : null}
                {shot.assetNames && shot.assetNames.length > 0 ? (
                  <div className="sf-shot-assets">{shot.assetNames.slice(0, 4).map((a) => <span key={a} className="sf-asset-chip">{a}</span>)}</div>
                ) : null}
              </article>
            ))}
          </div>
        )}
      </div>

      {totalAssets > 0 ? (
        <div className="sf-assets-strip">
          <div className="sf-section-head"><b>角色与场景设定</b><small>{totalAssets} 个资产</small></div>
          <div className="sf-assets-row">
            {assets.slice(0, 10).map((a) => (
              <div key={a.assetId} className="sf-asset">
                {a.coverFileId ? <MediaView projectId={projectId} fileId={a.coverFileId} kind="image" className="sf-asset-cover" alt={a.name} /> : <div className="sf-asset-cover sf-asset-cover-empty">{a.kind === 'character' ? '角' : a.kind === 'scene' ? '景' : a.kind === 'prop' ? '物' : '装'}</div>}
                <span title={a.name}>{a.name}</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {(cut.revisionId || renders.length > 0) ? (
        <div className="sf-cut-row">
          {cut.revisionId ? (
            <div className="sf-cut-item">
              <span className="sf-chip ok">粗剪第 {String(cut.revisionNo)} 版</span>
              <small>{String(cut.clipCount)} 段 · {String(cut.durationSeconds)} 秒 · {String(cut.fpsNum)}/{String(cut.fpsDen)} fps</small>
            </div>
          ) : null}
          {renders.slice(0, 2).map((r) => (
            <div key={String(r.renderId)} className="sf-cut-item">
              <span className={'sf-chip ' + (r.status === 'succeeded' ? 'ok' : r.status === 'failed' ? 'err' : 'neutral')}>
                {String(r.kind)} · {String(r.format)} · {r.status === 'succeeded' ? '已导出' : r.status === 'failed' ? '失败' : '进行中'}
              </span>
              <small>{String(r.width)}×{String(r.height)} · {String(r.outputCount)} 个输出</small>
            </div>
          ))}
        </div>
      ) : null}

      <footer className="sf-actions">
        {onQuickPrompt ? (
          <button type="button" className="solid sf-next-btn" disabled={busy} onClick={() => onQuickPrompt(next.prompt)}>
            {next.label} →
          </button>
        ) : null}
        <div className="sf-nav">
          {onOpenPanel ? (
            <>
              <button type="button" className="flat sf-nav-btn" onClick={() => onOpenPanel('script')}>打开编剧</button>
              <button type="button" className="flat sf-nav-btn" onClick={() => onOpenPanel('pro')}>视频制作</button>
              <button type="button" className="flat sf-nav-btn" onClick={() => onOpenPanel('cut')}>视频编辑 / 导出</button>
              <button type="button" className="flat sf-nav-btn" onClick={() => onOpenPanel('assets')}>资产库</button>
            </>
          ) : null}
        </div>
      </footer>
    </section>
  );
}
