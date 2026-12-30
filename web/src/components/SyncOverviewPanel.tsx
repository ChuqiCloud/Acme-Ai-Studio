import { useEffect, useState, type JSX } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { money, shortTime } from '../lib/format';
import {
  syncApprovalFacts, syncApprovalStatusLabel, syncDifferenceText, syncEgressPolicyLabel, syncOverviewHeadline, syncRepairReasonLabel,
  syncRepairReasonTone, syncSettingImages, syncSettingKindLabel, syncSkillKindLabel, syncSkillScopeLabel,
  syncRoleLabel, syncSkillStatusLabel, syncSlotLabel, syncZoneLabel,
} from '../lib/syncOverview';
import type { SyncOverview, SyncSettingCard } from '../lib/types';

/**
 * Cross-client sync overview (P4-06): the PC side of GET /v1/projects/:id/sync-overview. The same
 * aggregate drives the phone's "组合与设定" screen, so both show one combination, one approval
 * scope with its live freshness differences, the same setting sheets and the same shots waiting
 * for repair. Read-only: confirming and dispatching stay in the studio workspace and on the phone.
 */

function useSettingPreviewUrl(projectId: string, artifactId: string): { url: string | null; failed: boolean } {
  const [state, setState] = useState<{ url: string | null; failed: boolean }>({ url: null, failed: false });
  useEffect(() => {
    let alive = true;
    let objectUrl: string | null = null;
    setState({ url: null, failed: false });
    api.settingArtifactPreview(projectId, artifactId)
      .then((blob) => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ url: objectUrl, failed: false });
      })
      .catch(() => {
        if (alive) setState({ url: null, failed: true });
      });
    return () => {
      alive = false;
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, [projectId, artifactId]);
  return state;
}

function SettingPreview(props: { projectId: string; artifactId: string; alt: string; caption: string }): JSX.Element {
  const preview = useSettingPreviewUrl(props.projectId, props.artifactId);
  return (
    <figure className="syncpreview">
      {preview.url !== null ? (
        <img src={preview.url} alt={props.alt} />
      ) : (
        <span className="thumbbox muted">{preview.failed ? '读取失败' : '载入中…'}</span>
      )}
      <figcaption className="muted">{props.caption}</figcaption>
    </figure>
  );
}

function SettingCardBlock(props: { projectId: string; card: SyncSettingCard }): JSX.Element {
  const { projectId, card } = props;
  const images = syncSettingImages(card);
  const shown = images.slice(0, 8);
  const adopted = card.producedArtifacts.filter((art) => art.adoptedRevisionId !== null).length;
  return (
    <div className="syncset">
      <header>
        <strong>{card.name}</strong>
        <span className="chip">{syncSettingKindLabel(card.kind)}</span>
        {card.lockedRevisionId !== null ? <span className="chip warn">已锁定{card.lockedRevisionNo === null ? '' : ' r' + card.lockedRevisionNo}</span> : null}
        {card.finalizedRevisionId !== null ? <span className="chip ok">已定稿</span> : null}
      </header>
      <small className="muted">修订 {card.revisions.length} 个 · 出场镜头 {card.shots.length} · 产物 {card.producedArtifacts.length}（已采纳 {adopted}）</small>
      {images.length === 0 ? (
        <p className="muted">暂无可用设定图，生成角色设定或场景参考后会显示在这里。</p>
      ) : (
        <div className="syncpreviews">
          {shown.map((art) => (
            <SettingPreview
              key={art.artifactId}
              projectId={projectId}
              artifactId={art.artifactId}
              alt={card.name + ' ' + syncSlotLabel(art.outputSlot) + ' 第 ' + (art.unitIndex + 1) + ' 张'}
              caption={syncSlotLabel(art.outputSlot) + ' #' + (art.unitIndex + 1) + (art.adoptedRevisionId !== null ? ' · 已采纳' : '')}
            />
          ))}
        </div>
      )}
      {images.length > shown.length ? <small className="muted">另有 {images.length - shown.length} 张未显示。</small> : null}
    </div>
  );
}

export function SyncOverviewPanel({ projectId }: { projectId: string }): JSX.Element {
  const overview = useQuery({ queryKey: ['sync-overview', projectId], queryFn: () => api.syncOverview(projectId) });
  if (overview.isLoading) {
    return (
      <section className="syncpanel" aria-label="同步概览">
        <header className="sectionhead"><h2>同步概览</h2></header>
        <p className="muted">正在读取同步概览…</p>
      </section>
    );
  }
  if (overview.isError || overview.data === undefined) {
    return (
      <section className="syncpanel" aria-label="同步概览">
        <header className="sectionhead">
          <h2>同步概览</h2>
          <button className="flat" type="button" onClick={() => void overview.refetch()}>重试</button>
        </header>
        <p className="error" role="alert">{overview.error instanceof ApiError ? overview.error.message : '无法读取同步概览'}</p>
      </section>
    );
  }
  const data: SyncOverview = overview.data;
  const scope = data.approvalScope;
  const facts = syncApprovalFacts(data);
  return (
    <section className="syncpanel" aria-label="同步概览">
      <header className="sectionhead">
        <h2>同步概览 <small>{data.project.name} · 与手机端一致 · 刷新于 {shortTime(data.generatedAt)}</small></h2>
        <button className="flat" type="button" onClick={() => void overview.refetch()}>刷新</button>
      </header>
      <p className="muted">{syncOverviewHeadline(data)}</p>
      <div className="syncgrid">
        <article className="synccard" aria-label="项目组合">
          <h3>项目组合 <small>{data.counts.skills} 项技能</small></h3>
          {data.combination.skills.length === 0 ? (
            <p className="muted">还没有启用技能。</p>
          ) : (
            <ul className="synclist">
              {data.combination.skills.map((skill) => (
                <li key={skill.packageId}>
                  <span className="pname">{skill.title}</span>{' '}
                  <span className="chip neutral">v{skill.version}</span>{' '}
                  {skill.pinned ? <span className="chip ok">已固定</span> : null}
                  <small className="muted">{skill.packageId} · {syncSkillKindLabel(skill.kind)} · {syncSkillScopeLabel(skill.scope)} · {syncSkillStatusLabel(skill.status)}</small>
                </li>
              ))}
            </ul>
          )}
          {data.combination.presets.length > 0 ? (
            <p className="muted">预设：{data.combination.presets.map((preset) => preset.name + ' v' + preset.version + '（' + preset.packageIds.length + ' 项）').join('；')}</p>
          ) : null}
        </article>

        <article className="synccard" aria-label="审批范围">
          <h3>审批范围 <small>{syncRoleLabel(data.project.role)}</small></h3>
          {scope === null ? (
            <p className="muted">{data.project.role === 'reviewer' ? '审片角色可以查看项目，但不能查看或确认预算报价。' : '当前账号还没有冻结的报价。在编辑台编译方案并报价后会出现在这里。'}</p>
          ) : (
            <>
              <p>
                <span className="pname">报价 {scope.quoteId.slice(0, 8)}</span>{' '}
                <span className={'chip ' + (scope.status === 'confirmed' ? 'ok' : scope.status === 'open' ? 'neutral' : 'bad')}>{syncApprovalStatusLabel(scope.status)}</span>{' '}
                {scope.fresh ? <span className="chip ok">条款一致</span> : <span className="chip bad">条款已变</span>}
              </p>
              <p className="muted">金额 {money(scope.totalAmount, scope.currency)} · 预留上限 {money(scope.reserveCeiling, scope.currency)} · 可用预算 {money(scope.budget.available, scope.currency)}</p>
              <p className="muted">技能 {scope.selection.length === 0 ? '—' : scope.selection.map((entry) => entry.title + ' v' + entry.version).join('、')}</p>
              <p className="muted">报价 {shortTime(scope.quotedAt)} · 有效期至 {shortTime(scope.expiresAt)}</p>
              <dl className="syncfacts">
                {facts.map((fact) => (
                  <div key={fact.label}>
                    <dt>{fact.label}</dt>
                    <dd>{fact.value}</dd>
                  </div>
                ))}
              </dl>
              {scope.differences.length > 0 ? (
                <ul className="syncdiff">
                  {scope.differences.map((diff, index) => (
                    <li key={diff.code + ':' + diff.field + ':' + index}>{syncDifferenceText(diff)}</li>
                  ))}
                </ul>
              ) : null}
              {scope.batchId !== null ? <p className="muted">已派发批次 {scope.batchId.slice(0, 8)}</p> : null}
              {scope.canConfirm ? <p className="okline">可以确认：在编辑台或手机端「组合与设定」里批准并预留预算。</p> : null}
            </>
          )}
        </article>

        <article className="synccard wide" aria-label="设定">
          <h3>设定 <small>{data.counts.settingCards} 项资产</small></h3>
          {data.settingCards.length === 0 ? (
            <p className="muted">还没有资产设定。</p>
          ) : (
            <div className="syncsettings">
              {data.settingCards.map((card) => <SettingCardBlock key={card.assetId} projectId={projectId} card={card} />)}
            </div>
          )}
        </article>

        <article className="synccard" aria-label="外发清单">
          <h3>外发清单 <small>{syncEgressPolicyLabel(data.egress.egressPolicy)} · {data.counts.routes} 条路由</small></h3>
          <p className="muted">策略版本 v{data.egress.policyVersion} · 更新于 {shortTime(data.egress.updatedAt)}</p>
          {data.egress.routes.length === 0 ? (
            <p className="muted">当前策略下没有可用路由。</p>
          ) : (
            <ul className="synclist">
              {data.egress.routes.map((route) => (
                <li key={route.id}>
                  <span className="pname">{route.channelName}</span>{' '}
                  <span className={'chip ' + (route.zone === 'external' ? 'warn' : 'neutral')}>{syncZoneLabel(route.zone)}</span>
                  <small className="muted">{route.routeId} · {route.region} · {route.protocol} · {route.channelStatus}</small>
                </li>
              ))}
            </ul>
          )}
        </article>

        <article className="synccard" aria-label="待修复镜头">
          <h3>待修复镜头 <small>{data.counts.repairShots} 个</small></h3>
          {data.repairShots.length === 0 ? (
            <p className="muted">没有待修复的镜头。</p>
          ) : (
            <ul className="synclist">
              {data.repairShots.map((shot) => (
                <li key={shot.shotId}>
                  <span className="pname">第 {shot.shotNo} 镜 · {shot.title}</span>{' '}
                  {shot.reasons.map((reason) => (
                    <span key={reason} className={'chip ' + syncRepairReasonTone(reason)}>{syncRepairReasonLabel(reason)}</span>
                  ))}
                  {shot.blockingAnnotationCount > 0 ? <small className="error-inline">阻断批注 {shot.blockingAnnotationCount} 条</small> : null}
                  {shot.latestDecision === 'rejected' ? <small className="muted">最近结论：退回 · {shortTime(shot.latestDecisionAt)}</small> : null}
                  {shot.repairPlans.map((plan) => (
                    <small key={plan.planId} className="muted">
                      返修计划 {plan.planId.slice(0, 8)} · 重做 {plan.redoNodeKeys.length} 个节点 · {money(plan.totalAmount, plan.currency)} · {plan.quoteStatus === null ? '报价处理中' : syncApprovalStatusLabel(plan.quoteStatus)}{plan.batchId === null ? '' : ' · 批次 ' + plan.batchId.slice(0, 8)}
                    </small>
                  ))}
                </li>
              ))}
            </ul>
          )}
        </article>
      </div>
    </section>
  );
}
