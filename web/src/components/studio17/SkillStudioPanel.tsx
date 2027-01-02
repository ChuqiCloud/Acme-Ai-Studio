import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type PointerEvent as ReactPointerEvent } from 'react';
import { api, ApiError } from '../../lib/api';
import { studio17Api } from '../../lib/studio17-api';
import {
  SKILL_CATEGORY_DEFS, formatYuan, layoutDag, validateBlueprintGraph,
} from '../../lib/studio17';
import type {
  BlueprintEdge, BlueprintNode, CoreSkillNode, SkillBlueprint, SkillMarketItem,
  SkillPreflightIssue, SkillStudioPreflight, SkillStudioState,
} from '../../lib/studio17';
import type { BatchNodeState, BatchProgress, Shot } from '../../lib/types';
import './skill-studio.css';

export interface SkillStudioPanelProps {
  projectId: string;
  onOpenAssistant?: (prompt: string) => void;
}

type StudioTab = 'market' | 'dag' | 'preflight' | 'execution';
type RetryMode = NonNullable<BlueprintNode['retryMode']>;
type OriginFilter = 'all' | 'builtin' | 'custom';
type GraphPoint = { x: number; y: number };

const RETRY_LABELS: Record<RetryMode, string> = {
  retry_failed_only: '仅重试失败节点',
  skip: '跳过失败继续',
  requote: '重新报价后再跑',
};

const BATCH_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  dispatching: '派发中',
  completed: '已完成',
  partial: '部分成功',
  failed: '失败',
  cancelled: '已取消',
};

const NODE_STATE_TEXT: Record<string, string> = {
  pending: '待派发',
  ready: '待执行',
  submitting: '执行中',
  succeeded: '已成功',
  failed: '失败',
  blocked: '已阻断',
  cancelled: '已取消',
};

const TERMINAL_BATCH_STATUS = new Set(['completed', 'partial', 'failed', 'cancelled']);
const TERMINAL_NODE_STATES = new Set<BatchNodeState>(['succeeded', 'failed', 'blocked', 'cancelled']);
const MAX_POLL_ATTEMPTS = 150;
const POLL_INTERVAL_MS = 2000;
const NODE_WIDTH = 190;
const NODE_HEIGHT = 88;
const MAX_DAG_CATEGORIES = SKILL_CATEGORY_DEFS.length;

let nodeCounter = 0;
function nextNodeId(): string {
  nodeCounter += 1;
  return 'n' + Date.now().toString(36) + nodeCounter.toString(36);
}

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message || fallback;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Date(ms).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function priceHintText(item: SkillMarketItem): string {
  if (!item.priceHint) return '预检报价时按实际路由计费';
  const p = item.priceHint;
  const unit = p.unit || '次';
  return formatYuan(p.unitAmountMinor) + ' / ' + unit + (p.minimumChargeMinor > 0 ? '（最低 ' + formatYuan(p.minimumChargeMinor) + '）' : '');
}

function originLabel(item: SkillMarketItem): string {
  if (item.builtin || item.origin === 'builtin') return '内置';
  if (item.origin === 'custom' || item.scope === 'custom') return '自定义';
  return '团队';
}

function originFilterKey(item: SkillMarketItem): 'builtin' | 'custom' {
  return item.builtin || item.origin === 'builtin' ? 'builtin' : 'custom';
}

function permLabel(perm: string): string {
  const map: Record<string, string> = {
    read: '项目读取',
    content_write: '内容写入',
    skill_release: '版本发布（需授权）',
    skill_release_read: '版本只读',
    'skill.release': '发布需管理员授权',
    quote: '报价需确认',
    media_generate: '生成媒体',
    budget_spend: '付费执行需确认',
  };
  return map[perm] ?? perm;
}

function isPermissionIssue(issue: SkillPreflightIssue): boolean {
  const s = (issue.code + ' ' + issue.message).toLowerCase();
  return /grant|permission|not_enabled|disabled|not_installed|skill_not|unauthor|authoriz|forbidden|授权|未启用|未安装|权限/.test(s);
}

function issueTargetPackages(issue: SkillPreflightIssue): string[] {
  const out: string[] = [];
  if (issue.skillPackageId) out.push(issue.skillPackageId);
  for (const p of issue.providers ?? []) {
    if (p.packageId) out.push(p.packageId);
  }
  return [...new Set(out)];
}

function corePackageIds(items: SkillMarketItem[], preferred?: string[]): string[] {
  const available = new Set(items.map((i) => i.packageId));
  const base = preferred && preferred.length > 0
    ? preferred
    : ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board'];
  const resolved = base.filter((id) => available.size === 0 || available.has(id));
  if (resolved.length > 0) return [...new Set(resolved)];
  return items.filter((i) => i.builtin && i.enabled !== false).slice(0, 5).map((i) => i.packageId);
}

function cleanExternalInputs(entries: Array<{ key: string; value: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of entries) {
    const k = e.key.trim();
    const v = e.value.trim();
    if (k && v) out[k] = v;
  }
  return out;
}

function graphPackageIds(nodes: BlueprintNode[]): string[] {
  return [...new Set(nodes.map((n) => n.packageId.trim()).filter((id) => id.length > 0))];
}

function coreFallbackBranches(): CoreSkillNode[] {
  return [
    { key: 'style', label: '全局视觉风格', children: ['风格参考图', '色彩规范', '光影规范'] },
    { key: 'characters', label: '角色资产', children: ['角色设定', '多视图立绘', '表情参考'] },
    { key: 'scenes', label: '场景资产', children: ['全景参考图', '多机位参考', '昼夜与天气变化'] },
    { key: 'props', label: '道具资产', children: ['道具设定', '细节图', '比例控制'], optional: true },
    { key: 'storyboard', label: '分镜参考', children: ['构图', '关键帧', '镜头运动'] },
  ];
}

interface MarketViewProps {
  items: SkillMarketItem[];
  categories: Array<{ key: string; label: string; builtinSkills: string[] }>;
  coreSkill: SkillStudioState['coreSkill'] | undefined;
  failureRecovery: SkillStudioState['failureRecovery'];
  busyPackage: string | null;
  expandedPerms: Record<string, boolean>;
  selectedVersions: Record<string, string>;
  showTree: boolean;
  onToggleTree: () => void;
  onToggleSkill: (item: SkillMarketItem, enabled: boolean) => void;
  onAddToDag: (packageId: string) => void;
  onDuplicate: (item: SkillMarketItem) => void;
  onCoreOrchestrate: () => void;
  onCorePreflight: () => void;
  onVersionChange: (packageId: string, version: string) => void;
  onTogglePerms: (packageId: string) => void;
  onAskAssistant?: (item: SkillMarketItem) => void;
}

function MarketView(props: MarketViewProps): JSX.Element {
  const [cat, setCat] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [origin, setOrigin] = useState<OriginFilter>('all');
  const [enabledOnly, setEnabledOnly] = useState(false);
  const { items, categories, coreSkill } = props;

  const cats = useMemo(() => {
    if (categories.length > 0) return categories.slice(0, Math.max(MAX_DAG_CATEGORIES, categories.length));
    return SKILL_CATEGORY_DEFS;
  }, [categories]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (cat !== 'all' && item.category !== cat) return false;
      if (origin === 'builtin' && originFilterKey(item) !== 'builtin') return false;
      if (origin === 'custom' && originFilterKey(item) !== 'builtin') return false;
      if (enabledOnly && !item.enabled) return false;
      if (q) {
        const hay = (item.title + ' ' + item.description + ' ' + item.packageId).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, cat, origin, enabledOnly, query]);

  const branches = coreSkill?.branches && coreSkill.branches.length > 0 ? coreSkill.branches : coreFallbackBranches();
  const prepBranches = branches.filter((b) => b.key !== 'script');

  function renderTreeNode(node: CoreSkillNode, depth: number): JSX.Element {
    return (
      <li key={node.key} className={'skl-tree-node skl-depth-' + Math.min(depth, 2)}>
        <div className="skl-tree-label">
          <span className="skl-tree-dot" aria-hidden="true" />
          <b>{node.label}</b>
          {node.optional ? <span className="skl-badge skl-badge-warn">按项目类型可选</span> : null}
        </div>
        {node.children.length > 0 ? (
          <ul className="skl-tree-children">
            {node.children.map((child) => (
              <li key={child} className="skl-tree-leaf">{child}</li>
            ))}
          </ul>
        ) : null}
        {depth === 0 && node.key === 'script' ? (
          <ul className="skl-tree-children skl-tree-branches">
            {(coreSkill?.branches ?? []).map((b) => renderTreeNode(b, 1))}
          </ul>
        ) : null}
      </li>
    );
  }

  return (
    <div className="skl-market">
      <section className="skl-core" data-testid="core-skill-card">
        <div className="skl-core-main">
          <div className="skl-core-head">
            <span className="skl-badge skl-badge-accent">内置核心 Skill</span>
            {coreSkill?.defaultEnabled !== false ? <span className="skl-badge skl-badge-ok">默认启用</span> : null}
            <span className="skl-muted skl-small">key: {coreSkill?.key ?? 'visual-asset-prep'}</span>
          </div>
          <h3 className="skl-core-title">{coreSkill?.title ?? '视觉资产前期制作'}</h3>
          <p className="skl-muted">{coreSkill?.description ?? '自动分析剧本并规划全局风格、角色、场景、道具与分镜参考的准备深度。'}</p>
          <div className="skl-core-actions">
            <button type="button" className="skl-btn skl-btn-primary" onClick={props.onCoreOrchestrate} data-testid="skill-core-add-btn">
              一键按此流程编排
            </button>
            <button type="button" className="skl-btn skl-btn-ghost" onClick={props.onCorePreflight} data-testid="skill-core-preflight-btn">
              一键预检报价
            </button>
            <button type="button" className="skl-btn skl-btn-ghost" onClick={props.onToggleTree} aria-expanded={props.showTree}>
              {props.showTree ? '收起准备清单树' : '查看准备清单树'}
            </button>
          </div>
        </div>
        {props.showTree ? (
          <div className="skl-core-tree">
            <div className="skl-subhead">准备清单树</div>
            <ul className="skl-tree">
              {branches.some((b) => b.key === 'script')
                ? branches.map((b) => renderTreeNode(b, 0))
                : (
                  <li className="skl-tree-node skl-depth-0">
                    <div className="skl-tree-label"><span className="skl-tree-dot" aria-hidden="true" /><b>剧本分析</b><span className="skl-muted skl-small">拆解剧情、角色与场景需求</span></div>
                    <ul className="skl-tree-children skl-tree-branches">
                      {prepBranches.map((b) => renderTreeNode(b, 1))}
                    </ul>
                  </li>
                )}
            </ul>
            {coreSkill?.depthByTemplate && Object.keys(coreSkill.depthByTemplate).length > 0 ? (
              <div className="skl-depth-box">
                <div className="skl-subhead">不同项目类型的准备深度</div>
                <p className="skl-muted skl-small">不同项目类型准备深度不同（例如产品宣传片无需完整人物立绘流程）：</p>
                <div className="skl-depth-grid">
                  {Object.entries(coreSkill.depthByTemplate).map(([tpl, steps]) => (
                    <div key={tpl} className="skl-depth-item">
                      <b>{tpl}</b>
                      <span className="skl-muted skl-small">{steps.join(' → ')}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      <div className="skl-catbar" role="group" aria-label="Skill 分类筛选">
        <button
          type="button"
          className={'skl-chip' + (cat === 'all' ? ' is-active' : '')}
          onClick={() => setCat('all')}
          data-testid="skill-cat-all"
        >
          全部 ({items.length})
        </button>
        {cats.map((c) => (
          <button
            type="button"
            key={c.key}
            className={'skl-chip skl-cat-chip' + (cat === c.key ? ' is-active' : '')}
            onClick={() => setCat(c.key)}
            data-testid={'skill-cat-' + c.key}
            title={c.builtinSkills.join('、')}
          >
            <span>{c.label}</span>
            {c.builtinSkills.length > 0 ? <small>{c.builtinSkills.slice(0, 3).join(' · ')}</small> : null}
          </button>
        ))}
      </div>

      <div className="skl-filterbar">
        <input
          type="search"
          className="skl-input skl-search"
          placeholder="搜索名称、描述或 packageId…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="搜索 Skill"
          data-testid="skill-search"
        />
        <div className="skl-seg" role="group" aria-label="来源筛选">
          {([['all', '全部来源'], ['builtin', '内置'], ['custom', '团队与自定义']] as Array<[OriginFilter, string]>).map(([k, label]) => (
            <button
              key={k}
              type="button"
              className={'skl-seg-btn' + (origin === k ? ' is-active' : '')}
              onClick={() => setOrigin(k)}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="skl-switch-label">
          <input type="checkbox" checked={enabledOnly} onChange={(e) => setEnabledOnly(e.target.checked)} />
          <span>只看已启用</span>
        </label>
        <span className="skl-muted skl-small skl-ml-auto">共 {filtered.length} / {items.length} 个 Skill</span>
      </div>

      <p className="skl-note">
        说明：内置包全局可用；团队包需管理员授权后才会进入项目并可被编译。此处启停控制的是当前项目 Skill Studio 组合的默认勾选与编排候选，不会修改原始 Skill 包或全局授权。权限标签如「只读 / 报价需确认」表示执行边界，付费批次始终先报价确认。
      </p>

      {props.failureRecovery.length > 0 ? (
        <div className="skl-recovery-strip">
          <span className="skl-subhead">失败恢复策略：</span>
          {props.failureRecovery.map((f) => (
            <span key={f.code} className="skl-recovery-pill" title={f.action}>{f.label}</span>
          ))}
        </div>
      ) : null}

      {filtered.length === 0 ? (
        <div className="skl-empty">没有匹配的 Skill。可调整分类、来源筛选或清空搜索关键词。</div>
      ) : (
        <div className="skl-card-grid">
          {filtered.map((item) => {
            const requires = item.requires ?? [];
            const provides = item.provides ?? [];
            const tools = item.tools ?? [];
            const perms = item.permissions ?? [];
            const open = props.expandedPerms[item.packageId] === true;
            const busy = props.busyPackage === item.packageId;
            const ver = props.selectedVersions[item.packageId] ?? item.effectiveVersion;
            return (
              <article
                key={item.packageId}
                className={'skl-card' + (!item.enabled ? ' is-disabled' : '')}
                data-testid={'skill-market-item-' + item.packageId}
              >
                <div className="skl-card-top">
                  <span className="skl-badge skl-badge-cat">{item.categoryLabel || item.category}</span>
                  <span className={'skl-badge ' + (originFilterKey(item) === 'builtin' ? 'skl-badge-muted' : 'skl-badge-info')}>
                    {originLabel(item)}
                  </span>
                  <div className="skl-card-toggle">
                    <span className="skl-muted skl-small">{item.enabled ? '已启用' : '已停用'}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={item.enabled}
                      aria-label={item.title + ' 启用开关'}
                      className={'skl-toggle' + (item.enabled ? ' is-on' : '')}
                      disabled={busy}
                      onClick={() => props.onToggleSkill(item, !item.enabled)}
                      data-testid={'skill-toggle-' + item.packageId}
                    >
                      <span className="skl-toggle-knob" />
                    </button>
                  </div>
                </div>
                <h4 className="skl-card-title">{item.title}</h4>
                <div className="skl-muted skl-small skl-mono">{item.packageId}</div>
                <p className="skl-card-desc">{item.description || '暂无描述'}</p>

                <div className="skl-field-row">
                  <label className="skl-field-inline">
                    <span className="skl-muted skl-small">版本</span>
                    <select
                      className="skl-select skl-select-sm"
                      value={ver}
                      onChange={(e) => props.onVersionChange(item.packageId, e.target.value)}
                    >
                      {(item.versions.length > 0 ? item.versions : [{ id: item.effectiveVersion, version: item.effectiveVersion, status: 'published', pinned: false, granted: true, disabledReason: null }]).map((v) => (
                        <option key={v.id} value={v.version}>
                          {v.version}{v.pinned ? ' (锁定)' : ''}{!v.granted ? ' (未授权)' : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <div className="skl-kv">
                  <span className="skl-k">输入要求</span>
                  <div className="skl-tags">
                    {requires.length === 0 ? <span className="skl-muted skl-small">无强制输入</span> : null}
                    {requires.slice(0, 5).map((r) => <span key={r} className="skl-tag" title={r}>{r}</span>)}
                    {requires.length > 5 ? <span className="skl-tag skl-tag-more" title={requires.slice(5).join('、')}>+{requires.length - 5}</span> : null}
                  </div>
                </div>
                <div className="skl-kv">
                  <span className="skl-k">输出</span>
                  <div className="skl-tags">
                    {provides.length === 0 ? <span className="skl-muted skl-small">—</span> : provides.slice(0, 5).map((p) => <span key={p} className="skl-tag skl-tag-ok">{p}</span>)}
                  </div>
                </div>
                <div className="skl-kv">
                  <span className="skl-k">可用工具</span>
                  <div className="skl-tags">
                    {tools.length === 0 ? <span className="skl-muted skl-small">本地规则</span> : tools.map((t) => <span key={t} className="skl-tag skl-tag-tool">{t}</span>)}
                  </div>
                </div>
                <div className="skl-kv">
                  <span className="skl-k">执行权限</span>
                  <div className="skl-tags">
                    {perms.length === 0 ? <span className="skl-muted skl-small">项目内默认权限</span> : perms.map((p) => <span key={p} className="skl-tag skl-tag-perm" title={p}>{permLabel(p)}</span>)}
                  </div>
                </div>

                <div className="skl-price-row">
                  <span className="skl-muted skl-small">费用预估</span>
                  <span className={item.priceHint ? 'skl-price' : 'skl-muted skl-small'}>{priceHintText(item)}</span>
                </div>
                <div className="skl-failure-hint">
                  <span className="skl-badge skl-badge-warn">失败恢复</span>
                  <span>{item.failureHint || '失败后可仅重试失败节点，或在批次面板取消剩余任务。'}</span>
                </div>
                <div className="skl-muted skl-small">恢复方式：超时自动重试 / 切换模型重新报价 / 降级人工确认（联系助手接管）。</div>

                {open ? (
                  <div className="skl-perm-detail">
                    <div><b>版本与权限详情</b></div>
                    <p className="skl-muted skl-small">当前生效版本：{item.effectiveVersion} · kind: {item.kind} · scope: {item.scope} · origin: {item.origin}</p>
                    <ul className="skl-ver-list">
                      {item.versions.map((v) => (
                        <li key={v.id}>
                          <span>{v.version}</span>
                          <span className="skl-muted skl-small">
                            {v.status}{v.granted ? ' · 已授权' : ' · 未授权'}{v.pinned ? ' · 已锁定' : ''}{v.disabledReason ? ' · ' + v.disabledReason : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                    <p className="skl-muted skl-small">权限明细：{perms.length ? perms.join(', ') : '默认项目权限'}（权限类操作如 {perms.includes('skill_release') || perms.includes('skill.release') ? 'skill.release 发布' : '付费执行'} 仅做只读展示，不会在此自动执行；报价与扣费必须经确认）。</p>
                    {props.onAskAssistant ? (
                      <button type="button" className="skl-btn skl-btn-ghost skl-btn-sm" onClick={() => props.onAskAssistant?.(item)}>
                        交给助手说明权限与接入方式
                      </button>
                    ) : null}
                  </div>
                ) : null}

                <div className="skl-card-actions">
                  <button
                    type="button"
                    className="skl-btn skl-btn-primary skl-btn-sm"
                    onClick={() => props.onAddToDag(item.packageId)}
                    data-testid={'skill-add-node-' + item.packageId}
                  >
                    加入编排
                  </button>
                  <button type="button" className="skl-btn skl-btn-ghost skl-btn-sm" onClick={() => props.onDuplicate(item)}>
                    复制为自定义
                  </button>
                  <button
                    type="button"
                    className="skl-btn skl-btn-ghost skl-btn-sm"
                    onClick={() => props.onTogglePerms(item.packageId)}
                    aria-expanded={open}
                  >
                    版本与权限
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------------- DAG Canvas & Editor ----------------

interface DragState {
  id: string;
  startClientX: number;
  startClientY: number;
  origX: number;
  origY: number;
  moved: boolean;
}

interface DagSectionProps {
  items: SkillMarketItem[];
  blueprints: SkillBlueprint[];
  nodes: BlueprintNode[];
  edges: BlueprintEdge[];
  name: string;
  selectedBlueprintId: string;
  category: string;
  description: string;
  graphErrors: string[];
  orphanIds: string[];
  connectFrom: string | null;
  linkSource: string;
  linkTarget: string;
  linkSlot: string;
  selectedNodeId: string | null;
  paramDrafts: Record<string, string>;
  paramErrors: Record<string, string>;
  highlightedNodeIds: string[];
  dirty: boolean;
  saving: boolean;
  deleting: boolean;
  notice: string | null;
  onNameChange: (v: string) => void;
  onCategoryChange: (v: string) => void;
  onDescriptionChange: (v: string) => void;
  onSelectBlueprint: (id: string) => void;
  onNewBlank: () => void;
  onSave: () => void;
  onDeleteBlueprint: () => void;
  onAddNode: (packageId: string) => void;
  onAddCoreTemplate: () => void;
  onAddPreset: (packageIds: string[], title: string) => void;
  onRemoveNode: (id: string) => void;
  onUpdateNode: (id: string, patch: Partial<BlueprintNode>) => void;
  onMoveNode: (id: string, pos: GraphPoint) => void;
  onAddEdge: (from: string, to: string, slot?: string) => void;
  onRemoveEdge: (index: number) => void;
  onAutoLayout: () => void;
  onLinkSourceChange: (v: string) => void;
  onLinkTargetChange: (v: string) => void;
  onLinkSlotChange: (v: string) => void;
  onStartConnect: (id: string) => void;
  onCancelConnect: () => void;
  onSelectNode: (id: string | null) => void;
  onParamDraftChange: (id: string, value: string) => void;
  onApplyParamJson: (id: string) => void;
  builtinPresets: Array<{ name: string; title: string; packageIds: string[] }>;
  onSwitchTab: (tab: StudioTab) => void;
  onRunPreflight: () => void;
}

function edgePoint(from: GraphPoint, to: GraphPoint): { x1: number; y1: number; x2: number; y2: number; mx: number; my: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.abs(dx) >= Math.abs(dy) * 0.8) {
    const dir = dx >= 0 ? 1 : -1;
    return {
      x1: from.x + (dir > 0 ? NODE_WIDTH : 0),
      y1: from.y + NODE_HEIGHT / 2,
      x2: to.x - (dir > 0 ? 4 : -4),
      y2: to.y + NODE_HEIGHT / 2,
      mx: (from.x + to.x) / 2,
      my: (from.y + to.y) / 2,
    };
  }
  const dir = dy >= 0 ? 1 : -1;
  return {
    x1: from.x + NODE_WIDTH / 2,
    y1: from.y + (dir > 0 ? NODE_HEIGHT : 0),
    x2: to.x + NODE_WIDTH / 2,
    y2: to.y - (dir > 0 ? 4 : -4),
    mx: (from.x + to.x) / 2,
    my: (from.y + to.y) / 2,
  };
}

function DagSection(props: DagSectionProps): JSX.Element {
  const [nodeFilter, setNodeFilter] = useState('');
  const dragRef = useRef<DragState | null>(null);
  const suppressClickRef = useRef(false);

  const positions = useMemo(() => {
    const layout = layoutDag(props.nodes, props.edges, 232, 122);
    const map: Record<string, GraphPoint> = {};
    for (const n of props.nodes) {
      const fallback = layout.positions[n.id] ?? { x: 24, y: 24 };
      map[n.id] = {
        x: typeof n.x === 'number' && Number.isFinite(n.x) ? n.x : fallback.x,
        y: typeof n.y === 'number' && Number.isFinite(n.y) ? n.y : fallback.y,
      };
    }
    return map;
  }, [props.nodes, props.edges]);

  const canvasSize = useMemo(() => {
    let w = 920;
    let h = 420;
    for (const p of Object.values(positions)) {
      w = Math.max(w, p.x + NODE_WIDTH + 60);
      h = Math.max(h, p.y + NODE_HEIGHT + 60);
    }
    return { width: w, height: h };
  }, [positions]);

  const inDegree = useMemo(() => {
    const m: Record<string, number> = {};
    for (const n of props.nodes) m[n.id] = 0;
    for (const e of props.edges) m[e.to] = (m[e.to] ?? 0) + 1;
    return m;
  }, [props.nodes, props.edges]);

  const outDegree = useMemo(() => {
    const m: Record<string, number> = {};
    for (const n of props.nodes) m[n.id] = 0;
    for (const e of props.edges) m[e.from] = (m[e.from] ?? 0) + 1;
    return m;
  }, [props.nodes, props.edges]);

  const itemMap = useMemo(() => new Map(props.items.map((i) => [i.packageId, i])), [props.items]);

  const availableItems = useMemo(() => {
    const q = nodeFilter.trim().toLowerCase();
    return props.items.filter((it) => {
      if (!it.enabled) return false;
      if (!q) return true;
      return (it.title + ' ' + it.packageId + ' ' + it.categoryLabel).toLowerCase().includes(q);
    });
  }, [props.items, nodeFilter]);

  const libraryDisabledItems = useMemo(() => props.items.filter((it) => !it.enabled), [props.items]);

  function onNodePointerDown(e: ReactPointerEvent<HTMLDivElement>, node: BlueprintNode): void {
    if (props.connectFrom !== null) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, select, input, a')) return;
    e.preventDefault();
    props.onSelectNode(node.id);
    const pos = positions[node.id] ?? { x: node.x ?? 24, y: node.y ?? 24 };
    dragRef.current = {
      id: node.id,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origX: pos.x,
      origY: pos.y,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function onNodePointerMove(e: ReactPointerEvent<HTMLDivElement>): void {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.startClientX;
    const dy = e.clientY - d.startClientY;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    const x = Math.max(8, Math.round(d.origX + dx));
    const y = Math.max(8, Math.round(d.origY + dy));
    props.onMoveNode(d.id, { x, y });
  }

  function onNodePointerUp(e: ReactPointerEvent<HTMLDivElement>): void {
    const d = dragRef.current;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    suppressClickRef.current = Boolean(d && d.moved);
  }

  const selectedNode = props.selectedNodeId ? props.nodes.find((n) => n.id === props.selectedNodeId) ?? null : null;

  return (
    <div className="skl-dag-section">
      <div className="skl-toolbar skl-wrap">
        <label className="skl-field-inline">
          <span className="skl-muted skl-small">编排名称</span>
          <input
            type="text"
            className="skl-input"
            value={props.name}
            placeholder="例如：视觉资产前期制作流程"
            onChange={(e) => props.onNameChange(e.target.value)}
            data-testid="skill-blueprint-name"
          />
        </label>
        <label className="skl-field-inline">
          <span className="skl-muted skl-small">已保存编排</span>
          <select
            className="skl-select"
            value={props.selectedBlueprintId}
            onChange={(e) => props.onSelectBlueprint(e.target.value)}
            data-testid="skill-blueprint-select"
          >
            <option value="">未选择 / 当前草稿{props.dirty ? '（未保存修改）' : ''}</option>
            {props.blueprints.map((bp) => (
              <option key={bp.id} value={bp.id}>{bp.name}（{bp.graph.nodes.length} 节点）</option>
            ))}
          </select>
        </label>
        <div className="skl-btn-group">
          <button type="button" className="skl-btn skl-btn-ghost" onClick={props.onNewBlank}>新建空白</button>
          <button
            type="button"
            className="skl-btn skl-btn-primary"
            disabled={props.saving}
            onClick={props.onSave}
            data-testid="skill-save-blueprint"
          >
            {props.saving ? '保存中…' : '保存编排'}
          </button>
          <button
            type="button"
            className="skl-btn skl-btn-danger-ghost"
            disabled={!props.selectedBlueprintId || props.deleting}
            onClick={props.onDeleteBlueprint}
          >
            {props.deleting ? '删除中…' : '删除编排'}
          </button>
          <button type="button" className="skl-btn skl-btn-accent-outline" onClick={() => props.onSwitchTab('preflight')}>
            前往预检报价 →
          </button>
        </div>
      </div>

      <div className="skl-toolbar skl-wrap skl-toolbar-sub">
        <label className="skl-field-inline skl-grow-sm">
          <span className="skl-muted skl-small">分类标识</span>
          <input type="text" className="skl-input skl-input-sm" value={props.category} onChange={(e) => props.onCategoryChange(e.target.value)} placeholder="workflow" />
        </label>
        <label className="skl-field-inline skl-grow">
          <span className="skl-muted skl-small">编排说明</span>
          <input type="text" className="skl-input skl-input-sm" value={props.description} onChange={(e) => props.onDescriptionChange(e.target.value)} placeholder="说明该编排的用途与适用范围" />
        </label>
      </div>

      {props.notice ? <div className="skl-banner skl-banner-info" role="status">{props.notice}</div> : null}
      {props.graphErrors.length > 0 ? (
        <div className="skl-banner skl-banner-warn" data-testid="skill-dag-validation">
          <b>编排校验提示：</b>
          <ul className="skl-inline-list">
            {props.graphErrors.map((p, i) => <li key={i}>• {p}</li>)}
          </ul>
        </div>
      ) : (
        <div className="skl-banner skl-banner-ok">图结构校验通过：无循环依赖、无自环与重复连线。</div>
      )}
      {props.orphanIds.length > 0 && props.nodes.length > 1 ? (
        <p className="skl-note">提示：有 {props.orphanIds.length} 个节点没有任何连线（孤立节点：{props.orphanIds.join('、')}），预检会按组合整体编译；如需明确依赖顺序请补充连线。</p>
      ) : null}

      <div className="skl-dag-layout">
        <aside className="skl-panel skl-node-lib">
          <div className="skl-panel-head">
            <b>节点库</b>
            <span className="skl-muted skl-small">已启用 {availableItems.length}</span>
          </div>
          <div className="skl-panel-body">
            <input
              type="search"
              className="skl-input skl-input-sm skl-w-full"
              placeholder="筛选可用 Skill…"
              value={nodeFilter}
              onChange={(e) => setNodeFilter(e.target.value)}
            />
            <div className="skl-lib-actions">
              <button type="button" className="skl-btn skl-btn-ghost skl-btn-xs skl-w-full" onClick={props.onAddCoreTemplate}>
                ＋ 视觉资产前期制作模板
              </button>
              {props.builtinPresets.map((preset) => (
                <button
                  key={preset.name}
                  type="button"
                  className="skl-btn skl-btn-ghost skl-btn-xs skl-w-full"
                  onClick={() => props.onAddPreset(preset.packageIds, preset.title)}
                  title={preset.packageIds.join(', ')}
                >
                  模板：{preset.title}
                </button>
              ))}
            </div>
            <div className="skl-lib-list">
              {availableItems.length === 0 ? <p className="skl-muted skl-small">暂无匹配的已启用 Skill，可在「Skill 市场」启用。</p> : null}
              {availableItems.map((it) => (
                <div key={it.packageId} className="skl-lib-item">
                  <div className="skl-lib-item-text">
                    <b>{it.title}</b>
                    <small className="skl-muted">{it.packageId}</small>
                  </div>
                  <button
                    type="button"
                    className="skl-btn skl-btn-ghost skl-btn-xs"
                    onClick={() => props.onAddNode(it.packageId)}
                    aria-label={'添加 ' + it.title}
                  >
                    ＋ 添加
                  </button>
                </div>
              ))}
            </div>
            {libraryDisabledItems.length > 0 ? (
              <details className="skl-lib-disabled">
                <summary className="skl-muted skl-small">未启用 Skill（{libraryDisabledItems.length}）— 添加后预检会提示授权/启用</summary>
                {libraryDisabledItems.map((it) => (
                  <div key={it.packageId} className="skl-lib-item">
                    <div className="skl-lib-item-text"><small>{it.title}</small></div>
                    <button type="button" className="skl-btn skl-btn-ghost skl-btn-xs" onClick={() => props.onAddNode(it.packageId)}>＋</button>
                  </div>
                ))}
              </details>
            ) : null}
          </div>
        </aside>

        <div className="skl-panel skl-canvas-panel">
          <div className="skl-panel-head skl-wrap">
            <div className="skl-btn-group">
              <b>DAG 画布</b>
              <span className="skl-muted skl-small">{props.nodes.length} 节点 · {props.edges.length} 连线</span>
            </div>
            <div className="skl-btn-group">
              <button type="button" className="skl-btn skl-btn-ghost skl-btn-xs" onClick={props.onAutoLayout}>自动分层对齐</button>
              <button type="button" className="skl-btn skl-btn-primary skl-btn-xs" onClick={props.onRunPreflight} data-testid="skill-preflight-btn">
                一键预检并报价
              </button>
            </div>
          </div>
          {props.connectFrom !== null ? (
            <div className="skl-connect-bar" role="status">
              <span>连接模式：请点击目标节点完成连线（起点：<b>{props.connectFrom}</b>）</span>
              <button type="button" className="skl-btn skl-btn-ghost skl-btn-xs" onClick={props.onCancelConnect}>取消连接</button>
            </div>
          ) : null}
          <div className="skl-canvas-scroll">
            <div
              className="skl-canvas"
              style={{ width: canvasSize.width, height: canvasSize.height }}
              data-testid="skill-dag-canvas"
            >
              <svg className="skl-svg" width={canvasSize.width} height={canvasSize.height} aria-hidden="true">
                <defs>
                  <marker id="skl-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M 0 1 L 10 5 L 0 9 z" fill="#e6a23c" />
                  </marker>
                </defs>
                {props.edges.map((edge, idx) => {
                  const from = positions[edge.from];
                  const to = positions[edge.to];
                  if (!from || !to) return null;
                  const p = edgePoint(from, to);
                  return (
                    <g key={edge.from + '-' + edge.to + '-' + idx}>
                      <line x1={p.x1} y1={p.y1} x2={p.x2} y2={p.y2} stroke="#e6a23c" strokeWidth={1.8} markerEnd="url(#skl-arrow)" />
                    </g>
                  );
                })}
              </svg>
              {props.nodes.length === 0 ? (
                <div className="skl-canvas-empty">画布为空。点击左侧「＋ 添加」、上方核心模板，或到「Skill 市场」点击「加入编排」。</div>
              ) : null}
              {props.nodes.map((node, idx) => {
                const pos = positions[node.id] ?? { x: 24 + idx * 40, y: 24 + idx * 30 };
                const item = itemMap.get(node.packageId);
                const title = node.title || item?.title || node.packageId || '未选择 Skill';
                const rm = node.retryMode ?? 'retry_failed_only';
                const isConnectSource = props.connectFrom === node.id;
                const highlighted = props.highlightedNodeIds.includes(node.id);
                return (
                  <div
                    key={node.id}
                    role="button"
                    tabIndex={0}
                    aria-label={title + ' 节点'}
                    className={
                      'skl-dag-node'
                      + (isConnectSource ? ' is-connect-source' : '')
                      + (props.selectedNodeId === node.id ? ' is-selected' : '')
                      + (highlighted ? ' is-highlighted' : '')
                    }
                    style={{ left: pos.x, top: pos.y, width: NODE_WIDTH, height: NODE_HEIGHT }}
                    onPointerDown={(e) => onNodePointerDown(e, node)}
                    onPointerMove={onNodePointerMove}
                    onPointerUp={onNodePointerUp}
                    onPointerCancel={() => { dragRef.current = null; }}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (suppressClickRef.current) {
                        suppressClickRef.current = false;
                        return;
                      }
                      if (props.connectFrom !== null && props.connectFrom !== node.id) {
                        props.onAddEdge(props.connectFrom, node.id);
                      } else {
                        props.onSelectNode(node.id);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        props.onSelectNode(node.id);
                      }
                    }}
                    data-testid={'skill-dag-node-' + node.id}
                  >
                    <div className="skl-dag-node-head">
                      <b className="skl-dag-node-title" title={title}>{title}</b>
                      <button
                        type="button"
                        className="skl-node-x"
                        aria-label={'删除节点 ' + title}
                        onClick={(e) => { e.stopPropagation(); props.onRemoveNode(node.id); }}
                      >
                        ×
                      </button>
                    </div>
                    <div className="skl-dag-node-pkg" title={node.packageId}>{node.packageId || '（空 packageId）'}</div>
                    <div className="skl-dag-node-foot">
                      <span className={'skl-badge skl-badge-xs ' + (rm === 'skip' ? 'skl-badge-warn' : rm === 'requote' ? 'skl-badge-info' : 'skl-badge-muted')}>
                        {RETRY_LABELS[rm]}
                      </span>
                      <span className="skl-muted skl-xs">入{inDegree[node.id] ?? 0}/出{outDegree[node.id] ?? 0}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="skl-canvas-footer">
            <div className="skl-edge-builder skl-wrap">
              <span className="skl-subhead">连线：</span>
              <select className="skl-select skl-select-sm" value={props.linkSource} onChange={(e) => props.onLinkSourceChange(e.target.value)} aria-label="连线起点">
                <option value="">选择起点节点</option>
                {props.nodes.map((n) => <option key={n.id} value={n.id}>{n.title || n.id}（{n.packageId}）</option>)}
              </select>
              <span className="skl-muted">→</span>
              <select className="skl-select skl-select-sm" value={props.linkTarget} onChange={(e) => props.onLinkTargetChange(e.target.value)} aria-label="连线终点">
                <option value="">选择终点节点</option>
                {props.nodes.map((n) => <option key={n.id} value={n.id}>{n.title || n.id}（{n.packageId}）</option>)}
              </select>
              <input
                type="text"
                className="skl-input skl-input-sm skl-slot-input"
                placeholder="槽位(可选)"
                value={props.linkSlot}
                onChange={(e) => props.onLinkSlotChange(e.target.value)}
              />
              <button
                type="button"
                className="skl-btn skl-btn-ghost skl-btn-sm"
                disabled={!props.linkSource || !props.linkTarget}
                onClick={() => props.onAddEdge(props.linkSource, props.linkTarget, props.linkSlot.trim() || undefined)}
              >
                添加连线
              </button>
              <span className="skl-muted skl-small">或点节点上的「设为起点」再点目标节点</span>
            </div>

            {props.edges.length > 0 ? (
              <ul className="skl-edge-list">
                {props.edges.map((edge, idx) => (
                  <li key={edge.from + '-' + edge.to + '-' + idx} className="skl-edge-chip">
                    <span>{props.nodes.find((n) => n.id === edge.from)?.title || edge.from} → {props.nodes.find((n) => n.id === edge.to)?.title || edge.to}{edge.slot ? ' [' + edge.slot + ']' : ''}</span>
                    <button type="button" className="skl-link-btn" onClick={() => props.onRemoveEdge(idx)}>删除连线</button>
                  </li>
                ))}
              </ul>
            ) : null}

            {props.nodes.length > 0 ? (
              <div className="skl-node-table-wrap">
                <table className="skl-table">
                  <thead>
                    <tr>
                      <th>节点</th>
                      <th>Skill 包（packageId）</th>
                      <th>失败恢复 retryMode</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {props.nodes.map((node) => (
                      <tr key={node.id} className={props.selectedNodeId === node.id ? 'is-selected' : ''}>
                        <td>
                          <button type="button" className="skl-link-btn skl-left" onClick={() => props.onSelectNode(node.id)}>
                            {node.title || node.id}
                          </button>
                        </td>
                        <td>
                          <select
                            className="skl-select skl-select-sm"
                            value={node.packageId}
                            onChange={(e) => props.onUpdateNode(node.id, { packageId: e.target.value })}
                            aria-label={'节点 ' + node.id + ' Skill 包'}
                          >
                            {node.packageId && !props.items.some((it) => it.packageId === node.packageId) ? (
                              <option value={node.packageId}>{node.packageId}（当前项目未列出/未授权）</option>
                            ) : null}
                            {props.items.map((it) => (
                              <option key={it.packageId} value={it.packageId}>
                                {it.title}（{it.packageId}）{it.enabled ? '' : ' · 未启用'}
                              </option>
                            ))}
                            {!node.packageId ? <option value="">（请选择 Skill）</option> : null}
                          </select>
                        </td>
                        <td>
                          <select
                            className="skl-select skl-select-sm"
                            value={node.retryMode ?? 'retry_failed_only'}
                            onChange={(e) => props.onUpdateNode(node.id, { retryMode: e.target.value as RetryMode })}
                            aria-label={'节点 ' + node.id + ' retryMode'}
                          >
                            {(Object.keys(RETRY_LABELS) as RetryMode[]).map((k) => (
                              <option key={k} value={k}>{RETRY_LABELS[k]}</option>
                            ))}
                          </select>
                        </td>
                        <td>
                          <div className="skl-btn-group">
                            <button
                              type="button"
                              className={'skl-btn skl-btn-xs ' + (props.connectFrom === node.id ? 'skl-btn-primary' : 'skl-btn-ghost')}
                              onClick={() => {
                                if (props.connectFrom === node.id) props.onCancelConnect();
                                else props.onStartConnect(node.id);
                              }}
                            >
                              {props.connectFrom === node.id ? '取消起点' : '设为起点'}
                            </button>
                            <button
                              type="button"
                              className="skl-btn skl-btn-ghost skl-btn-xs"
                              disabled={props.connectFrom === null || props.connectFrom === node.id}
                              onClick={() => props.onAddEdge(props.connectFrom ?? '', node.id)}
                            >
                              连到这里
                            </button>
                            <button type="button" className="skl-btn skl-btn-danger-ghost skl-btn-xs" onClick={() => props.onRemoveNode(node.id)}>
                              删除
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="skl-panel skl-param-panel">
        <div className="skl-panel-head">
          <b>节点参数 JSON 编辑</b>
          <span className="skl-muted skl-small">{selectedNode ? selectedNode.id + ' · ' + selectedNode.packageId : '点击画布节点或下表「节点」选择要编辑的节点'}</span>
        </div>
        {selectedNode ? (
          <div className="skl-panel-body">
            <div className="skl-field-row">
              <label className="skl-field-inline skl-grow">
                <span className="skl-muted skl-small">节点显示名称</span>
                <input
                  type="text"
                  className="skl-input skl-input-sm"
                  value={selectedNode.title ?? ''}
                  placeholder={itemMap.get(selectedNode.packageId)?.title ?? selectedNode.packageId}
                  onChange={(e) => props.onUpdateNode(selectedNode.id, { title: e.target.value })}
                />
              </label>
            </div>
            <label className="skl-block-label">
              <span className="skl-muted skl-small">参数 config JSON（字符串键值对，例如 {'{"prompt":"保持赛博朋克霓虹色调"}'}）</span>
              <textarea
                className="skl-textarea skl-mono"
                rows={4}
                value={props.paramDrafts[selectedNode.id] ?? (selectedNode.params ? JSON.stringify(selectedNode.params, null, 2) : '{}')}
                onChange={(e) => props.onParamDraftChange(selectedNode.id, e.target.value)}
                data-testid="skill-node-params-json"
              />
            </label>
            {props.paramErrors[selectedNode.id] ? <div className="skl-inline-error" role="alert">{props.paramErrors[selectedNode.id]}</div> : null}
            <div className="skl-btn-group">
              <button type="button" className="skl-btn skl-btn-primary skl-btn-sm" onClick={() => props.onApplyParamJson(selectedNode.id)}>
                校验并应用参数
              </button>
              <span className="skl-muted skl-small">提示：编译所需的输入槽位请在下方「外部输入槽位」填写已审核资产版本 ID。</span>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}



// ---------------- Preflight View ----------------

interface PreflightViewProps {
  packageIds: string[];
  blueprintId: string;
  shots: Shot[];
  selectedShotIds: string[];
  shotFilter: string;
  onShotFilterChange: (v: string) => void;
  onToggleShot: (shotId: string) => void;
  onClearShots: () => void;
  onSelectAllShots: () => void;
  externalEntries: Array<{ key: string; value: string }>;
  onExternalChange: (index: number, patch: { key?: string; value?: string }) => void;
  onAddExternal: () => void;
  onRemoveExternal: (index: number) => void;
  onFillExternalSample: () => void;
  preflight: SkillStudioPreflight | null;
  preflightError: string | null;
  preflightLoading: boolean;
  onRunPreflight: () => void;
  onEnableMissing: (pkg: string) => void;
  onAddProvider: (pkg: string) => void;
  onFocusNode: (nodeKey: string) => void;
  onOpenMarket: () => void;
  onSaveBlueprint: () => void;
  saving: boolean;
  onAskAssistant: () => void;
  canAskAssistant: boolean;
  highlightedNodeIds: string[];
  onGoExecution: () => void;
}

function PreflightView(props: PreflightViewProps): JSX.Element {
  const pf = props.preflight;
  const plan = pf?.plan ?? null;
  const filteredShots = useMemo(() => {
    const q = props.shotFilter.trim().toLowerCase();
    return props.shots.filter((s) => !q || (s.title + ' ' + s.shotNo + ' ' + s.id).toLowerCase().includes(q));
  }, [props.shots, props.shotFilter]);

  return (
    <div className="skl-preflight">
      <div className="skl-panel">
        <div className="skl-panel-head">
          <b>范围与外部输入</b>
          <span className="skl-muted skl-small">未选镜头 = 全部镜头；外部输入值为已审核的资产版本 ID</span>
        </div>
        <div className="skl-panel-body">
          <div className="skl-preflight-summary skl-wrap">
            <span className="skl-badge skl-badge-muted">Skill 包 {props.packageIds.length} 个</span>
            <span className="skl-badge skl-badge-muted">蓝图 {props.blueprintId ? '已选：' + props.blueprintId.slice(0, 8) : '未选择（按当前画布）'}</span>
            <span className="skl-badge skl-badge-muted">镜头 {props.selectedShotIds.length > 0 ? props.selectedShotIds.length + ' 个已选' : '全部'}</span>
            <span className="skl-muted skl-small">{props.packageIds.join('、') || '当前画布没有 Skill 包'}</span>
          </div>

          <div className="skl-shots-box">
            <div className="skl-shots-head skl-wrap">
              <b className="skl-small">镜头范围</b>
              <input
                type="search"
                className="skl-input skl-input-sm skl-shots-search"
                placeholder="筛选镜头…"
                value={props.shotFilter}
                onChange={(e) => props.onShotFilterChange(e.target.value)}
                aria-label="筛选镜头"
              />
              <button type="button" className="skl-btn skl-btn-ghost skl-btn-xs" onClick={props.onClearShots} disabled={props.selectedShotIds.length === 0}>全部镜头</button>
              <button type="button" className="skl-btn skl-btn-ghost skl-btn-xs" onClick={props.onSelectAllShots} disabled={props.shots.length === 0}>全选镜头</button>
            </div>
            {props.shots.length === 0 ? (
              <p className="skl-muted skl-small">尚未读取到镜头列表；不选镜头即按项目全部镜头编译。</p>
            ) : (
              <div className="skl-shot-grid">
                {filteredShots.map((shot) => {
                  const checked = props.selectedShotIds.includes(shot.id);
                  return (
                    <label key={shot.id} className={'skl-shot-item' + (checked ? ' is-checked' : '')}>
                      <input type="checkbox" checked={checked} onChange={() => props.onToggleShot(shot.id)} />
                      <span className="skl-shot-no">{String(shot.shotNo).padStart(2, '0')}</span>
                      <span className="skl-shot-title">{shot.title || '未命名镜头'}</span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div className="skl-external-box">
            <div className="skl-shots-head skl-wrap">
              <b className="skl-small">外部输入槽位 externalInputs</b>
              <button type="button" className="skl-btn skl-btn-ghost skl-btn-xs" onClick={props.onFillExternalSample}>填入默认示例</button>
              <button type="button" className="skl-btn skl-btn-ghost skl-btn-xs" onClick={props.onAddExternal}>＋ 添加槽位</button>
            </div>
            <p className="skl-muted skl-small">
              值为该槽位引用的已审核资产版本 ID（非空即视为直接复用该资产，不再生成本槽位）；留空的行不会提交。角色/场景/风格等槽位请填真实资产版本 ID。
            </p>
            {props.externalEntries.length === 0 ? <p className="skl-muted skl-small">暂无外部输入。</p> : null}
            {props.externalEntries.map((entry, idx) => (
              <div key={idx} className="skl-ext-row">
                <input
                  type="text"
                  className="skl-input skl-input-sm skl-ext-key"
                  placeholder="槽位名，如 styleReference"
                  value={entry.key}
                  onChange={(e) => props.onExternalChange(idx, { key: e.target.value })}
                  aria-label={'外部输入槽位名 ' + (idx + 1)}
                />
                <input
                  type="text"
                  className="skl-input skl-input-sm skl-ext-val"
                  placeholder="资产版本 ID 或文本值"
                  value={entry.value}
                  onChange={(e) => props.onExternalChange(idx, { value: e.target.value })}
                  aria-label={'外部输入值 ' + (idx + 1)}
                />
                <button type="button" className="skl-btn skl-btn-ghost skl-btn-xs" onClick={() => props.onRemoveExternal(idx)}>移除</button>
              </div>
            ))}
          </div>

          <div className="skl-preflight-actions skl-wrap">
            <button
              type="button"
              className="skl-btn skl-btn-primary skl-btn-lg"
              onClick={props.onRunPreflight}
              disabled={props.preflightLoading || props.packageIds.length === 0}
              data-testid="skill-preflight-btn"
            >
              {props.preflightLoading ? '预检与报价中…' : '一键预检并报价'}
            </button>
            <button
              type="button"
              className="skl-btn skl-btn-ghost"
              onClick={props.onSaveBlueprint}
              disabled={props.saving}
            >
              {props.saving ? '保存中…' : '保存当前编排为蓝图'}
            </button>
            <button
              type="button"
              className="skl-btn skl-btn-accent-outline"
              onClick={props.onAskAssistant}
              disabled={!props.canAskAssistant}
              title={props.canAskAssistant ? '把预检结果与报价交给助手生成确认卡' : '当前未接入助手入口'}
            >
              交给助手确认执行
            </button>
          </div>
          {props.packageIds.length === 0 ? <p className="skl-note">当前画布没有可预检的 Skill 包，请先到「DAG 编排」添加节点。</p> : null}
          {props.preflightError ? <div className="skl-inline-error" role="alert">{props.preflightError}</div> : null}
        </div>
      </div>

      {pf ? (
        <section className={'skl-panel skl-pf-result ' + (pf.ready ? 'is-ready' : 'is-blocked')} data-testid="skill-preflight-result">
          <div className="skl-panel-head skl-wrap">
            <b>预检结果</b>
            <span className={'skl-badge ' + (pf.ready ? 'skl-badge-ok' : 'skl-badge-danger')}>{pf.ready ? '就绪可报价' : '尚未就绪'}</span>
            {plan ? (
              <span className="skl-muted skl-small">
                编译节点 {plan.nodeCount ?? (plan.nodes ? plan.nodes.length : 0)} 个 · 版本 {plan.version || '—'}
              </span>
            ) : null}
            <span className="skl-ml-auto skl-muted skl-small">
              有效期至 {formatTime(pf.expiresAt)}
            </span>
          </div>
          <div className="skl-pf-body">
            <div className="skl-pf-total-row">
              <div>
                <div className="skl-muted skl-small">总报价（冻结报价）</div>
                <div className="skl-pf-total" data-testid="skill-preflight-total">{formatYuan(pf.totalMinor, 2)}</div>
                <div className="skl-muted skl-small">币种 {pf.currency} · 预检与报价不会扣费，仅在确认报价后才预占预算</div>
              </div>
              {pf.quote ? (
                <div className="skl-pf-quote-meta">
                  <span className="skl-badge skl-badge-muted">报价状态 {pf.quote.status}</span>
                  <span className="skl-muted skl-small">上限预留 {formatYuan(pf.quote.reserveCeiling)}</span>
                  <button type="button" className="skl-btn skl-btn-primary" onClick={props.onGoExecution}>
                    前往确认执行 →
                  </button>
                </div>
              ) : null}
            </div>

            {pf.quote && pf.quote.items.length > 0 ? (
              <div className="skl-table-wrap">
                <table className="skl-table">
                  <thead>
                    <tr>
                      <th>操作</th>
                      <th>模型</th>
                      <th>数量</th>
                      <th>单价</th>
                      <th>小计</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pf.quote.items.map((it) => (
                      <tr key={it.id}>
                        <td>{it.operation}{it.outputSlot ? ' · ' + it.outputSlot : ''}</td>
                        <td className="skl-mono skl-small">{it.modelId ?? '—'}{it.modelVersion ? ' (' + it.modelVersion + ')' : ''}</td>
                        <td>{it.quantity}</td>
                        <td>{formatYuan(it.unitAmount)}</td>
                        <td>{formatYuan(it.amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}

            <div className="skl-pf-issues" data-testid="skill-preflight-issues">
              <div className="skl-subhead">问题与建议（{pf.issues.length}）</div>
              {pf.issues.length === 0 ? (
                <div className="skl-banner skl-banner-ok">没有阻断问题，可进入执行阶段。</div>
              ) : (
                <ul className="skl-issue-list">
                  {pf.issues.map((issue, idx) => {
                    const targets = issueTargetPackages(issue);
                    const permission = isPermissionIssue(issue);
                    return (
                      <li key={idx + '-' + issue.code} className={'skl-issue ' + (permission ? 'is-permission' : 'is-other')}>
                        <div className="skl-issue-head">
                          <span className="skl-badge skl-badge-danger skl-mono">{issue.code}</span>
                          {issue.skillPackageId ? <span className="skl-badge skl-badge-muted skl-mono">{issue.skillPackageId}</span> : null}
                          {issue.slot ? <span className="skl-badge skl-badge-warn">槽位 {issue.slot}</span> : null}
                        </div>
                        <div className="skl-issue-msg">{issue.message}</div>
                        {issue.hint ? <div className="skl-muted skl-small">{issue.hint}</div> : null}
                        {issue.remedies && issue.remedies.length > 0 ? (
                          <div className="skl-issue-remedies">
                            <span className="skl-muted skl-small">建议操作：</span>
                            {issue.remedies.map((r) => <span key={r} className="skl-tag skl-tag-soft">{r}</span>)}
                          </div>
                        ) : null}
                        <div className="skl-issue-actions skl-wrap">
                          {permission && targets.length > 0 ? (
                            <button
                              type="button"
                              className="skl-btn skl-btn-primary skl-btn-xs"
                              onClick={() => props.onEnableMissing(targets[0]!)}
                            >
                              去市场启用相关 Skill
                            </button>
                          ) : null}
                          {targets.length > 0 && !permission ? (
                            targets.slice(0, 2).map((pkg) => (
                              <button
                                key={pkg}
                                type="button"
                                className="skl-btn skl-btn-ghost skl-btn-xs"
                                onClick={() => props.onAddProvider(pkg)}
                              >
                                一键补上依赖：{pkg}
                              </button>
                            ))
                          ) : null}
                          {issue.nodeKey ? (
                            <button type="button" className="skl-btn skl-btn-ghost skl-btn-xs" onClick={() => props.onFocusNode(issue.nodeKey ?? '')}>
                              检查节点参数：{issue.nodeKey}
                            </button>
                          ) : null}
                          {issue.slot ? (
                            <button type="button" className="skl-btn skl-btn-ghost skl-btn-xs" onClick={props.onAddExternal}>
                              ＋ 添加外部输入槽位
                            </button>
                          ) : null}
                          {issue.code === 'EMPTY_SELECTION' ? (
                            <button type="button" className="skl-btn skl-btn-ghost skl-btn-xs" onClick={props.onOpenMarket}>
                              去 Skill 市场添加
                            </button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </section>
      ) : (
        <div className="skl-empty skl-panel">
          尚未执行预检。点击上方「一键预检并报价」会编译当前编排、检查输入/权限/路由并生成冻结报价（不会扣费）。
        </div>
      )}
    </div>
  );
}


// ---------------- Execution & Failure Recovery View ----------------

interface ExecutionViewProps {
  preflight: SkillStudioPreflight | null;
  preflightReady: boolean;
  quoteId: string | null;
  batch: BatchProgress | null;
  batchPolling: boolean;
  pollAttempts: number;
  pollStoppedReason: string | null;
  confirmBusy: boolean;
  cancelBusy: boolean;
  retryBusy: boolean;
  execError: string | null;
  recoveryHint: string;
  onConfirmExecute: () => void;
  onRetryFailed: () => void;
  onCancelRemaining: () => void;
  onRePreflight: () => void;
  onGoPreflight: () => void;
  failureRecovery: Array<{ code: string; label: string; action: string }>;
}

function ExecutionView(props: ExecutionViewProps): JSX.Element {
  const batch = props.batch;
  const total = batch?.total ?? 0;
  const produced = batch?.produced ?? 0;
  const failed = batch?.failed ?? 0;
  const blocked = batch?.blocked ?? 0;
  const cancelled = batch?.cancelled ?? 0;
  const pending = batch?.pending ?? 0;
  const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((produced / total) * 100))) : 0;
  const active = batch !== null && !TERMINAL_BATCH_STATUS.has(batch.status);
  const hasFailure = batch !== null && (failed > 0 || blocked > 0 || cancelled > 0 || batch.status === 'failed' || batch.status === 'partial');
  const canConfirm = props.preflightReady && props.quoteId !== null && batch === null;

  return (
    <div className="skl-execution">
      <div className="skl-panel">
        <div className="skl-panel-head skl-wrap">
          <b>执行与失败恢复</b>
          <span className="skl-badge skl-badge-warn">付费批次始终先报价确认，不会在未确认时扣费</span>
        </div>
        <div className="skl-panel-body">
          {props.preflight === null ? (
            <div className="skl-empty-inline">
              还没有预检结果。请先在「预检报价」执行一键预检并报价，再确认执行。
              <div className="skl-btn-group" style={{ marginTop: 8 }}>
                <button type="button" className="skl-btn skl-btn-primary skl-btn-sm" onClick={props.onGoPreflight}>前往预检报价</button>
              </div>
            </div>
          ) : (
            <>
              <div className="skl-exec-preflight skl-wrap">
                <span className={'skl-badge ' + (props.preflightReady ? 'skl-badge-ok' : 'skl-badge-danger')}>
                  {props.preflightReady ? '预检就绪' : '预检未就绪'}
                </span>
                <span className="skl-muted">冻结报价总额</span>
                <b className="skl-exec-amount">{formatYuan(props.preflight.totalMinor)}</b>
                <span className="skl-muted skl-small">报价 {props.quoteId ? props.quoteId.slice(0, 8) : '—'} · 有效至 {formatTime(props.preflight.expiresAt)}</span>
              </div>
              {!props.preflightReady ? (
                <p className="skl-note">当前预检未就绪（存在未解决问题或尚未生成报价），不会显示确认执行。请回到「预检报价」修复问题后重新预检。</p>
              ) : null}
              <div className="skl-exec-actions skl-wrap">
                <button
                  type="button"
                  className="skl-btn skl-btn-primary skl-btn-lg"
                  disabled={!canConfirm || props.confirmBusy}
                  onClick={props.onConfirmExecute}
                  data-testid="skill-execute-btn"
                >
                  {props.confirmBusy ? '确认并派发中…' : '确认报价并执行'}
                </button>
                <button
                  type="button"
                  className="skl-btn skl-btn-ghost"
                  disabled={props.preflightReady || props.confirmBusy}
                  onClick={props.onRePreflight}
                >
                  重新预检报价
                </button>
                {batch === null ? null : (
                  <button type="button" className="skl-btn skl-btn-ghost" onClick={props.onRePreflight}>
                    重新预检当前范围
                  </button>
                )}
              </div>
              <p className="skl-muted skl-small">
                确认后会先按冻结报价占用预算（幂等键 skl-报价ID-时间戳），随后派发批次并每 2 秒轮询进度；确认前不会发生任何扣费。
              </p>
              {props.execError ? <div className="skl-inline-error" role="alert">{props.execError}</div> : null}
            </>
          )}
        </div>
      </div>

      {batch !== null ? (
        <section className="skl-panel skl-batch" data-testid="skill-batch-progress">
          <div className="skl-panel-head skl-wrap">
            <b>批次进度</b>
            <span className={'skl-badge ' + (batch.status === 'completed' ? 'skl-badge-ok' : TERMINAL_BATCH_STATUS.has(batch.status) ? 'skl-badge-warn' : 'skl-badge-info')}>
              {BATCH_STATUS_LABELS[batch.status] ?? batch.status}
            </span>
            <span className="skl-muted skl-small skl-mono">批次 {batch.batchId.slice(0, 8)}</span>
            {props.batchPolling ? <span className="skl-muted skl-small">轮询中…（第 {props.pollAttempts} 次）</span> : null}
            {active && !props.batchPolling ? <span className="skl-muted skl-small">已停止轮询</span> : null}
          </div>
          <div className="skl-panel-body">
            <div className="skl-progress" aria-label={'完成 ' + pct + '%'}>
              <div className="skl-progress-bar"><span style={{ width: pct + '%' }} /></div>
              <span className="skl-muted skl-small">{produced}/{total} 已产出 · 失败 {failed} · 阻断 {blocked} · 取消 {cancelled} · 待执行 {pending}</span>
            </div>
            {props.pollStoppedReason ? <div className="skl-banner skl-banner-warn">{props.pollStoppedReason}</div> : null}

            <div className="skl-node-states">
              {batch.nodes.map((node) => (
                <div key={node.nodeKey} className={'skl-node-state is-' + node.state}>
                  <span className={'skl-dot is-' + node.state} aria-hidden="true" />
                  <div className="skl-node-state-main">
                    <b className="skl-mono skl-small">{node.skillPackageId}</b>
                    <small className="skl-muted">
                      {node.shotId ? '镜头 ' + node.shotId.slice(0, 8) : '共享节点'} · {node.outputSlot}#{node.outputIndex}
                      {node.dependsOn.length > 0 ? ' · 依赖 ' + node.dependsOn.length + ' 项' : ''}
                    </small>
                    {node.errorCode ? <small className="skl-err-text">{node.errorCode}</small> : null}
                    {node.blockedReason ? <small className="skl-err-text">{node.blockedReason}</small> : null}
                  </div>
                  <span className={'skl-badge skl-badge-xs skl-state-' + node.state}>
                    {NODE_STATE_TEXT[node.state] ?? node.state}
                  </span>
                </div>
              ))}
            </div>

            <div className="skl-recovery-bar">
              <div className="skl-subhead">失败恢复</div>
              <p className="skl-muted skl-small">
                {hasFailure
                  ? '存在失败/阻断节点。可仅重试失败部分：重新预检询价后，仅对失败节点重新提交，成功节点结果保留且不重复计费；也可取消剩余未提交节点。已提交给供应商的节点无法撤回，也不承诺退款。'
                  : active
                    ? '批次仍在执行。取消只会停止尚未提交的节点并释放对应预算预留。'
                    : '批次已结束。若需补跑失败节点，可重新预检报价后仅重试失败部分。'}
              </p>
              <div className="skl-btn-group skl-wrap">
                <button
                  type="button"
                  className="skl-btn skl-btn-primary skl-btn-sm"
                  disabled={props.retryBusy || props.confirmBusy}
                  onClick={props.onRetryFailed}
                >
                  {props.retryBusy ? '重新预检中…' : '仅重试失败部分（重新预检报价）'}
                </button>
                <button
                  type="button"
                  className="skl-btn skl-btn-danger-ghost skl-btn-sm"
                  disabled={!active || props.cancelBusy}
                  onClick={props.onCancelRemaining}
                >
                  {props.cancelBusy ? '取消中…' : '取消剩余批次'}
                </button>
              </div>
              {props.recoveryHint ? <p className="skl-note">{props.recoveryHint}</p> : null}
              {props.failureRecovery.length > 0 ? (
                <ul className="skl-recovery-list">
                  {props.failureRecovery.map((r) => (
                    <li key={r.code}><b>{r.label}</b><span className="skl-muted skl-small">：{r.action}</span></li>
                  ))}
                </ul>
              ) : null}
            </div>
          </div>
        </section>
      ) : null}
    </div>
  );
}

// ---------------- Main Panel ----------------

const EMPTY_STATE: SkillStudioState = {
  categories: SKILL_CATEGORY_DEFS,
  coreSkill: {
    key: 'visual-asset-prep',
    title: '视觉资产前期制作',
    description: '自动分析需要提前准备的视觉资产：先做剧本分析，再按项目类型决定准备深度。',
    defaultEnabled: true,
    branches: [],
    depthByTemplate: {},
  },
  items: [],
  blueprints: [],
  presets: [],
  builtinPresets: [],
  failureRecovery: [],
};

export function SkillStudioPanel({ projectId, onOpenAssistant }: SkillStudioPanelProps): JSX.Element {
  const [tab, setTab] = useState<StudioTab>('market');
  const [studio, setStudio] = useState<SkillStudioState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // market state
  const [busyPackage, setBusyPackage] = useState<string | null>(null);
  const [expandedPerms, setExpandedPerms] = useState<Record<string, boolean>>({});
  const [selectedVersions, setSelectedVersions] = useState<Record<string, string>>({});
  const [showTree, setShowTree] = useState(false);
  const [marketNotice, setMarketNotice] = useState<string | null>(null);

  // DAG state
  const [nodes, setNodes] = useState<BlueprintNode[]>([]);
  const [edges, setEdges] = useState<BlueprintEdge[]>([]);
  const [blueprintName, setBlueprintName] = useState('');
  const [blueprintCategory, setBlueprintCategory] = useState('workflow');
  const [blueprintDesc, setBlueprintDesc] = useState('');
  const [selectedBlueprintId, setSelectedBlueprintId] = useState('');
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [linkSource, setLinkSource] = useState('');
  const [linkTarget, setLinkTarget] = useState('');
  const [linkSlot, setLinkSlot] = useState('');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [paramDrafts, setParamDrafts] = useState<Record<string, string>>({});
  const [paramErrors, setParamErrors] = useState<Record<string, string>>({});
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [dagNotice, setDagNotice] = useState<string | null>(null);

  // preflight state
  const [shots, setShots] = useState<Shot[]>([]);
  const [selectedShotIds, setSelectedShotIds] = useState<string[]>([]);
  const [shotFilter, setShotFilter] = useState('');
  const [externalEntries, setExternalEntries] = useState<Array<{ key: string; value: string }>>([{ key: 'brief', value: '' }]);
  const [preflight, setPreflight] = useState<SkillStudioPreflight | null>(null);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [highlightedNodeIds, setHighlightedNodeIds] = useState<string[]>([]);

  // execution state
  const [batch, setBatch] = useState<BatchProgress | null>(null);
  const [batchPolling, setBatchPolling] = useState(false);
  const [pollAttempts, setPollAttempts] = useState(0);
  const [pollStoppedReason, setPollStoppedReason] = useState<string | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [retryBusy, setRetryBusy] = useState(false);
  const [execError, setExecError] = useState<string | null>(null);
  const [recoveryHint, setRecoveryHint] = useState('');

  const aliveRef = useRef(true);
  const pollTimerRef = useRef<number | null>(null);
  const pollCancelRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      pollCancelRef.current = true;
      if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current);
    };
  }, []);

  const loadStudio = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const state = await studio17Api.skillStudio(projectId);
      if (!aliveRef.current) return;
      setStudio(state);
    } catch (cause) {
      if (!aliveRef.current) return;
      setLoadError(errorMessage(cause, '读取 Skill Studio 失败'));
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => { void loadStudio(); }, [loadStudio]);

  useEffect(() => {
    let active = true;
    setBatch(null);
    setPollStoppedReason(null);
    setPreflight(null);
    setExecError(null);
    setSelectedBlueprintId('');
    setNodes([]);
    setEdges([]);
    setBlueprintName('');
    setSelectedNodeId(null);
    setParamDrafts({});
    setParamErrors({});
    setDirty(false);
    setExternalEntries([{ key: 'brief', value: '' }]);
    setSelectedShotIds([]);
    setHighlightedNodeIds([]);
    setRecoveryHint('');
    api.shots(projectId)
      .then((res) => { if (active) setShots(res.shots); })
      .catch(() => { if (active) setShots([]); });
    return () => { active = false; };
  }, [projectId]);

  const items = studio?.items ?? EMPTY_STATE.items;
  const categories = studio?.categories && studio.categories.length > 0 ? studio.categories : SKILL_CATEGORY_DEFS;
  const coreSkill = studio?.coreSkill;
  const blueprints = studio?.blueprints ?? [];
  const builtinPresets = studio?.builtinPresets ?? [];
  const failureRecovery = studio?.failureRecovery ?? [];

  const graphErrors = useMemo(() => validateBlueprintGraph(nodes, edges), [nodes, edges]);
  const orphanIds = useMemo(() => {
    if (nodes.length <= 1) return [];
    const linked = new Set<string>();
    for (const e of edges) { linked.add(e.from); linked.add(e.to); }
    return nodes.filter((n) => !linked.has(n.id)).map((n) => n.id);
  }, [nodes, edges]);
  const packageIds = useMemo(() => graphPackageIds(nodes), [nodes]);
  const currentBlueprintId = useMemo(() => (selectedBlueprintId && !dirty ? selectedBlueprintId : ''), [selectedBlueprintId, dirty]);
  const quoteId = preflight?.quote?.id ?? null;
  const preflightReady = preflight !== null && preflight.ready === true && preflight.quote !== null;

  const coreResolvedIds = useMemo(() => corePackageIds(items, undefined), [items]);

  const updateGraph = useCallback((nextNodes: BlueprintNode[], nextEdges: BlueprintEdge[]) => {
    setNodes(nextNodes);
    setEdges(nextEdges);
    setDirty(true);
  }, []);

  function addNodeByPackage(packageId: string, opts?: { title?: string; silent?: boolean }): string {
    const item = items.find((i) => i.packageId === packageId);
    const id = nextNodeId();
    const node: BlueprintNode = {
      id,
      packageId,
      title: opts?.title ?? item?.title ?? packageId,
      retryMode: 'retry_failed_only',
    };
    setNodes((prev) => [...prev, node]);
    setDirty(true);
    if (!opts?.silent) setDagNotice('已添加节点：' + (item?.title ?? packageId) + '（' + id + '）');
    return id;
  }

  function addChain(packageIdsToAdd: string[], name: string): void {
    const existing = new Set(nodes.map((n) => n.packageId));
    const toAdd = packageIdsToAdd.filter((id) => !existing.has(id));
    const skipped = packageIdsToAdd.length - toAdd.length;
    const created: BlueprintNode[] = [];
    for (const pkg of toAdd) {
      const item = items.find((i) => i.packageId === pkg);
      created.push({
        id: nextNodeId(),
        packageId: pkg,
        title: item?.title ?? pkg,
        retryMode: 'retry_failed_only',
      });
    }
    if (created.length === 0) {
      setDagNotice(skipped > 0 ? '画布已包含「' + name + '」的全部 Skill，未重复添加。' : '没有可添加的 Skill（项目未列出对应包，预检时会提示）。');
      return;
    }
    // Ensure every package requested exists as a node even if not in items (so preflight reports it).
    for (const pkg of packageIdsToAdd) {
      if (existing.has(pkg)) continue;
      if (created.some((n) => n.packageId === pkg)) continue;
      created.push({ id: nextNodeId(), packageId: pkg, title: pkg, retryMode: 'retry_failed_only' });
    }
    const nextNodes = [...nodes, ...created];
    const createdByPkg = new Map(created.map((n) => [n.packageId, n.id]));
    const nextEdges = [...edges];
    for (let i = 0; i < packageIdsToAdd.length - 1; i += 1) {
      const fromId = createdByPkg.get(packageIdsToAdd[i]!) ?? nodes.find((n) => n.packageId === packageIdsToAdd[i])?.id;
      const toId = createdByPkg.get(packageIdsToAdd[i + 1]!) ?? nodes.find((n) => n.packageId === packageIdsToAdd[i + 1])?.id;
      if (!fromId || !toId || fromId === toId) continue;
      if (nextEdges.some((e) => e.from === fromId && e.to === toId)) continue;
      nextEdges.push({ from: fromId, to: toId });
    }
    updateGraph(nextNodes, nextEdges);
    setDagNotice('已按「' + name + '」添加 ' + created.length + ' 个节点并串联连线' + (skipped > 0 ? '（跳过已存在 ' + skipped + ' 个）' : '') + '。');
  }

  async function handleToggleSkill(item: SkillMarketItem, enabled: boolean): Promise<void> {
    const prev = studio;
    setBusyPackage(item.packageId);
    setMarketNotice(null);
    // optimistic update with rollback on failure
    setStudio((cur) => cur === null ? cur : {
      ...cur,
      items: cur.items.map((it) => it.packageId === item.packageId ? { ...it, enabled } : it),
    });
    try {
      const next = await studio17Api.toggleSkillSetting(projectId, item.packageId, enabled);
      if (!aliveRef.current) return;
      setStudio(next);
      setMarketNotice('已' + (enabled ? '启用' : '停用') + '「' + item.title + '」的当前项目默认勾选。');
    } catch (cause) {
      if (!aliveRef.current) return;
      setStudio(prev);
      setMarketNotice('启停「' + item.title + '」失败，已回滚为原状态：' + errorMessage(cause, '请稍后重试'));
    } finally {
      if (aliveRef.current) setBusyPackage(null);
    }
  }

  async function handleDuplicate(item: SkillMarketItem): Promise<void> {
    setBusyPackage(item.packageId);
    setMarketNotice(null);
    const copyName = item.title + ' (副本)';
    try {
      const result = await studio17Api.saveSkillBlueprint(projectId, {
        name: copyName,
        category: item.category,
        description: '基于 ' + item.packageId + ' 复制的自定义蓝图副本（原始包不变，仅保存编排模板）。',
        graph: {
          nodes: [{ id: nextNodeId(), packageId: item.packageId, title: copyName, retryMode: 'retry_failed_only' }],
          edges: [],
        },
      });
      if (!aliveRef.current) return;
      setStudio((cur) => cur === null ? cur : { ...cur, blueprints: [result.blueprint, ...cur.blueprints] });
      setMarketNotice('已复制为自定义蓝图「' + copyName + '」并保存。说明：这是独立保存的编排副本，原始 Skill 包与其权限不变；如需改包内容请走 Skill 发布流程。');
    } catch (cause) {
      if (!aliveRef.current) return;
      setMarketNotice('复制失败：' + errorMessage(cause, '保存副本蓝图失败'));
    } finally {
      if (aliveRef.current) setBusyPackage(null);
    }
  }

  function handleAskAssistant(item: SkillMarketItem): void {
    if (!onOpenAssistant) return;
    onOpenAssistant('请说明 Skill「' + item.title + '」（' + item.packageId + '）的执行权限、所需输入与团队授权流程；如果缺少权限请引导我在管理端授权，不要直接执行付费操作。');
  }

  function handleCoreOrchestrate(): void {
    addChain(coreResolvedIds, '视觉资产前期制作');
    setBlueprintName((cur) => cur.trim() || '视觉资产前期制作');
    setBlueprintCategory('visual_asset_prep');
    setBlueprintDesc('由内置核心 Skill「视觉资产前期制作」生成的默认流程图：剧本分析 → 全局视觉风格 → 角色资产 → 场景资产 → 分镜参考。');
    setTab('dag');
  }

  function handleCorePreflight(): void {
    // Sync core skill chain onto the canvas so the scope header and preflight package list agree.
    const existing = new Set(nodes.map((n) => n.packageId));
    const created: BlueprintNode[] = [];
    for (const pkg of coreResolvedIds) {
      if (existing.has(pkg)) continue;
      const item = items.find((i) => i.packageId === pkg);
      created.push({ id: nextNodeId(), packageId: pkg, title: item?.title ?? pkg, retryMode: 'retry_failed_only' });
    }
    const allChainNodes: BlueprintNode[] = [];
    for (const pkg of coreResolvedIds) {
      const ex = nodes.find((n) => n.packageId === pkg) ?? created.find((n) => n.packageId === pkg);
      if (ex && !allChainNodes.some((n) => n.id === ex.id)) allChainNodes.push(ex);
    }
    if (created.length > 0) {
      const nextNodes = [...nodes, ...created];
      const nextEdges = [...edges];
      for (let i = 0; i < allChainNodes.length - 1; i += 1) {
        const from = allChainNodes[i]!.id;
        const to = allChainNodes[i + 1]!.id;
        if (!nextEdges.some((e) => e.from === from && e.to === to)) nextEdges.push({ from, to });
      }
      updateGraph(nextNodes, nextEdges);
    }
    setSelectedBlueprintId('');
    setBlueprintName((cur) => cur.trim() || '视觉资产前期制作');
    setTab('preflight');
    void runPreflight(coreResolvedIds, '');
  }

  function handleAddToDag(packageId: string): void {
    addNodeByPackage(packageId);
    setTab('dag');
  }

  function handleSelectBlueprint(id: string): void {
    setSelectedBlueprintId(id);
    setConnectFrom(null);
    setParamDrafts({});
    setParamErrors({});
    if (!id) {
      setNodes([]); setEdges([]); setBlueprintName(''); setBlueprintCategory('workflow'); setBlueprintDesc('');
      setDirty(false); setDagNotice('已新建空白编排。');
      return;
    }
    const bp = blueprints.find((b) => b.id === id);
    if (!bp) return;
    setNodes(bp.graph.nodes.map((n) => ({ ...n })));
    setEdges(bp.graph.edges.map((e) => ({ ...e })));
    setBlueprintName(bp.name);
    setBlueprintCategory(bp.category || 'workflow');
    setBlueprintDesc(bp.description || '');
    setSelectedNodeId(bp.graph.nodes[0]?.id ?? null);
    setDirty(false);
    setDagNotice('已加载编排「' + bp.name + '」（' + bp.graph.nodes.length + ' 节点 / ' + bp.graph.edges.length + ' 连线）。');
  }

  function handleNewBlank(): void {
    setSelectedBlueprintId('');
    setNodes([]); setEdges([]); setBlueprintName(''); setBlueprintCategory('workflow'); setBlueprintDesc('');
    setSelectedNodeId(null); setConnectFrom(null); setParamDrafts({}); setParamErrors({});
    setDirty(false); setDagNotice('已新建空白编排。');
  }

  async function saveCurrentBlueprint(): Promise<string> {
    const name = blueprintName.trim() || '自定义编排';
    if (nodes.length === 0) {
      setDagNotice('编排至少需要一个节点后才能保存。');
      return '';
    }
    if (graphErrors.length > 0) {
      setDagNotice('请先修正图结构问题再保存：' + graphErrors.join('；'));
      return '';
    }
    setSaving(true);
    try {
      const result = await studio17Api.saveSkillBlueprint(projectId, {
        ...(currentBlueprintId ? { id: currentBlueprintId } : {}),
        name,
        category: blueprintCategory.trim() || 'workflow',
        description: blueprintDesc.trim(),
        graph: { nodes, edges },
      });
      if (!aliveRef.current) return '';
      setStudio((cur) => {
        if (cur === null) return cur;
        const exists = cur.blueprints.some((b) => b.id === result.blueprint.id);
        return {
          ...cur,
          blueprints: exists
            ? cur.blueprints.map((b) => (b.id === result.blueprint.id ? result.blueprint : b))
            : [result.blueprint, ...cur.blueprints],
        };
      });
      setSelectedBlueprintId(result.blueprint.id);
      setDirty(false);
      setDagNotice('编排已保存为「' + result.blueprint.name + '」' + (currentBlueprintId ? '（已更新）' : '（新建）') + '。');
      return result.blueprint.id;
    } catch (cause) {
      if (aliveRef.current) setDagNotice('保存失败：' + errorMessage(cause, '保存编排失败'));
      return '';
    } finally {
      if (aliveRef.current) setSaving(false);
    }
  }

  async function handleDeleteBlueprint(): Promise<void> {
    if (!selectedBlueprintId) return;
    setDeleting(true);
    try {
      await studio17Api.deleteSkillBlueprint(projectId, selectedBlueprintId);
      if (!aliveRef.current) return;
      setStudio((cur) => cur === null ? cur : { ...cur, blueprints: cur.blueprints.filter((b) => b.id !== selectedBlueprintId) });
      setSelectedBlueprintId('');
      setDirty(true);
      setDagNotice('已删除选中的编排蓝图，当前画布保留为草稿。');
    } catch (cause) {
      if (!aliveRef.current) return;
      setDagNotice('删除失败：' + errorMessage(cause, '删除编排失败'));
    } finally {
      if (aliveRef.current) setDeleting(false);
    }
  }

  function handleRemoveNode(id: string): void {
    const nextNodes = nodes.filter((n) => n.id !== id);
    const nextEdges = edges.filter((e) => e.from !== id && e.to !== id);
    updateGraph(nextNodes, nextEdges);
    if (selectedNodeId === id) setSelectedNodeId(null);
    if (connectFrom === id) setConnectFrom(null);
    if (linkSource === id) setLinkSource('');
    if (linkTarget === id) setLinkTarget('');
    setParamDrafts((prev) => { const out = { ...prev }; delete out[id]; return out; });
    setParamErrors((prev) => { const out = { ...prev }; delete out[id]; return out; });
  }

  function handleUpdateNode(id: string, patch: Partial<BlueprintNode>): void {
    updateGraph(
      nodes.map((n) => n.id === id ? { ...n, ...patch, id: n.id } : n),
      edges,
    );
  }

  function handleMoveNode(id: string, pos: { x: number; y: number }): void {
    updateGraph(
      nodes.map((n) => n.id === id ? { ...n, x: pos.x, y: pos.y } : n),
      edges,
    );
  }

  function handleAddEdge(from: string, to: string, slot?: string): void {
    if (!from || !to) return;
    if (from === to) {
      setDagNotice('不能把节点连接到自身。');
      return;
    }
    if (edges.some((e) => e.from === from && e.to === to)) {
      setDagNotice('这两个节点之间已存在连线。');
      setConnectFrom(null);
      return;
    }
    const nextEdges: BlueprintEdge[] = slot ? [...edges, { from, to, slot }] : [...edges, { from, to }];
    updateGraph(nodes, nextEdges);
    setConnectFrom(null);
    setLinkSource('');
    setLinkTarget('');
    setLinkSlot('');
  }

  function handleRemoveEdge(index: number): void {
    updateGraph(nodes, edges.filter((_, i) => i !== index));
  }

  function handleAutoLayout(): void {
    const layout = layoutDag(nodes, edges, 232, 122);
    updateGraph(
      nodes.map((n) => {
        const p = layout.positions[n.id];
        return p ? { ...n, x: p.x, y: p.y } : n;
      }),
      edges,
    );
    setDagNotice('已按拓扑分层自动对齐节点位置。');
  }

  function handleParamDraftChange(id: string, value: string): void {
    setParamDrafts((prev) => ({ ...prev, [id]: value }));
  }

  function handleApplyParamJson(id: string): void {
    const raw = paramDrafts[id];
    if (raw === undefined) {
      setParamErrors((prev) => ({ ...prev, [id]: '请先在文本框中输入 JSON。' }));
      return;
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      updateGraph(nodes.map((n) => n.id === id ? { ...n, params: undefined } : n), edges);
      setParamErrors((prev) => ({ ...prev, [id]: '' }));
      setDagNotice('已清空节点 ' + id + ' 的参数。');
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (cause) {
      setParamErrors((prev) => ({ ...prev, [id]: 'JSON 解析失败：' + errorMessage(cause, '格式错误') }));
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setParamErrors((prev) => ({ ...prev, [id]: '参数必须是 JSON 对象，例如 {"prompt":"..."}。' }));
      return;
    }
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== 'string') {
        setParamErrors((prev) => ({ ...prev, [id]: '参数 ' + k + ' 的值必须是字符串（当前为 ' + typeof v + '）。' }));
        return;
      }
      clean[k] = v;
    }
    updateGraph(nodes.map((n) => n.id === id ? { ...n, params: Object.keys(clean).length > 0 ? clean : undefined } : n), edges);
    setParamErrors((prev) => ({ ...prev, [id]: '' }));
    setDagNotice('节点 ' + id + ' 参数已校验并应用（' + Object.keys(clean).length + ' 项）。');
  }

  function handleTogglePerms(packageId: string): void {
    setExpandedPerms((prev) => ({ ...prev, [packageId]: !prev[packageId] }));
  }

  function handleVersionChange(packageId: string, version: string): void {
    setSelectedVersions((prev) => ({ ...prev, [packageId]: version }));
    setMarketNotice('已为「' + packageId + '」选择版本 ' + version + '（版本偏好仅用于对照；预检报价会按当前可用版本冻结）。');
  }

  function updateExternalEntry(index: number, patch: { key?: string; value?: string }): void {
    setExternalEntries((prev) => prev.map((e, i) => i === index ? { ...e, ...patch } : e));
  }

  function removeExternalEntry(index: number): void {
    setExternalEntries((prev) => prev.filter((_, i) => i !== index));
  }

  function addExternalEntry(): void {
    setExternalEntries((prev) => [...prev, { key: '', value: '' }]);
  }

  function fillExternalSample(): void {
    setExternalEntries((prev) => {
      const has = prev.some((e) => e.key.trim() === 'brief');
      if (has) return prev.map((e) => e.key.trim() === 'brief' ? { ...e, value: '整体风格偏冷色霓虹都市，角色信息与场景在已有资产中保持一致。' } : e);
      return [...prev, { key: 'brief', value: '整体风格偏冷色霓虹都市，角色信息与场景在已有资产中保持一致。' }];
    });
  }

  async function runPreflight(pkgIdsOverride?: string[], blueprintIdOverride?: string): Promise<SkillStudioPreflight | null> {
    const ids = pkgIdsOverride ?? packageIds;
    const bpId = blueprintIdOverride !== undefined ? blueprintIdOverride : currentBlueprintId;
    setPreflightLoading(true);
    setPreflightError(null);
    setExecError(null);
    const ext = cleanExternalInputs(externalEntries);
    try {
      const result = await studio17Api.preflightSkillStudio(projectId, {
        packageIds: ids,
        ...(bpId ? { blueprintId: bpId } : {}),
        ...(selectedShotIds.length > 0 ? { shotIds: selectedShotIds } : {}),
        ...(Object.keys(ext).length > 0 ? { externalInputs: ext } : {}),
      });
      if (!aliveRef.current) return null;
      setPreflight(result);
      setBatch(null);
      setPollStoppedReason(null);
      setPollAttempts(0);
      return result;
    } catch (cause) {
      if (!aliveRef.current) return null;
      setPreflight(null);
      setPreflightError('预检失败：' + errorMessage(cause, '请稍后重试'));
      return null;
    } finally {
      if (aliveRef.current) setPreflightLoading(false);
    }
  }

  async function handleRunPreflightClick(): Promise<void> {
    if (nodes.length === 0) {
      setPreflightError('当前画布没有任何节点。请先在「DAG 编排」或「Skill 市场」添加 Skill 节点。');
      return;
    }
    await runPreflight();
  }

  async function handleEnableMissing(pkg: string): Promise<void> {
    const item = items.find((i) => i.packageId === pkg);
    try {
      const next = await studio17Api.toggleSkillSetting(projectId, pkg, true);
      if (!aliveRef.current) return;
      setStudio(next);
      setPreflightError(null);
      await runPreflight();
      setMarketNotice('已启用「' + (item?.title ?? pkg) + '」并重新预检。');
    } catch (cause) {
      if (!aliveRef.current) return;
      setPreflightError('启用「' + (item?.title ?? pkg) + '」失败：' + errorMessage(cause, '该 Skill 可能未授权给当前项目，请联系管理员授权。'));
    }
  }

  function handleAddProvider(pkg: string): void {
    const exists = nodes.some((n) => n.packageId === pkg);
    let nextIds = packageIds;
    if (!exists) {
      const id = addNodeByPackage(pkg, { silent: true });
      nextIds = [...new Set([...packageIds, pkg])];
      setDagNotice('已补上依赖 Skill ' + pkg + '（节点 ' + id + '），正在重新预检。');
    } else {
      setDagNotice('画布已包含 ' + pkg + '，正在按当前画布重新预检。');
    }
    void runPreflight(nextIds, '');
  }

  function handleFocusNode(nodeKey: string): void {
    const fullKey = nodeKey;
    const byId = nodes.find((n) => n.id === fullKey);
    const byPkg = nodes.filter((n) => fullKey.startsWith(n.packageId + ':') || fullKey.includes(n.packageId));
    const target = byId ?? byPkg[0];
    if (target) {
      setSelectedNodeId(target.id);
      setHighlightedNodeIds([target.id]);
      setTab('dag');
    } else {
      setHighlightedNodeIds([]);
      setDagNotice('未在画布中找到与节点 ' + nodeKey + ' 对应的节点，可能来自共享/编译节点。');
    }
  }

  async function handleConfirmExecute(): Promise<void> {
    if (!preflight || !preflight.ready || !preflight.quote) return;
    const quote = preflight.quote;
    setConfirmBusy(true);
    setExecError(null);
    setPollStoppedReason(null);
    setRecoveryHint('');
    try {
      const idempotencyKey = 'skl-' + quote.id + '-' + Date.now();
      await api.confirm(projectId, quote.id, idempotencyKey);
      if (!aliveRef.current) return;
      const started = await api.dispatchBatch(projectId, quote.id);
      if (!aliveRef.current) return;
      setBatch(started);
      pollCancelRef.current = false;
      startPolling(started.batchId, started);
    } catch (cause) {
      if (!aliveRef.current) return;
      setExecError('确认或派发失败：' + errorMessage(cause, '请稍后重试；如已确认请重新派发'));
    } finally {
      if (aliveRef.current) setConfirmBusy(false);
    }
  }

  function startPolling(batchId: string, initial: BatchProgress): void {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    setBatchPolling(true);
    setPollAttempts(1);
    let attempts = 1;
    const tick = async (): Promise<void> => {
      if (pollCancelRef.current || !aliveRef.current) {
        setBatchPolling(false);
        return;
      }
      if (TERMINAL_BATCH_STATUS.has(initial.status) && attempts === 1) {
        setBatchPolling(false);
        return;
      }
      if (attempts >= MAX_POLL_ATTEMPTS) {
        setBatchPolling(false);
        setPollStoppedReason('已达到最大轮询次数（' + MAX_POLL_ATTEMPTS + ' 次），已停止轮询；可手动重新预检或稍后重新打开本页查看批次状态。');
        return;
      }
      try {
        const latest = await api.batch(projectId, batchId);
        if (!aliveRef.current || pollCancelRef.current) return;
        setBatch(latest);
        attempts += 1;
        setPollAttempts(attempts);
        const allTerminal = latest.nodes.length > 0 && latest.nodes.every((n) => TERMINAL_NODE_STATES.has(n.state));
        if (TERMINAL_BATCH_STATUS.has(latest.status) || allTerminal) {
          setBatchPolling(false);
          return;
        }
      } catch (cause) {
        if (!aliveRef.current) return;
        setExecError('轮询批次失败：' + errorMessage(cause, '将继续重试'));
      }
      pollTimerRef.current = window.setTimeout(() => { void tick(); }, POLL_INTERVAL_MS);
    };
    pollTimerRef.current = window.setTimeout(() => { void tick(); }, POLL_INTERVAL_MS);
  }

  async function handleCancelRemaining(): Promise<void> {
    if (!batch) return;
    setCancelBusy(true);
    setExecError(null);
    try {
      const next = await api.cancelBatch(projectId, batch.batchId, []);
      if (!aliveRef.current) return;
      setBatch(next);
      setRecoveryHint('已取消尚未提交的节点。已提交给供应商的节点无法撤回，也不承诺退款。');
    } catch (cause) {
      if (!aliveRef.current) return;
      setExecError('取消失败：' + errorMessage(cause, '请稍后重试'));
    } finally {
      if (aliveRef.current) setCancelBusy(false);
    }
  }

  async function handleRetryFailed(): Promise<void> {
    setRetryBusy(true);
    setExecError(null);
    setRecoveryHint('');
    try {
      const failedPackages = batch
        ? [...new Set(batch.nodes.filter((n) => n.state === 'failed' || n.state === 'blocked').map((n) => n.skillPackageId))]
        : [];
      const ids = failedPackages.length > 0 ? failedPackages : packageIds;
      const result = await runPreflight(ids, '');
      if (!aliveRef.current) return;
      if (result && result.ready) {
        setTab('execution');
        setRecoveryHint(
          '已仅针对失败范围（' + (failedPackages.length > 0 ? failedPackages.join('、') : '当前画布全部 Skill') + '）重新预检并生成新冻结报价。'
          + '已成功节点与结果保留、不会重复计费。请点击「确认报价并执行」提交失败部分。'
          + '说明：若上游已成功节点无需重跑，其产出会作为复用资产保留。',
        );
      } else {
        setTab('preflight');
        setRecoveryHint('失败范围的重新预检尚未就绪，请查看预检问题列表修复后重试。');
      }
    } finally {
      if (aliveRef.current) setRetryBusy(false);
    }
  }

  function handleAskAssistantForPreflight(): void {
    if (!onOpenAssistant) return;
    const pf = preflight;
    const planDigest = pf && pf.plan ? String((pf.plan as { digest?: string }).digest ?? '') : '';
    const lines = [
      '我已在 Skill Studio 完成预检，请生成确认卡供我确认，不要直接扣费或直接派发批次。',
      '项目：' + projectId,
      '预检就绪：' + (preflightReady ? '是' : '否'),
      'Skill 包：' + packageIds.join(', '),
      '蓝图：' + (currentBlueprintId || '未保存（按当前画布）'),
      'planDigest：' + (planDigest || '—'),
      'quoteId：' + (quoteId || '—'),
      '总报价：' + (pf ? formatYuan(pf.totalMinor) : '—') + '，有效期至 ' + formatTime(pf?.expiresAt),
      '请先向我展示报价与范围，只有我明确确认后才执行确认报价与派发。',
    ];
    onOpenAssistant(lines.join('\n'));
  }

  const tabs: Array<{ key: StudioTab; label: string }> = [
    { key: 'market', label: 'Skill 市场' },
    { key: 'dag', label: 'DAG 编排' },
    { key: 'preflight', label: '预检报价' },
    { key: 'execution', label: '执行与失败恢复' },
  ];

  return (
    <div className="skl-root" data-testid="skill-studio-panel">
      <header className="skl-head">
        <div className="skl-head-main">
          <h2 className="skl-title">Skill Studio <small className="skl-muted">Skill 市场 · 可视化 DAG 编排 · 预检报价 · 执行恢复</small></h2>
          <p className="skl-muted skl-small">内置包全局可用；团队包需管理员授权后进入项目。启停控制当前项目组合默认勾选，付费批次始终先报价确认，不会在未确认时扣费。</p>
        </div>
        <div className="skl-head-side">
          {preflight ? (
            <span className={'skl-badge ' + (preflightReady ? 'skl-badge-ok' : 'skl-badge-warn')}>
              当前预检：{preflightReady ? '就绪 ' + formatYuan(preflight.totalMinor) : '未就绪'}
            </span>
          ) : null}
          {onOpenAssistant ? (
            <button type="button" className="skl-btn skl-btn-ghost skl-btn-sm" onClick={handleAskAssistantForPreflight}>
              交给助手确认
            </button>
          ) : null}
        </div>
      </header>

      <div className="skl-tabs" role="tablist" aria-label="Skill Studio 视图">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            className={'skl-tab' + (tab === t.key ? ' is-active' : '')}
            onClick={() => setTab(t.key)}
            data-testid={'skill-tab-' + t.key}
          >
            {t.label}
            {t.key === 'dag' && nodes.length > 0 ? <span className="skl-tab-count">{nodes.length}</span> : null}
            {t.key === 'preflight' && preflight ? <span className={'skl-tab-dot ' + (preflightReady ? 'is-ok' : 'is-warn')} /> : null}
          </button>
        ))}
      </div>

      {loadError ? (
        <div className="skl-inline-error skl-load-error" role="alert">
          {loadError}
          <button type="button" className="skl-btn skl-btn-ghost skl-btn-xs" onClick={() => { void loadStudio(); }}>重试</button>
        </div>
      ) : null}

      {loading && studio === null ? (
        <div className="skl-empty">正在读取 Skill Studio 数据…</div>
      ) : (
        <>
          {tab === 'market' ? (
            <>
              {marketNotice ? <div className="skl-banner skl-banner-info" role="status">{marketNotice}</div> : null}
              <MarketView
                items={items}
                categories={categories}
                coreSkill={coreSkill}
                failureRecovery={failureRecovery}
                busyPackage={busyPackage}
                expandedPerms={expandedPerms}
                selectedVersions={selectedVersions}
                showTree={showTree}
                onToggleTree={() => setShowTree((v) => !v)}
                onToggleSkill={(item, enabled) => { void handleToggleSkill(item, enabled); }}
                onAddToDag={handleAddToDag}
                onDuplicate={(item) => { void handleDuplicate(item); }}
                onCoreOrchestrate={handleCoreOrchestrate}
                onCorePreflight={handleCorePreflight}
                onVersionChange={handleVersionChange}
                onTogglePerms={handleTogglePerms}
                onAskAssistant={onOpenAssistant ? handleAskAssistant : undefined}
              />
            </>
          ) : null}

          {tab === 'dag' ? (
            <DagSection
              items={items}
              blueprints={blueprints}
              nodes={nodes}
              edges={edges}
              name={blueprintName}
              selectedBlueprintId={selectedBlueprintId}
              category={blueprintCategory}
              description={blueprintDesc}
              graphErrors={graphErrors}
              orphanIds={orphanIds}
              connectFrom={connectFrom}
              linkSource={linkSource}
              linkTarget={linkTarget}
              linkSlot={linkSlot}
              selectedNodeId={selectedNodeId}
              paramDrafts={paramDrafts}
              paramErrors={paramErrors}
              highlightedNodeIds={highlightedNodeIds}
              dirty={dirty}
              saving={saving}
              deleting={deleting}
              notice={dagNotice}
              onNameChange={setBlueprintName}
              onCategoryChange={setBlueprintCategory}
              onDescriptionChange={setBlueprintDesc}
              onSelectBlueprint={handleSelectBlueprint}
              onNewBlank={handleNewBlank}
              onSave={() => { void saveCurrentBlueprint(); }}
              onDeleteBlueprint={() => { void handleDeleteBlueprint(); }}
              onAddNode={(pkg) => { addNodeByPackage(pkg); }}
              onAddCoreTemplate={handleCoreOrchestrate}
              onAddPreset={(pkgs, title) => addChain(pkgs, title)}
              onRemoveNode={handleRemoveNode}
              onUpdateNode={handleUpdateNode}
              onMoveNode={handleMoveNode}
              onAddEdge={handleAddEdge}
              onRemoveEdge={handleRemoveEdge}
              onAutoLayout={handleAutoLayout}
              onLinkSourceChange={setLinkSource}
              onLinkTargetChange={setLinkTarget}
              onLinkSlotChange={setLinkSlot}
              onStartConnect={(id) => { setConnectFrom(id); setDagNotice('连接模式：请点击目标节点，或使用下方「添加连线」下拉。'); }}
              onCancelConnect={() => setConnectFrom(null)}
              onSelectNode={(id) => setSelectedNodeId(id)}
              onParamDraftChange={handleParamDraftChange}
              onApplyParamJson={handleApplyParamJson}
              builtinPresets={builtinPresets}
              onSwitchTab={setTab}
              onRunPreflight={() => { setTab('preflight'); void handleRunPreflightClick(); }}
            />
          ) : null}

          {tab === 'preflight' ? (
            <PreflightView
              packageIds={packageIds}
              blueprintId={currentBlueprintId}
              shots={shots}
              selectedShotIds={selectedShotIds}
              shotFilter={shotFilter}
              onShotFilterChange={setShotFilter}
              onToggleShot={(shotId) => setSelectedShotIds((prev) => prev.includes(shotId) ? prev.filter((x) => x !== shotId) : [...prev, shotId])}
              onClearShots={() => setSelectedShotIds([])}
              onSelectAllShots={() => setSelectedShotIds(shots.map((s) => s.id))}
              externalEntries={externalEntries}
              onExternalChange={updateExternalEntry}
              onAddExternal={addExternalEntry}
              onRemoveExternal={removeExternalEntry}
              onFillExternalSample={fillExternalSample}
              preflight={preflight}
              preflightError={preflightError}
              preflightLoading={preflightLoading}
              onRunPreflight={() => { void handleRunPreflightClick(); }}
              onEnableMissing={(pkg) => { void handleEnableMissing(pkg); }}
              onAddProvider={handleAddProvider}
              onFocusNode={handleFocusNode}
              onOpenMarket={() => setTab('market')}
              onSaveBlueprint={() => { void saveCurrentBlueprint(); }}
              saving={saving}
              onAskAssistant={handleAskAssistantForPreflight}
              canAskAssistant={onOpenAssistant !== undefined}
              highlightedNodeIds={highlightedNodeIds}
              onGoExecution={() => setTab('execution')}
            />
          ) : null}

          {tab === 'execution' ? (
            <ExecutionView
              preflight={preflight}
              preflightReady={preflightReady}
              quoteId={quoteId}
              batch={batch}
              batchPolling={batchPolling}
              pollAttempts={pollAttempts}
              pollStoppedReason={pollStoppedReason}
              confirmBusy={confirmBusy}
              cancelBusy={cancelBusy}
              retryBusy={retryBusy}
              execError={execError}
              recoveryHint={recoveryHint}
              onConfirmExecute={() => { void handleConfirmExecute(); }}
              onRetryFailed={() => { void handleRetryFailed(); }}
              onCancelRemaining={() => { void handleCancelRemaining(); }}
              onRePreflight={() => { setTab('preflight'); void runPreflight(); }}
              onGoPreflight={() => setTab('preflight')}
              failureRecovery={failureRecovery}
            />
          ) : null}
        </>
      )}
    </div>
  );
}
