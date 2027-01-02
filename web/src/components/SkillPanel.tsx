import { useMemo, useState, type JSX } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import {
  issueViews, liveSkillSelection, normalizeOverride, overrideActive, overrideChips, presetTitle,
  remedyLabel, validateOverride,
} from '../lib/skill-panel';
import { useStudio } from '../state/store';
import type { Asset, BuiltinSkillPreset, CompileIssue, CompiledPlan, Shot, ShotOverrideInput, Skill, SkillPreset } from '../lib/types';

interface SkillPanelProps {
  projectId: string;
  skills: Skill[];
  presets: SkillPreset[];
  builtinPresets: BuiltinSkillPreset[];
  shots: Shot[];
  scopeShotIds: string[];
  scopeMode: 'project' | 'shots';
  onPrice?: (input: { packageIds: string[]; shotIds: string[] | null; shotOverrides: Record<string, ShotOverrideInput>; externalInputs: Record<string, string> }) => void;
  pricing?: boolean;
}

const ASSET_SLOT_LABEL: Record<string, string> = {
  characterSheet: '角色定稿图',
  sceneRefs: '场景参考图',
  styleGuide: '画风表',
  shotNotes: '分镜笔记',
  boardFrame: '首帧',
};

function shotLabel(shot: Pick<Shot, 'shotNo' | 'title'> | undefined, shotId: string | null): string {
  if (shotId === null) return '共享';
  if (shot === undefined) return shotId;
  return String(shot.shotNo).padStart(2, '0') + ' · ' + (shot.title || '未命名镜头');
}

/**
 * P3-12 shared Skill panel: presets, multi-select skills, per-shot overrides with mandatory
 * reasons, dependency compilation with located issues and runnable remedies, and the quote
 * trigger. Normal mode and professional mode both render this exact component and read/write the
 * same store selection, so switching modes never drops ticks, overrides or asset picks.
 */
export function SkillPanel({ projectId, skills, presets, builtinPresets, shots, scopeShotIds, scopeMode, onPrice, pricing = false }: SkillPanelProps): JSX.Element {
  const queryClient = useQueryClient();
  const selection = useStudio((state) => state.selection);
  const togglePackage = useStudio((state) => state.togglePackage);
  const setShotOverride = useStudio((state) => state.setShotOverride);
  const clearShotOverride = useStudio((state) => state.clearShotOverride);
  const setExternalInput = useStudio((state) => state.setExternalInput);
  const applyPreset = useStudio((state) => state.applyPreset);
  const resetQuote = useStudio((state) => state.resetQuote);
  const setNotice = useStudio((state) => state.setNotice);

  const [plan, setPlan] = useState<CompiledPlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [editorShot, setEditorShot] = useState<string | null>(null);
  const [draftReason, setDraftReason] = useState('');
  const [draftSkip, setDraftSkip] = useState<string[]>([]);
  const [draftDuration, setDraftDuration] = useState('');
  const [draftError, setDraftError] = useState<string | null>(null);
  const [presetName, setPresetName] = useState('');
  const [presetError, setPresetError] = useState<string | null>(null);
  const [showAllShots, setShowAllShots] = useState(false);

  const assets = useQuery({ queryKey: ['assets', projectId], queryFn: async () => api.assets(projectId) });
  const assetList: Asset[] = assets.data?.assets ?? [];

  const activeShots = useMemo(() => shots.filter((shot) => shot.status !== 'archived'), [shots]);
  const live = useMemo(
    () => liveSkillSelection({ shotIds: selection.shotIds, shotOverrides: selection.shotOverrides }, { scopeMode, scopeShotIds }, shots, selection.packageIds),
    [selection.shotIds, selection.shotOverrides, selection.packageIds, scopeMode, scopeShotIds, shots],
  );
  const effectiveShotIds = live.effectiveShotIds;
  const scopedShots = useMemo(
    () => (scopeMode === 'shots' ? activeShots.filter((shot) => live.scopeShotIds.includes(shot.id)) : activeShots),
    [activeShots, live.scopeShotIds, scopeMode],
  );
  const visibleShots = showAllShots ? scopedShots : scopedShots.slice(0, 6);
  const overrides = live.overrides;
  const activeOverrideChips = overrideChips(overrides, activeShots, skills);
  const rangeBlocked = selection.packageIds.length === 0 || live.isEmptyRange;

  const compile = useMutation({
    mutationFn: async () =>
      api.compilePlan(projectId, {
        packageIds: selection.packageIds,
        ...live.range,
        ...(Object.keys(selection.externalInputs).length > 0 ? { externalInputs: selection.externalInputs } : {}),
        ...(Object.keys(overrides).length > 0 ? { shotOverrides: overrides } : {}),
      }),
    onSuccess: (result) => {
      setPlan(result);
      setPlanError(null);
    },
    onError: (error: unknown) => {
      setPlan(null);
      setPlanError(error instanceof ApiError ? error.message : '编译失败，请稍后重试');
    },
  });

  const savePreset = useMutation({
    mutationFn: async (name: string) =>
      api.saveSkillPreset(projectId, {
        name,
        ...(selection.packageIds.length > 0 ? { packageIds: selection.packageIds } : {}),
        overrides,
      }),
    onSuccess: (result) => {
      setPresetName('');
      setPresetError(null);
      setNotice(result.merged
        ? '同名组合已有更新的版本，已保留最新版本；没有覆盖他人的修改。'
        : '组合已另存为项目预设（版本 v' + result.preset.version + '）。');
      void queryClient.invalidateQueries({ queryKey: ['skills', projectId] });
    },
    onError: (error: unknown) => {
      setPresetError(error instanceof ApiError ? error.message : '保存预设失败');
    },
  });

  function openEditor(shotId: string): void {
    const current = selection.shotOverrides[shotId];
    setEditorShot(shotId);
    setDraftReason(current?.reason ?? '');
    setDraftSkip(current?.skipPackageIds ?? []);
    setDraftDuration(current?.durationSeconds === null || current?.durationSeconds === undefined ? '' : String(current.durationSeconds));
    setDraftError(null);
  }

  function saveEditor(): void {
    if (editorShot === null) return;
    const duration = draftDuration.trim().length === 0 ? null : Number(draftDuration);
    const input: ShotOverrideInput = {
      reason: draftReason,
      skipPackageIds: draftSkip,
      durationSeconds: duration === null ? null : (Number.isInteger(duration) ? duration : Number.NaN),
    };
    const check = validateOverride(input);
    if (!check.ok) {
      setDraftError(check.message ?? '覆盖无效');
      return;
    }
    setShotOverride(editorShot, normalizeOverride(input));
    setDraftError(null);
    setEditorShot(null);
  }

  function removeOverride(shotId: string): void {
    clearShotOverride(shotId);
    if (editorShot === shotId) setEditorShot(null);
  }

  function prefillForSkip(shotId: string, packageId: string, skillTitle: string): ShotOverrideInput {
    const existing = selection.shotOverrides[shotId];
    return {
      reason: existing?.reason && existing.reason.length > 0 ? existing.reason : '本镜跳过「' + skillTitle + '」',
      skipPackageIds: [...new Set([...(existing?.skipPackageIds ?? []), packageId])].sort(),
      durationSeconds: existing?.durationSeconds ?? null,
    };
  }

  function remedyEnabled(remedy: string, issue: ReturnType<typeof issueViews>[number], raw: CompileIssue | undefined): boolean {
    switch (remedy) {
      case 'clear_shot_override':
        return issue.shotId !== null && overrideActive(selection.shotOverrides[issue.shotId]);
      case 'skip_dependent':
        return issue.shotId !== null && issue.skillPackageId !== null
          && !(selection.shotOverrides[issue.shotId]?.skipPackageIds ?? []).includes(issue.skillPackageId);
      case 'add_prerequisite_skill':
        return (raw?.providers ?? []).some((p) => !selection.packageIds.includes(p.packageId));
      case 'drop_one_skill':
        return issue.skillPackageId !== null && selection.packageIds.includes(issue.skillPackageId);
      default:
        return false;
    }
  }

  function runRemedy(remedy: string, issue: ReturnType<typeof issueViews>[number], raw: CompileIssue | undefined): void {
    if (!remedyEnabled(remedy, issue, raw)) return;
    if (remedy === 'clear_shot_override' && issue.shotId !== null) {
      removeOverride(issue.shotId);
    } else if (remedy === 'skip_dependent' && issue.shotId !== null && issue.skillPackageId !== null) {
      setShotOverride(issue.shotId, prefillForSkip(issue.shotId, issue.skillPackageId, issue.skillTitle));
    } else if (remedy === 'add_prerequisite_skill') {
      const provider = (raw?.providers ?? []).find((p) => !selection.packageIds.includes(p.packageId));
      if (provider !== undefined) togglePackage(provider.packageId);
    } else if (remedy === 'drop_one_skill' && issue.skillPackageId !== null) {
      togglePackage(issue.skillPackageId);
    }
    setPlan(null);
  }

  return (
    <div className="skillpanel">
      <div className="picker">
        <div className="pickerhead">
          <b>预设组合</b>
          <span className="muted">{selection.presetName === null ? '未套用预设' : '当前预设：' + presetTitle(selection.presetName)}</span>
        </div>
        <div className="presetrow" role="group" aria-label="预设组合">
          {builtinPresets.map((preset) => {
            const active = selection.presetName === preset.name
              && preset.packageIds.length === selection.packageIds.length
              && preset.packageIds.every((id) => selection.packageIds.includes(id));
            const missing = preset.packageIds.filter((id) => !skills.some((s) => s.packageId === id));
            return (
              <button
                key={preset.name}
                type="button"
                className={'presetbtn' + (active ? ' on' : '')}
                disabled={missing.length > 0}
                title={missing.length > 0 ? '当前项目缺少：' + missing.join('、') : preset.title}
                onClick={() => { applyPreset(preset.name, preset.packageIds); setPlan(null); setEditorShot(null); }}
              >
                {preset.title}
              </button>
            );
          })}
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="presetbtn saved"
              title={'v' + preset.version + ' · ' + preset.packageIds.join('、')}
              onClick={() => { applyPreset(preset.name, preset.packageIds); setPlan(null); setEditorShot(null); }}
            >
              {preset.name} <small>v{preset.version}</small>
            </button>
          ))}
        </div>
        <div className="presetsave">
          <input
            type="text"
            value={presetName}
            maxLength={120}
            placeholder="把当前组合另存为预设名称"
            aria-label="预设名称"
            onChange={(event) => setPresetName(event.target.value)}
          />
          <button
            type="button"
            className="flat"
            disabled={presetName.trim().length === 0 || selection.packageIds.length === 0 || savePreset.isPending}
            onClick={() => savePreset.mutate(presetName.trim())}
          >
            {savePreset.isPending ? '保存中…' : '另存组合'}
          </button>
        </div>
        {presetError === null ? null : <p className="error" role="alert">{presetError}</p>}
      </div>

      <div className="picker">
        <div className="pickerhead">
          <b>1 · 选择 Skill</b>
          <span className="muted">{selection.packageIds.length} 项已选</span>
        </div>
        <ul className="skilllist">
          {skills.length === 0 ? <li className="muted">该项目暂无可用 Skill 包（需管理员授权）。</li> : null}
          {skills.map((skill) => {
            const checked = selection.packageIds.includes(skill.packageId);
            return (
              <li key={skill.packageId} className={checked ? 'skill on' : 'skill'}>
                <label>
                  <input type="checkbox" checked={checked} onChange={() => { togglePackage(skill.packageId); setPlan(null); }} />
                  <span className="title">{skill.title}</span>
                  <span className="scope">{skill.scope === 'shot' ? '逐镜计费' : '共享计费'}</span>
                </label>
                <p>{skill.description || skill.kind}</p>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="picker">
        <div className="pickerhead">
          <b>2 · 镜头范围</b>
          <span className="muted" data-testid="skill-range-summary">
            {selection.shotIds === null
              ? (scopeMode === 'shots' ? '默认：对话范围 ' : '默认：项目全部 ') + effectiveShotIds.length + ' 镜'
              : live.isEmptyRange
                ? '已选镜头均已归档或取消（0 个有效镜头，请重新选择）'
                : '已缩小到 ' + effectiveShotIds.length + ' 镜'}
          </span>
        </div>
        {scopeMode === 'shots' ? <p className="muted">本对话锁定在这 {live.scopeShotIds.length} 个有效镜头内；只能在这个范围内再缩小，不能越界。</p> : null}
        {live.archivedFiltered ? <p className="muted small" data-testid="skill-archived-filtered-note">已自动排除因合并/归档失效的旧镜头及其覆盖项，提交范围与下方展示一致（当前 {effectiveShotIds.length} 个有效镜头）。</p> : null}
        {live.isEmptyRange ? <p className="error small" role="alert" data-testid="skill-empty-range-warning">当前范围没有有效镜头，编译与报价已暂停；请勾选有效镜头或点击「取消缩小，恢复对话范围」。</p> : null}
        <ul className="shotpick">
          {visibleShots.map((shot) => (
            <li key={shot.id}>
              <label>
                <input
                  type="checkbox"
                  checked={selection.shotIds !== null && live.range.shotIds !== undefined && live.range.shotIds.includes(shot.id)}
                  onChange={() => { useStudio.getState().toggleShot(shot.id); setPlan(null); }}
                />
                <span>{String(shot.shotNo).padStart(2, '0')} · {shot.title || '未命名镜头'}</span>
              </label>
            </li>
          ))}
        </ul>
        <div className="pickerfoot">
          {scopedShots.length > 6 ? (
            <button type="button" className="link" onClick={() => setShowAllShots(!showAllShots)}>
              {showAllShots ? '只看前 6 镜' : '显示全部 ' + scopedShots.length + ' 镜'}
            </button>
          ) : null}
          <button
            type="button"
            className="link"
            onClick={() => { useStudio.getState().setSelection({ shotIds: null }); setPlan(null); resetQuote(); }}
          >
            取消缩小，恢复对话范围
          </button>
        </div>
      </div>

      <div className="picker">
        <div className="pickerhead">
          <b>3 · 按镜覆盖</b>
          <span className="muted">{activeOverrideChips.length} 镜有覆盖</span>
        </div>
        <p className="muted small">覆盖只影响单个镜头，必须写明原因；其他镜头仍沿用原组合。</p>
        {activeOverrideChips.length > 0 ? (
          <ul className="overridechips">
            {activeOverrideChips.map((chip) => (
              <li key={chip.shotId}>
                <span className="chip warn">
                  {chip.shotNo === null ? chip.title : String(chip.shotNo).padStart(2, '0') + ' 镜'}
                  {chip.skippedTitles.length > 0 ? ' · 跳过 ' + chip.skippedTitles.join('、') : ''}
                  {chip.durationSeconds !== null ? ' · 时长 ' + chip.durationSeconds + ' 秒' : ''}
                </span>
                <small className="muted">原因：{chip.reason}</small>
                <button type="button" className="link" onClick={() => openEditor(chip.shotId)}>修改</button>
                <button type="button" className="link" onClick={() => removeOverride(chip.shotId)}>清除</button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="overridepick">
          {effectiveShotIds.slice(0, 12).map((shotId) => {
            const shot = shots.find((s) => s.id === shotId);
            const active = overrideActive(selection.shotOverrides[shotId]);
            return (
              <button
                key={shotId}
                type="button"
                className={'flat' + (active ? ' on' : '')}
                onClick={() => (editorShot === shotId ? setEditorShot(null) : openEditor(shotId))}
              >
                {shotLabel(shot, shotId)}{active ? ' · 已覆盖' : ' · 覆盖…'}
              </button>
            );
          })}
        </div>
        {editorShot === null ? null : (
          <div className="overrideeditor">
            <div className="pickerhead">
              <b>{shotLabel(shots.find((s) => s.id === editorShot), editorShot)} · 覆盖规则</b>
              <button type="button" className="link" onClick={() => setEditorShot(null)}>收起</button>
            </div>
            <label className="profield">
              <span>原因（必填，最多 500 字）</span>
              <textarea value={draftReason} rows={2} maxLength={500} placeholder="例如：本镜转到蓝调时刻，不需要角色设定图" onChange={(event) => setDraftReason(event.target.value)} />
            </label>
            <fieldset className="overrideskip">
              <legend>本镜跳过哪些 Skill（不勾选则保持全选）</legend>
              {selection.packageIds.length === 0 ? <p className="muted small">先勾选 Skill 才能按镜跳过。</p> : null}
              {selection.packageIds.map((packageId) => {
                const skill = skills.find((s) => s.packageId === packageId);
                const checked = draftSkip.includes(packageId);
                return (
                  <label key={packageId}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => setDraftSkip(checked ? draftSkip.filter((id) => id !== packageId) : [...draftSkip, packageId].sort())}
                    />
                    <span>{skill?.title ?? packageId}</span>
                  </label>
                );
              })}
            </fieldset>
            <label className="profield">
              <span>视频时长（秒，1–120；留空表示不改时长）</span>
              <input type="number" min={1} max={120} step={1} value={draftDuration} placeholder="例如 8" onChange={(event) => setDraftDuration(event.target.value)} />
            </label>
            {draftError === null ? null : <p className="error" role="alert">{draftError}</p>}
            <div className="pickerfoot">
              <button type="button" className="solid" onClick={saveEditor}>保存覆盖</button>
              <button type="button" className="flat" onClick={() => removeOverride(editorShot)}>清除该镜覆盖</button>
            </div>
          </div>
        )}
      </div>

      <div className="picker">
        <div className="pickerhead">
          <b>4 · 依赖与缺口</b>
          <span className="muted">{plan === null ? '尚未编译' : plan.confirmable ? '可确认 · ' + plan.nodeCount + ' 个节点' : '有阻断项'}</span>
        </div>
        <div className="pickerfoot">
          <button type="button" className="flat" disabled={rangeBlocked || compile.isPending} onClick={() => compile.mutate()}>
            {compile.isPending ? '编译中…' : '编译依赖图'}
          </button>
          {onPrice === undefined ? null : (
            <button
              type="button"
              className="solid"
              disabled={rangeBlocked || pricing}
              onClick={() => onPrice({ packageIds: selection.packageIds, shotIds: live.pricedShotIds, shotOverrides: overrides, externalInputs: selection.externalInputs })}
            >
              {pricing ? '计算中…' : '生成报价'}
            </button>
          )}
        </div>
        {planError === null ? null : <p className="error" role="alert">{planError}</p>}
        {plan === null ? null : (
          <div className="planresult">
            <p className="muted small">
              节点 {plan.nodeCount} · 共享 {plan.shared.length} 组
              {plan.nodes.some((n) => n.overridden === true)
                ? ' · 已按镜覆盖：' + plan.nodes.filter((n) => n.overridden === true)
                  .map((n) => (n.shotNo === null ? n.title : String(n.shotNo).padStart(2, '0') + ' 镜 ' + n.title + (n.overrideReason === null ? '' : '（' + n.overrideReason + '）')))
                  .join('；')
                : ''}
            </p>
            {plan.issues.length === 0 ? <p className="muted small">没有缺口，组合可以报价。</p> : null}
            <ul className="issuelist">
              {issueViews(plan.issues, skills).map((issue, index) => {
                const raw = plan.issues[index];
                const shot = issue.shotId === null ? undefined : shots.find((s) => s.id === issue.shotId);
                return (
                  <li key={issue.code + ':' + (issue.nodeKey ?? issue.slot ?? String(index)) + ':' + String(index)} className="issue">
                    <div className="issuehead">
                      <span className="chip warn">
                        {issue.code === 'INPUT_MISSING' ? '缺输入' : issue.code === 'SKILL_CONFLICT' ? '输出冲突' : issue.code === 'SKILL_CYCLE' ? '循环依赖' : issue.code}
                      </span>
                      <b>{shotLabel(shot, issue.shotId)}{issue.slot === null ? '' : ' · ' + (ASSET_SLOT_LABEL[issue.slot] ?? issue.slot)}</b>
                    </div>
                    <p>{issue.hint}</p>
                    {issue.slot !== null && issue.code === 'INPUT_MISSING' ? (
                      <label className="remedyasset">
                        <span>选用现有资产（{ASSET_SLOT_LABEL[issue.slot] ?? issue.slot}）</span>
                        <select
                          value={selection.externalInputs[issue.slot] ?? ''}
                          onChange={(event) => { setExternalInput(issue.slot as string, event.target.value.length === 0 ? null : event.target.value); setPlan(null); }}
                        >
                          <option value="">不选用现有资产</option>
                          {assetList.map((asset) => asset.revisions.map((revision) => (
                            <option key={revision.id} value={revision.id}>
                              {asset.name} · 修订 {revision.revisionNo}{revision.label ? ' · ' + revision.label : ''}
                            </option>
                          )))}
                        </select>
                      </label>
                    ) : null}
                    <div className="remedyrow">
                      {issue.remedies.filter((remedy) => remedy !== 'select_existing_asset').map((remedy) => {
                        const provider = remedy === 'add_prerequisite_skill'
                          ? (raw?.providers ?? []).find((p) => !selection.packageIds.includes(p.packageId))
                          : undefined;
                        const label = remedy === 'add_prerequisite_skill' && provider !== undefined
                          ? '加入前置 Skill：' + provider.title
                          : remedyLabel(remedy);
                        return (
                          <button
                            key={remedy}
                            type="button"
                            className="flat"
                            disabled={!remedyEnabled(remedy, issue, raw)}
                            title={remedy}
                            onClick={() => runRemedy(remedy, issue, raw)}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                    {issue.providers.length > 0 ? (
                      <p className="muted small">可补齐槽位的可见 Skill：{issue.providers.map((p) => p.title).join('、')}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

