import { useEffect, useMemo, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { CharacterVoicePanel } from './CharacterVoicePanel';
import { shortTime } from '../lib/format';
import { useStudio } from '../state/store';
import type {
  Asset, AssetGovernanceRevision, AssetGovernanceSummary, AssetGovernanceView, AssetKind,
  AssetLicenseScope, AssetLicenseStatus, Shot,
} from '../lib/types';

/**
 * Asset library (task P3-03): characters, scenes, costumes and props with their immutable
 * revisions. Each revision carries an append-only licence ledger (usage scope + active/revoked)
 * and the asset names one final look revision. A revoked licence blocks any route; an
 * internal-only revision blocks external routes, which the server enforces at dispatch and again
 * before a worker submits. The list also shows which shots cite each revision, so every shot
 * names the exact look version it uses.
 */
const KIND_LABEL: Record<AssetKind, string> = { character: '角色', costume: '服装', scene: '场景', prop: '道具' };
const KINDS: AssetKind[] = ['character', 'costume', 'scene', 'prop'];
const SCOPE_LABEL: Record<AssetLicenseScope, string> = { internal_only: '仅限内部', external_allowed: '可外发' };
const STATUS_LABEL: Record<AssetLicenseStatus, string> = { active: '有效', revoked: '已撤销' };

function errorText(error: unknown): string {
  return error instanceof ApiError ? error.message : '请求失败，请稍后重试';
}

function revId(assetId: string, revisionId: string): string {
  return assetId + ':' + revisionId;
}

export function AssetLibrary({ projectId }: { projectId: string }): JSX.Element {
  const queryClient = useQueryClient();
  const setNotice = useStudio((state) => state.setNotice);
  const notice = useStudio((state) => state.notice);
  const assets = useQuery({ queryKey: ['assets', projectId], queryFn: async () => api.assets(projectId) });
  const governance = useQuery({ queryKey: ['asset-governance', projectId], queryFn: async () => api.assetGovernance(projectId) });
  const shots = useQuery({ queryKey: ['shots', projectId], queryFn: async () => api.shots(projectId) });

  const [kindFilter, setKindFilter] = useState<AssetKind | 'all'>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [draftKind, setDraftKind] = useState<AssetKind>('character');
  const [draftName, setDraftName] = useState('');
  const [draftLabel, setDraftLabel] = useState('');
  const [nextLabel, setNextLabel] = useState('');

  const assetList = assets.data?.assets ?? [];
  const govByAsset = useMemo(() => {
    const map = new Map<string, AssetGovernanceSummary>();
    for (const summary of governance.data?.assets ?? []) map.set(summary.assetId, summary);
    return map;
  }, [governance.data]);
  const filtered = kindFilter === 'all' ? assetList : assetList.filter((asset) => asset.kind === kindFilter);
  const selected = assetList.find((asset) => asset.id === selectedId) ?? filtered[0] ?? assetList[0];
  const selectedGov = selected === undefined ? undefined : govByAsset.get(selected.id);

  useEffect(() => {
    if (selectedId !== null && assetList.some((asset) => asset.id === selectedId)) return;
    const first = filtered[0] ?? assetList[0];
    if (first !== undefined) setSelectedId(first.id);
  }, [assetList, filtered, selectedId]);

  const detail = useQuery({
    queryKey: ['asset-governance-one', projectId, selected?.id],
    queryFn: async () => api.assetGovernanceOne(projectId, selected!.id),
    enabled: selected !== undefined,
  });

  const shotList: Shot[] = shots.data?.shots ?? [];
  const citingShots = (revisionId: string): Shot[] => shotList.filter((shot) => (shot.bindings ?? []).some((binding) => binding.assetRevisionId === revisionId));

  async function refresh(assetId: string): Promise<void> {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['assets', projectId] }),
      queryClient.invalidateQueries({ queryKey: ['asset-governance', projectId] }),
      queryClient.invalidateQueries({ queryKey: ['asset-governance-one', projectId, assetId] }),
    ]);
  }

  async function changeLicense(asset: Asset, revision: AssetGovernanceRevision, patch: { scope?: AssetLicenseScope; status?: AssetLicenseStatus }): Promise<void> {
    const key = revId(asset.id, revision.revisionId);
    setBusy(key);
    setError(null);
    try {
      const scope = patch.scope ?? revision.effectiveLicense.scope;
      const status = patch.status ?? revision.effectiveLicense.status;
      const trimmed = reason.trim();
      await api.setAssetLicense(projectId, asset.id, revision.revisionId, {
        scope, status, ...(trimmed.length === 0 ? {} : { reason: trimmed }),
      });
      const message = status === 'revoked'
        ? asset.name + ' v' + revision.revisionNo + ' 许可已撤销：外发与生成任务将被阻断'
        : status === 'active' && scope === 'internal_only'
          ? asset.name + ' v' + revision.revisionNo + ' 仅限内部使用：外发路由会被阻断'
          : asset.name + ' v' + revision.revisionNo + ' 许可已设为可外发';
      setNotice(message);
      setReason('');
      await refresh(asset.id);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  async function finalize(asset: Asset, revision: AssetGovernanceRevision): Promise<void> {
    const key = revId(asset.id, revision.revisionId);
    setBusy(key);
    setError(null);
    try {
      const trimmed = reason.trim();
      await api.finalizeAssetRevision(projectId, asset.id, revision.revisionId, trimmed.length === 0 ? {} : { note: trimmed });
      setNotice(asset.name + ' 定稿版本已更新为 v' + revision.revisionNo + '（第 ' + String((selectedGov?.finalGeneration ?? 0) + 1) + ' 代）');
      setReason('');
      await refresh(asset.id);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  async function create(): Promise<void> {
    const name = draftName.trim();
    if (name.length === 0) {
      setError('请填写资产名称');
      return;
    }
    setBusy('new');
    setError(null);
    try {
      const label = draftLabel.trim();
      const created = await api.createAsset(projectId, {
        kind: draftKind, name,
        ...(label.length === 0 ? {} : { revision: { label } }),
      });
      setDraftName('');
      setDraftLabel('');
      setSelectedId(created.id);
      setNotice('已新建' + KIND_LABEL[draftKind] + '资产「' + name + '」');
      await refresh(created.id);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  async function appendRevision(asset: Asset): Promise<void> {
    const label = nextLabel.trim();
    if (label.length === 0) {
      setError('请填写新造型版本的名称');
      return;
    }
    setBusy('rev');
    setError(null);
    try {
      const created = await api.createAssetRevision(projectId, asset.id, { label });
      setNextLabel('');
      setNotice(asset.name + ' 已追加造型版本 v' + created.revisionNo + '「' + label + '」');
      await refresh(asset.id);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  function revisionView(asset: Asset, revisionId: string, revisionNo: number, label: string): AssetGovernanceRevision | undefined {
    return govByAsset.get(asset.id)?.revisions.find((entry) => entry.revisionId === revisionId)
      ?? { revisionId, revisionNo, label, effectiveLicense: { scope: 'external_allowed', status: 'active', implicit: true, sequence: 0, reason: '', actorUserId: null, createdAt: null }, isFinal: false };
  }

  const loading = assets.isLoading || governance.isLoading;
  const view: AssetGovernanceView | undefined = detail.data;

  return (
    <div className="screenplay assetlib">
      <header className="schead">
        <div>
          <h2>资产库 <small>角色 · 场景 · 服装 · 道具</small></h2>
          <p className="muted">每次造型是只增不改的版本；许可以追加记录表达，最新一条生效。许可撤销后任何路由都会被阻断，仅限内部的版本只允许内部通道路由。</p>
        </div>
        <div className="scheadctl">
          <button type="button" className={kindFilter === 'all' ? 'flat on' : 'flat'} onClick={() => setKindFilter('all')}>全部</button>
          {KINDS.map((kind) => (
            <button key={kind} type="button" className={kindFilter === kind ? 'flat on' : 'flat'} onClick={() => setKindFilter(kind)}>{KIND_LABEL[kind]}</button>
          ))}
        </div>
      </header>

      {notice === null ? null : (
        <p className="notice" role="status">
          {notice}
          <button type="button" className="link" onClick={() => setNotice(null)}>知道了</button>
        </p>
      )}
      {error === null ? null : <p className="error" role="alert">{error}</p>}

      <section className="alnew" aria-label="新建资产">
        <label>
          类型
          <select value={draftKind} onChange={(e) => setDraftKind(e.target.value as AssetKind)}>
            {KINDS.map((kind) => <option key={kind} value={kind}>{KIND_LABEL[kind]}</option>)}
          </select>
        </label>
        <label>
          名称
          <input value={draftName} onChange={(e) => setDraftName(e.target.value)} placeholder="如：阿遥" maxLength={200} />
        </label>
        <label>
          首个造型版本
          <input value={draftLabel} onChange={(e) => setDraftLabel(e.target.value)} placeholder="如：橙色风衣" maxLength={100} />
        </label>
        <button type="button" className="solid" disabled={busy !== null} onClick={() => void create()}>{busy === 'new' ? '新建中…' : '新建资产'}</button>
      </section>

      {loading ? (
        <p className="empty">正在读取资产库…</p>
      ) : assetList.length === 0 ? (
        <p className="empty">这个项目还没有资产。用上面的表单新建一个角色、场景、服装或道具。</p>
      ) : (
        <div className="scgrid altwo">
          <section className="sceditor" aria-label="资产与造型版本">
            {filtered.length === 0 ? <p className="empty">这个类型下还没有资产。</p> : (
              <ul className="alist">
                {filtered.map((asset) => {
                  const summary = govByAsset.get(asset.id);
                  return (
                    <li key={asset.id} className={selected?.id === asset.id ? 'acard on' : 'acard'}>
                      <button type="button" className="ahead" onClick={() => setSelectedId(asset.id)}>
                        <span className="chip neutral">{KIND_LABEL[asset.kind]}</span>
                        <b>{asset.name}</b>
                        <small className="muted">
                          {summary?.finalRevisionId === null || summary === undefined
                            ? '尚未定稿'
                            : '定稿 v' + (summary.revisions.find((rev) => rev.isFinal)?.revisionNo ?? '?') + ' · 第 ' + String(summary.finalGeneration ?? 0) + ' 代'}
                        </small>
                      </button>
                      <ul className="arevs">
                        {asset.revisions.map((revision) => {
                          const rev = revisionView(asset, revision.id, revision.revisionNo, revision.label) as AssetGovernanceRevision;
                          const license = rev.effectiveLicense;
                          const key = revId(asset.id, revision.id);
                          const shotsUsing = citingShots(revision.id);
                          const revoked = license.status === 'revoked';
                          const internalOnly = license.scope === 'internal_only';
                          return (
                            <li key={revision.id} className="arev">
                              <div className="arevhead">
                                <b>v{revision.revisionNo} {revision.label}</b>
                                {rev.isFinal ? <span className="chip ok">定稿</span> : null}
                                {revoked ? <span className="chip warn" data-license-status="revoked">许可已撤销</span> : internalOnly ? <span className="chip warn" data-license-scope="internal_only">仅限内部</span> : <span className="chip ok" data-license-scope="external_allowed">可外发</span>}
                                {license.implicit ? <small className="muted">默认</small> : <small className="muted">第 {license.sequence} 次记录</small>}
                              </div>
                              <div className="arevmeta">
                                <span className="muted small">
                                  {shotsUsing.length === 0
                                    ? '没有被镜头引用'
                                    : '引用镜头：' + shotsUsing.map((shot) => '#' + shot.shotNo + ' ' + shot.title).join('、')}
                                </span>
                              </div>
                              {license.reason.length > 0 ? <p className="hint">原因：{license.reason}</p> : null}
                              <div className="arevactions">
                                <button type="button" className="flat" disabled={busy !== null} onClick={() => void changeLicense(asset, rev, { scope: internalOnly ? 'external_allowed' : 'internal_only' })}>
                                  {internalOnly ? '允许外发' : '改为仅限内部'}
                                </button>
                                <button type="button" className={revoked ? 'solid' : 'flat'} disabled={busy !== null} onClick={() => void changeLicense(asset, rev, { status: revoked ? 'active' : 'revoked' })}>
                                  {revoked ? '恢复授权' : '撤销许可'}
                                </button>
                                <button type="button" className="flat" disabled={busy !== null || rev.isFinal} onClick={() => void finalize(asset, rev)}>定为定稿</button>
                                {busy === key ? <small className="muted">提交中…</small> : null}
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="scside" aria-label="许可与定稿记录">
            {selected === undefined ? <p className="empty">选择左侧资产查看记录。</p> : (
              <>
                <div className="scblock">
                  <header className="scblockhead">
                    <h3>{selected.name} <small>{KIND_LABEL[selected.kind]} · 当前 {selected.revisions.length} 个造型版本</small></h3>
                    <span className="muted small">
                      {selectedGov?.finalRevisionId == null ? '尚未定稿' : '定稿 v' + (selectedGov.revisions.find((rev) => rev.isFinal)?.revisionNo ?? '?')}
                    </span>
                  </header>
                  <label className="areason">
                    本次变更原因（可选）
                    <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="如：授权到期 / 仅限内网审片" maxLength={500} />
                  </label>
                  <div className="alappend">
                    <label className="areason">
                      追加新造型版本
                      <input value={nextLabel} onChange={(e) => setNextLabel(e.target.value)} placeholder="如：雨夜斗篷" maxLength={100} />
                    </label>
                    <button type="button" className="flat" disabled={busy !== null} onClick={() => void appendRevision(selected)}>{busy === 'rev' ? '追加中…' : '追加版本'}</button>
                  </div>
                  {selectedGov === undefined ? <p className="muted">正在读取…</p> : (
                    <ul className="algov">
                      {selectedGov.revisions.map((rev) => (
                        <li key={rev.revisionId}>
                          <b>v{rev.revisionNo} {rev.label}</b>
                          <small className="muted">
                            {rev.effectiveLicense.implicit
                              ? '默认许可（可外发 · 有效）'
                              : SCOPE_LABEL[rev.effectiveLicense.scope] + ' · ' + STATUS_LABEL[rev.effectiveLicense.status] + ' · 第 ' + rev.effectiveLicense.sequence + ' 次记录' + (rev.effectiveLicense.createdAt === null ? '' : ' · ' + shortTime(rev.effectiveLicense.createdAt))}
                            {rev.isFinal ? ' · 定稿' : ''}
                          </small>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {selected.kind === 'character' ? <CharacterVoicePanel projectId={projectId} asset={selected} /> : null}

                <div className="scblock">
                  <header className="scblockhead"><h3>许可变更记录 <small>{view?.licenses.length ?? 0} 条</small></h3></header>
                  {view === undefined || view.licenses.length === 0 ? (
                    <p className="muted">还没有显式记录，所有版本按默认「可外发 · 有效」处理。</p>
                  ) : (
                    <ul className="alhistory">
                      {view.licenses.map((entry) => (
                        <li key={entry.id} className={entry.effective ? 'on' : ''}>
                          <span>{SCOPE_LABEL[entry.scope]} · {STATUS_LABEL[entry.status]}</span>
                          <small className="muted">第 {entry.sequence} 次 · {shortTime(entry.createdAt)}{entry.effective ? ' · 当前生效' : ''}{entry.reason.length === 0 ? '' : ' · ' + entry.reason}</small>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="scblock">
                  <header className="scblockhead"><h3>定稿记录 <small>{view?.finalizations.length ?? 0} 条</small></h3></header>
                  {view === undefined || view.finalizations.length === 0 ? (
                    <p className="muted">还没有定稿。把某个造型版本定为定稿后，后续流程以该版本为准。</p>
                  ) : (
                    <ul className="alhistory">
                      {view.finalizations.map((entry) => {
                        const rev = selected.revisions.find((item) => item.id === entry.assetRevisionId);
                        return (
                          <li key={entry.id} className={entry.assetRevisionId === view.finalRevisionId ? 'on' : ''}>
                            <span>第 {entry.generation} 代定稿 → v{rev?.revisionNo ?? '?'} {rev?.label ?? ''}</span>
                            <small className="muted">{shortTime(entry.createdAt)}{entry.note.length === 0 ? '' : ' · ' + entry.note}</small>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
