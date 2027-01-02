import { useEffect, useMemo, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { money, shortTime } from '../lib/format';
import { MediaThumb } from './MediaThumb';
import {
  affectedShotIds, batchStateText, effectiveLock, impactSummary, lockActionLabel, lockRefusalMessage, nodeKeyLabel,
  planSummary, repairActionLabel, selectableNodeKeys, shotBindingLabel, slotLabel, versionLabel,
} from '../lib/continuity';
import { useStudio } from '../state/store';
import { ContinuityQcPanel } from './ContinuityQcPanel';
import type { Asset, ContinuitySettingCard, ImpactPreview, RepairPlan } from '../lib/types';

/**
 * Continuity workspace (task P3-13): the setting card of one asset (immutable revisions with
 * lock/final flags, every bound shot with its produced board/video artifacts and cut use), the
 * downstream impact preview of a chosen look (bound shots vs. empty shots that stay unchanged,
 * affected cut revisions), the append-only lock ledger, partial repair plans (redo only the
 * ticked nodes, reuse the rest) and the artifact version history per node.
 */
const KIND_LABEL: Record<string, string> = { character: '角色', costume: '服装', scene: '场景', prop: '道具' };

function errText(error: unknown): string {
  if (error instanceof ApiError) {
    const locked = lockRefusalMessage(error.detailCode);
    if (locked !== null) return locked;
    if (error.detailCode === 'REPAIR_SELECTION_EMPTY') return '至少勾选一个要重做的节点';
    if (error.detailCode === 'REPAIR_NODE_NOT_AFFECTED') return '勾选的节点不在本次改动的影响范围内';
    if (error.detailCode === 'REPAIR_BASE_MISSING') return '该改动还没有已派发的批次，先完成一次生成';
    if (error.detailCode === 'REPAIR_QUOTE_MISMATCH') return '基准报价与批次不一致，请刷新后重试';
    if (error.detailCode === 'REPAIR_SOURCE_ARTIFACT_MISSING') return '缺少沿用的上游产物，无法创建返修报价';
    if (error.detailCode === 'QUOTE_ALREADY_CONFIRMED' || error.detailCode === 'QUOTE_NOT_OPEN') return '该返修报价已确认或已失效，刷新后查看批次进度';
    return error.message;
  }
  return '请求失败，请稍后重试';
}

export function ContinuityPanel({ projectId }: { projectId: string }): JSX.Element {
  const queryClient = useQueryClient();
  const notice = useStudio((state) => state.notice);
  const setNotice = useStudio((state) => state.setNotice);
  const assets = useQuery({ queryKey: ['assets', projectId], queryFn: async () => api.assets(projectId) });
  const assetList: Asset[] = assets.data?.assets ?? [];
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);
  const [previewRevisionId, setPreviewRevisionId] = useState<string | null>(null);
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [versionsNodeKey, setVersionsNodeKey] = useState<string | null>(null);
  const [repairBusy, setRepairBusy] = useState<string | null>(null);

  const selected = assetList.find((asset) => asset.id === selectedAssetId) ?? assetList[0];

  useEffect(() => {
    if (selectedAssetId !== null && assetList.some((asset) => asset.id === selectedAssetId)) return;
    if (assetList[0] !== undefined) setSelectedAssetId(assetList[0].id);
  }, [assetList, selectedAssetId]);

  useEffect(() => {
    setPreviewRevisionId(null);
    setTicked({});
    setVersionsNodeKey(null);
  }, [selectedAssetId]);

  const card = useQuery({
    queryKey: ['setting-card', projectId, selected?.id],
    queryFn: async () => api.settingCard(projectId, selected!.id),
    enabled: selected !== undefined,
  });
  const locks = useQuery({
    queryKey: ['asset-locks', projectId, selected?.id],
    queryFn: async () => api.assetLocks(projectId, selected!.id),
    enabled: selected !== undefined,
  });
  const cardData: ContinuitySettingCard | undefined = card.data;
  const effectiveRevisionId = previewRevisionId ?? cardData?.revisions[cardData.revisions.length - 1]?.revisionId ?? undefined;
  const impact = useQuery({
    queryKey: ['asset-impact', projectId, selected?.id, effectiveRevisionId],
    queryFn: async () => api.assetImpact(projectId, selected!.id, effectiveRevisionId),
    enabled: selected !== undefined && effectiveRevisionId !== undefined,
  });
  const plans = useQuery({ queryKey: ['repair-plans', projectId], queryFn: async () => api.repairPlans(projectId) });
  const versions = useQuery({
    queryKey: ['artifact-versions', projectId, versionsNodeKey],
    queryFn: async () => api.artifactVersions(projectId, versionsNodeKey === null ? {} : { nodeKey: versionsNodeKey }),
  });
  const versionsAll = useQuery({
    queryKey: ['artifact-versions', projectId, null],
    queryFn: async () => api.artifactVersions(projectId, {}),
  });
  const batches = useQuery({
    queryKey: ['batches', projectId],
    queryFn: async () => api.batches(projectId),
    refetchInterval: (query) => (query.state.data?.batches ?? []).some((b) => !['completed', 'partial', 'failed', 'cancelled'].includes(b.status)) ? 3000 : false,
  });
  const fileByArtifact = useMemo(() => {
    const map = new Map<string, string>();
    for (const version of versionsAll.data?.versions ?? []) if (version.fileId !== null) map.set(version.artifactId, version.fileId);
    return map;
  }, [versionsAll.data]);
  const batchByQuote = useMemo(() => {
    const map = new Map<string, { batchId: string; status: string; produced: number; total: number; failed: number }>();
    for (const batch of batches.data?.batches ?? []) map.set(batch.quoteId, batch);
    return map;
  }, [batches.data]);

  const preview: ImpactPreview | undefined = impact.data;
  const lockState = cardData === undefined ? { locked: false, label: '未锁定' } : effectiveLock(cardData);
  const candidateKeys = useMemo(() => (preview === undefined ? [] : selectableNodeKeys(preview)), [preview]);
  const tickedKeys = candidateKeys.filter((key) => ticked[key] === true);
  const affected = preview === undefined ? new Set<string>() : new Set(affectedShotIds(preview));

  async function refresh(): Promise<void> {
    if (selected === undefined) return;
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['setting-card', projectId, selected.id] }),
      queryClient.invalidateQueries({ queryKey: ['asset-locks', projectId, selected.id] }),
      queryClient.invalidateQueries({ queryKey: ['asset-impact', projectId, selected.id] }),
      queryClient.invalidateQueries({ queryKey: ['repair-plans', projectId] }),
    ]);
  }

  async function lock(revisionId: string): Promise<void> {
    if (selected === undefined) return;
    setBusy('lock:' + revisionId);
    setError(null);
    try {
      const trimmed = reason.trim();
      const record = await api.lockAsset(projectId, selected.id, {
        revisionId, ...(trimmed.length === 0 ? {} : { reason: trimmed }),
      });
      setNotice(selected.name + ' 已锁定到 v' + (cardData?.revisions.find((rev) => rev.revisionId === record.assetRevisionId)?.revisionNo ?? '?') + '（第 ' + record.sequence + ' 次记录）');
      setReason('');
      await refresh();
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(null);
    }
  }

  async function unlock(): Promise<void> {
    if (selected === undefined) return;
    setBusy('unlock');
    setError(null);
    try {
      const trimmed = reason.trim();
      const record = await api.unlockAsset(projectId, selected.id, trimmed.length === 0 ? {} : { reason: trimmed });
      setNotice(selected.name + ' 已解锁（第 ' + record.sequence + ' 次记录，锁定历史保留）');
      setReason('');
      await refresh();
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(null);
    }
  }

  async function createRepair(): Promise<void> {
    if (selected === undefined || effectiveRevisionId === undefined) return;
    setBusy('repair');
    setError(null);
    try {
      const trimmed = reason.trim();
      const plan = await api.createRepairPlan(projectId, {
        sourceKind: 'asset_revision',
        sourceId: effectiveRevisionId,
        selectedNodeKeys: tickedKeys,
        ...(trimmed.length === 0 ? {} : { reason: trimmed }),
      });
      setNotice('返修计划已创建：' + planSummary(plan) + (plan.repairQuoteId === null ? '' : '；确认该返修报价后只重做勾选项，旧剪辑仍可回放'));
      setTicked({});
      await refresh();
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(null);
    }
  }

  /**
   * Confirms and dispatches the repair quote a plan froze (one click, same as the main quote card).
   * The idempotency key is per plan, so a retry after a failed dispatch replays the same
   * reservation instead of reserving twice; the server only runs the ticked redo nodes.
   */
  async function confirmRepair(plan: RepairPlan): Promise<void> {
    if (plan.repairQuoteId === null) return;
    setRepairBusy(plan.id);
    setError(null);
    try {
      await api.confirm(projectId, plan.repairQuoteId, 'web-repair-' + plan.id);
      const batch = await api.dispatchBatch(projectId, plan.repairQuoteId);
      setNotice('返修已确认并派发：仅重做 ' + plan.selectedNodeKeys.length + ' 项，沿用项不重复生成；批次进度可在报价卡下方查看');
      await Promise.all([
        refresh(),
        queryClient.invalidateQueries({ queryKey: ['batches', projectId] }),
        queryClient.invalidateQueries({ queryKey: ['budget', projectId] }),
      ]);
      void batch;
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setRepairBusy(null);
    }
  }

  function toggleNode(key: string): void {
    setTicked((prev) => ({ ...prev, [key]: prev[key] !== true }));
  }

  return (
    <div className="screenplay continuity">
      <header className="schead">
        <div>
          <h2>连续性 <small>设定卡 · 下游影响 · 锁定 · 局部返修 · 版本回查</small></h2>
          <p className="muted">换造型前先看影响范围：绑定了该资产的镜头才会重做，空镜保持不变；锁定到某个造型后，改绑其他造型会被拒绝；返修只重做勾选的节点，旧剪辑照常回放。</p>
        </div>
      </header>

      <ContinuityQcPanel projectId={projectId} />

      {notice === null ? null : (
        <p className="notice" role="status">
          {notice}
          <button type="button" className="link" onClick={() => setNotice(null)}>知道了</button>
        </p>
      )}
      {error === null ? null : <p className="error" role="alert">{error}</p>}

      {assets.isLoading ? (
        <p className="empty">正在读取资产…</p>
      ) : assetList.length === 0 ? (
        <p className="empty">这个项目还没有资产，先在「资产」里新建角色或场景。</p>
      ) : (
        <div className="scgrid altwo">
          <section className="sceditor" aria-label="设定卡与下游影响">
            <div className="scheadctl">
              {assetList.map((asset) => (
                <button key={asset.id} type="button" className={selected?.id === asset.id ? 'flat on' : 'flat'} onClick={() => setSelectedAssetId(asset.id)}>
                  {KIND_LABEL[asset.kind] ?? asset.kind} · {asset.name}
                </button>
              ))}
            </div>

            {cardData === undefined ? <p className="muted">正在读取设定卡…</p> : (
              <>
                <div className="scblock">
                  <header className="scblockhead">
                    <h3>设定卡 <small>{cardData.name} · {KIND_LABEL[cardData.kind] ?? cardData.kind}</small></h3>
                    <span className={lockState.locked ? 'chip ok' : 'chip neutral'}>{lockState.label}</span>
                  </header>
                  <ul className="algov">
                    {cardData.revisions.map((rev) => (
                      <li key={rev.revisionId} className={rev.isLocked ? 'on' : ''}>
                        <b>v{rev.revisionNo} {rev.label}</b>
                        <small className="muted">
                          {rev.description.length > 0 ? rev.description : '无描述'}
                          {rev.isLocked ? ' · 已锁定' : ''}{rev.isFinalized ? ' · 定稿' : ''}
                        </small>
                        <div className="arevactions">
                          <button type="button" className="flat" disabled={busy !== null || rev.isLocked} onClick={() => void lock(rev.revisionId)}>
                            {rev.isLocked ? '已锁定' : busy === 'lock:' + rev.revisionId ? '锁定中…' : '锁定到此版本'}
                          </button>
                          <button type="button" className="flat" disabled={busy !== null} onClick={() => setPreviewRevisionId(rev.revisionId)}>
                            {effectiveRevisionId === rev.revisionId ? '当前预览' : '预览换此版本的影响'}
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                  <label className="areason">
                    锁定 / 解锁 / 返修原因（可选）
                    <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="如：导演确认这一版风衣" maxLength={500} />
                  </label>
                  <div className="arevactions">
                    <button type="button" className="flat" disabled={busy !== null || !lockState.locked} onClick={() => void unlock()}>
                      {busy === 'unlock' ? '解锁中…' : '解除锁定'}
                    </button>
                  </div>
                </div>

                <div className="scblock">
                  <header className="scblockhead">
                    <h3>出场镜头 <small>{cardData.shots.length} 条绑定 · 产物 {cardData.producedArtifacts.length} 个</small></h3>
                  </header>
                  {cardData.shots.length === 0 ? (
                    <p className="muted">还没有镜头绑定到该资产的任何版本。</p>
                  ) : (
                    <ul className="scshots">
                      {cardData.shots.map((shot) => (
                        <li key={shot.shotId + ':' + shot.role}>
                          <b>{shotBindingLabel(shot)}{shot.inCut ? ' · 已入剪' : ''}{shot.isEmptyShot ? ' · 空镜' : ''}</b>
                          <small className="muted">
                            分镜图 {shot.boardArtifactIds.length} · 视频 {shot.videoArtifactIds.length}
                          </small>
                        </li>
                      ))}
                    </ul>
                  )}
                  {cardData.producedArtifacts.length > 0 ? (
                    <ul className="alhistory">
                      {cardData.producedArtifacts.map((art) => (
                        <li key={art.artifactId}>
                          <span>{slotLabel(art.outputSlot)}{art.unitIndex > 0 ? ' #' + (art.unitIndex + 1) : ''} · {art.artifactId.slice(0, 8)}</span>
                          <small className="muted">{art.adoptedRevisionId === null ? '未采纳为设定版本' : '已采纳为资产版本'}</small>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              </>
            )}
          </section>

          <section className="scside" aria-label="下游影响、返修与版本">
            <div className="scblock">
              <header className="scblockhead">
                <h3>下游影响预览 <small>{preview === undefined ? '读取中…' : preview.label}</small></h3>
              </header>
              {preview === undefined ? <p className="muted">正在计算影响范围…</p> : (
                <>
                  <p className="hint">{impactSummary(preview)}</p>
                  {preview.affectedShots.length === 0 ? (
                    <p className="muted">没有任何镜头绑定这个版本，换造型不会触发重做。</p>
                  ) : (
                    <ul className="scaffected">
                      {preview.affectedShots.map((shot) => (
                        <li key={shot.shotId + ':' + shot.role}>
                          <b>第 {shot.shotNo} 镜 {shot.title} · {shot.role}{shot.inCut ? ' · 已入剪' : ''}</b>
                          <small className="muted">分镜图 {shot.boardArtifactIds.length} · 视频 {shot.videoArtifactIds.length}</small>
                          {shot.boardArtifactIds.length === 0 && shot.videoArtifactIds.length === 0 ? null : (
                            <div className="impactthumbs" aria-label="受影响产物对比">
                              {[...shot.boardArtifactIds, ...shot.videoArtifactIds].slice(-4).map((artifactId, index) => (
                                <div key={artifactId} className="impactthumb">
                                  <MediaThumb projectId={projectId} fileId={fileByArtifact.get(artifactId) ?? null} alt={(index < shot.boardArtifactIds.length ? '分镜图' : '视频') + ' ' + artifactId.slice(0, 8)} />
                                  <small className="muted">{(index < shot.boardArtifactIds.length ? '分镜图' : '视频')} {artifactId.slice(0, 8)}</small>
                                </div>
                              ))}
                            </div>
                          )}
                          <div className="arevactions">
                            {shot.affectedNodeKeys.map((key) => (
                              <label key={key} className="tick">
                                <input type="checkbox" checked={ticked[key] === true} onChange={() => toggleNode(key)} />
                                {nodeKeyLabel(key)}
                              </label>
                            ))}
                            {shot.affectedNodeKeys.map((key) => (
                              <button key={'v:' + key} type="button" className="link" onClick={() => setVersionsNodeKey(key)}>看 {nodeKeyLabel(key)} 版本</button>
                            ))}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                  {preview.unaffectedEmptyShotIds.length > 0 ? (
                    <p className="muted small">空镜（无角色/服装绑定，不受影响）：{preview.unaffectedEmptyShotIds.length} 个</p>
                  ) : null}
                  {preview.cutRevisionIds.length > 0 ? (
                    <p className="muted small">涉及 {preview.cutRevisionIds.length} 条剪辑：已采纳的剪辑仍可回放，返修不会改动旧剪辑。</p>
                  ) : null}
                  <div className="arevactions">
                    <button type="button" className="solid" disabled={busy !== null || tickedKeys.length === 0 || effectiveRevisionId === undefined} onClick={() => void createRepair()}>
                      {busy === 'repair' ? '创建中…' : '创建返修计划（只重做勾选 ' + tickedKeys.length + ' 项）'}
                    </button>
                    {candidateKeys.length > 0 ? (
                      <button type="button" className="link" onClick={() => setTicked(Object.fromEntries(candidateKeys.map((key) => [key, true])))}>全选</button>
                    ) : null}
                  </div>
                </>
              )}
            </div>

            <div className="scblock">
              <header className="scblockhead">
                <h3>锁定记录 <small>{locks.data?.locks.length ?? 0} 条</small></h3>
              </header>
              {locks.data === undefined || locks.data.locks.length === 0 ? (
                <p className="muted">还没有锁定记录。</p>
              ) : (
                <ul className="alhistory">
                  {locks.data.locks.map((row, index) => (
                    <li key={row.id} className={index === 0 ? 'on' : ''}>
                      <span>第 {row.sequence} 次 · {lockActionLabel(row.action)} v{cardData?.revisions.find((rev) => rev.revisionId === row.assetRevisionId)?.revisionNo ?? '?'}{index === 0 ? ' · 当前生效' : ''}</span>
                      <small className="muted">{shortTime(row.createdAt)}{row.reason.length === 0 ? '' : ' · ' + row.reason}</small>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="scblock">
              <header className="scblockhead">
                <h3>返修计划 <small>{plans.data?.plans.length ?? 0} 条</small></h3>
              </header>
              {plans.data === undefined || plans.data.plans.length === 0 ? (
                <p className="muted">还没有返修计划。勾选上面的节点后创建，服务端只对勾选项生成返修报价。</p>
              ) : (
                <ul className="alhistory">
                  {plans.data.plans.map((plan: RepairPlan) => (
                    <li key={plan.id}>
                      <span>{planSummary(plan)}{plan.reason.length > 0 ? ' · ' + plan.reason : ''}</span>
                      <small className="muted">
                        {shortTime(plan.createdAt)} · {plan.nodes.map((node) => nodeKeyLabel(node.nodeKey) + ' ' + repairActionLabel(node.action)).join(' / ')}
                      </small>
                      {plan.repairQuoteId === null ? null : (() => {
                        const bat = batchByQuote.get(plan.repairQuoteId);
                        const total = money(plan.totalAmount, plan.currency);
                        return (
                          <div className="arevactions">
                            {bat === undefined ? (
                              <button type="button" className="solid" disabled={repairBusy !== null} onClick={() => void confirmRepair(plan)}>
                                {repairBusy === plan.id ? '确认并派发中…' : '确认并派发返修 · ' + total}
                              </button>
                            ) : (
                              <small className="muted">返修批次 {bat.batchId.slice(0, 8)} · {batchStateText(bat.status)} · {bat.produced}/{bat.total} 产出</small>
                            )}
                          </div>
                        );
                      })()}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="scblock">
              <header className="scblockhead">
                <h3>版本回查 <small>{versionsNodeKey === null ? '全部节点' : nodeKeyLabel(versionsNodeKey)}</small></h3>
                {versionsNodeKey === null ? null : <button type="button" className="link" onClick={() => setVersionsNodeKey(null)}>看全部</button>}
              </header>
              {versions.data === undefined || versions.data.versions.length === 0 ? (
                <p className="muted">还没有产出过版本。</p>
              ) : (
                <ul className="alhistory">
                  {versions.data.versions.map((version) => (
                    <li key={version.artifactId} className={version.nodeKey === versionsNodeKey ? 'on' : ''}>
                      <span>{versionLabel(version)} · {nodeKeyLabel(version.nodeKey)}</span>
                      {version.fileId === null ? null : (
                        <div className="impactthumbs">
                          <div className="impactthumb">
                            <MediaThumb projectId={projectId} fileId={version.fileId} alt={'版本 ' + (version.unitIndex + 1) + ' ' + nodeKeyLabel(version.nodeKey)} />
                          </div>
                        </div>
                      )}
                      <small className="muted">
                        {shortTime(version.createdAt)} · {slotLabel(version.outputSlot)} · 报价 {version.quoteId.slice(0, 8)} · 校验 {version.checksum.slice(0, 8)}
                        {version.adoptedRevisionId === null ? ' · 未采纳' : ' · 已采纳为设定版本'}
                      </small>
                    </li>
                  ))}
                </ul>
              )}
              <p className="muted small">受影响镜头 {affected.size} 个</p>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
