import { useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import {
  notificationKindLabel, notificationKindTone, notificationSummary, reviewAnnotationAnchor, reviewDecisionLabel,
  reviewDecisionTone, reviewScopeLabel, reviewShotAssigneeLabel, reviewShotStatusLabel, reviewShotStatusTone,
} from '../lib/review';
import { renderTimeLabel } from '../lib/render';
import { useStudio } from '../state/store';
import type { CutRevisionSummary, ProShotState, ReviewAnnotation, ShotReviewSummary } from '../lib/types';

/**
 * Review panel (task P3-10). Lives inside the rough cut side bar:
 * - per-shot review list with the current reviewer, latest decision and annotation counts, plus a
 *   "待复核" chip when the latest decision was made against an older candidate version;
 * - assign a reviewer to a ready candidate version of a shot (owners and editors);
 * - append a candidate annotation (pinned to shot + candidate + source frame) or a cut annotation
 *   (pinned to revision + sequence frame), both carrying the adoption pointer seen when written;
 * - append an approved/rejected decision with a reason; a moved adoption pointer is refused with
 *   REVIEW_VERSION_CHANGED and the reviewer is asked to re-compare before deciding;
 * - notification inbox with unread count, unread-only filter, per-item read and read-all.
 */

function reviewErr(error: unknown): string {
  if (error instanceof ApiError) {
    const d = error.details as { code?: string; field?: string; currentAdoptionId?: string | null } | null;
    if (d?.code === 'REVIEW_VERSION_CHANGED') {
      return '镜头版本已变化（采纳指针已移动' + (d.currentAdoptionId ? '到 ' + d.currentAdoptionId.slice(0, 8) : '') + '），请重新核对当前候选后再提交批注或结论。';
    }
    if (d?.code === 'CANDIDATE_NOT_READY') return '所选候选尚未生成完成，不能指派或评审。';
    if (d?.code === 'CANDIDATE_NOT_IN_SHOT') return '所选候选不属于这个镜头。';
    if (d?.code === 'REVIEW_ASSIGNEE_NOT_MEMBER') return '被指派人不是本项目的活跃成员。';
    if (d?.code === 'REVIEW_INVALID') return '审片内容不合法' + (d.field ? '（' + d.field + '）' : '') + '：' + error.message;
    if (d?.code === 'SHOT_NOT_FOUND') return '镜头不存在或不属于本项目。';
    if (d?.code === 'CUT_REVISION_NOT_FOUND') return '所选粗剪修订不存在。';
    if (d?.code === 'NOTIFICATION_NOT_FOUND') return '通知不存在，或不属于当前账号。';
    if (error.code === 'FORBIDDEN') return '当前成员没有该审片权限。';
    return error.message;
  }
  return error instanceof Error ? error.message : '审片操作失败';
}

function readyCandidatesOf(shot: ProShotState | undefined): Array<{ id: string; version: number }> {
  if (shot === undefined) return [];
  return shot.candidates
    .filter((c) => c.status === 'ready')
    .map((c) => ({ id: c.id, version: c.version }))
    .sort((a, b) => a.version - b.version || a.id.localeCompare(b.id));
}

export interface ReviewPanelProps {
  projectId: string;
  /** Latest saved cut revision; when absent a cut annotation cannot be anchored. */
  latestRevisionId: string | null;
  latestRevisionNo: number | null;
  revisions: CutRevisionSummary[];
}

export function ReviewPanel({ projectId, latestRevisionId, latestRevisionNo, revisions }: ReviewPanelProps): JSX.Element {
  const queryClient = useQueryClient();
  const currentUserId = useStudio((state) => state.session?.user.id ?? null);
  const review = useQuery({ queryKey: ['review', projectId], queryFn: async () => api.reviewState(projectId) });
  const pro = useQuery({ queryKey: ['pro-shots', projectId], queryFn: async () => api.proShots(projectId) });
  const members = useQuery({ queryKey: ['project-members', projectId], queryFn: async () => api.projectMembers(projectId) });
  const [unreadOnly, setUnreadOnly] = useState(false);
  const inbox = useQuery({ queryKey: ['notifications', unreadOnly], queryFn: async () => api.notifications({ unreadOnly, limit: 50 }) });

  const [selectedShotId, setSelectedShotId] = useState<string | null>(null);
  const [candidateChoice, setCandidateChoice] = useState<Record<string, string>>({});
  const [assigneeId, setAssigneeId] = useState('');
  const [assignNote, setAssignNote] = useState('');
  const [sourceFrame, setSourceFrame] = useState(0);
  const [blocking, setBlocking] = useState(false);
  const [body, setBody] = useState('');
  const [cutRevisionId, setCutRevisionId] = useState('');
  const [sequenceFrame, setSequenceFrame] = useState(0);
  const [cutBody, setCutBody] = useState('');
  const [decision, setDecision] = useState<'approved' | 'rejected'>('approved');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const shots = review.data?.shots ?? [];
  const selectedShot: ShotReviewSummary | null = shots.find((s) => s.shotId === selectedShotId) ?? shots[0] ?? null;
  const proShot: ProShotState | undefined = (pro.data?.shots ?? []).find((s) => s.shotId === (selectedShot?.shotId ?? ''));
  const readyCandidates = readyCandidatesOf(proShot);
  const chosenCandidateId = selectedShot === null
    ? ''
    : (candidateChoice[selectedShot.shotId] !== undefined && readyCandidates.some((c) => c.id === candidateChoice[selectedShot.shotId])
      ? candidateChoice[selectedShot.shotId]!
      : (readyCandidates[0]?.id ?? ''));
  const memberList = members.data?.members ?? [];
  const chosenAssignee = memberList.some((m) => m.userId === assigneeId) ? assigneeId : (memberList[0]?.userId ?? '');
  const chosenRevisionId = revisions.some((r) => r.id === cutRevisionId) ? cutRevisionId : (latestRevisionId ?? '');
  const shotAnnotations = (review.data?.annotations ?? []).filter((a) => a.scope === 'cut' || a.shotId === (selectedShot?.shotId ?? ''));
  const shotDecisions = selectedShot?.decisions ?? [];
  const notifications = inbox.data?.notifications ?? [];
  const unread = inbox.data?.unread ?? 0;

  async function refresh(): Promise<void> {
    await queryClient.invalidateQueries({ queryKey: ['review', projectId] });
    await queryClient.invalidateQueries({ queryKey: ['notifications'] });
  }

  async function run(key: string, action: () => Promise<void>): Promise<void> {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await action();
      await refresh();
    } catch (e) {
      setError(reviewErr(e));
      // A stale-version conflict means the client's adoption pointer is behind: refresh so the
      // reviewer sees the moved pointer immediately instead of retrying against old state.
      if (e instanceof ApiError && e.detailCode === 'REVIEW_VERSION_CHANGED') {
        await queryClient.invalidateQueries({ queryKey: ['review', projectId] });
      }
    } finally {
      setBusy(null);
    }
  }

  async function assign(): Promise<void> {
    if (selectedShot === null || chosenCandidateId === '' || chosenAssignee === '') return;
    await run('assign', async () => {
      const res = await api.assignReviewer(projectId, selectedShot.shotId, {
        candidateId: chosenCandidateId,
        assigneeUserId: chosenAssignee,
        ...(assignNote.trim() === '' ? {} : { note: assignNote.trim() }),
      });
      setAssignNote('');
      setNotice(res.notified ? '已指派审核人并通知对方。' : '已指派审核人（本人不重复通知）。');
    });
  }

  async function annotateCandidate(): Promise<void> {
    if (selectedShot === null || chosenCandidateId === '') return;
    await run('anno', async () => {
      const res = await api.createReviewAnnotation(projectId, {
        scope: 'candidate', shotId: selectedShot.shotId, candidateId: chosenCandidateId,
        sourceFrame, body, blocking, expectedAdoptionId: selectedShot.adoptionId,
      });
      setBody('');
      setNotice('批注已追加（' + reviewAnnotationAnchor(res.annotation) + '）。');
    });
  }

  async function annotateCut(): Promise<void> {
    if (chosenRevisionId === '') return;
    await run('cutanno', async () => {
      const res = await api.createReviewAnnotation(projectId, {
        scope: 'cut', cutRevisionId: chosenRevisionId, sequenceFrame, body: cutBody, blocking,
      });
      setCutBody('');
      setNotice('粗剪批注已追加（' + reviewAnnotationAnchor(res.annotation) + '）。');
    });
  }

  async function decide(): Promise<void> {
    if (selectedShot === null || chosenCandidateId === '') return;
    await run('decide', async () => {
      await api.decideReview(projectId, selectedShot.shotId, {
        candidateId: chosenCandidateId, decision, reason,
        expectedAdoptionId: selectedShot.adoptionId,
      });
      setReason('');
      setNotice('审核结论已追加：' + reviewDecisionLabel(decision) + '。');
    });
  }

  async function readOne(id: string): Promise<void> {
    await run('read', async () => {
      await api.markNotificationRead(id);
    });
  }

  async function readAll(): Promise<void> {
    await run('readall', async () => {
      const res = await api.markAllNotificationsRead();
      setNotice('已把 ' + res.marked + ' 条通知标为已读。');
    });
  }

  return (
    <section className="reviewpanel" aria-label="审片与通知">
      <header className="problockhead">
        <b>审片</b>
        <small>{review.data === undefined ? '加载中…' : shots.length + ' 镜 · ' + review.data.counts.annotations + ' 批注 · ' + review.data.counts.decisions + ' 结论'}</small>
      </header>

      {error === null ? null : <p className="error-inline" role="alert">{error}</p>}
      {notice === null ? null : <p className="hint" role="status">{notice}</p>}

      <div className="reviewsection">
        <header className="problockhead"><b>镜头审片状态</b><small>{review.data === undefined ? '' : review.data.counts.needsRecheck + ' 镜待复核'}</small></header>
        <ol className="reviewshotlist">
          {shots.map((shot) => (
            <li key={shot.shotId} className={'reviewshot' + (selectedShot?.shotId === shot.shotId ? ' on' : '')}>
              <div className="reviewshothead">
                <b>{String(shot.shotNo).padStart(2, '0')} {shot.title}</b>
                <span className={'chip ' + reviewShotStatusTone(shot)}>{reviewShotStatusLabel(shot)}</span>
              </div>
              <div className="reviewshotmeta">
                <small>{reviewShotAssigneeLabel(shot)}</small>
                {shot.adoptionId === null ? <span className="chip neutral">未采纳</span> : <span className="chip blue">入剪 V{shot.adoptedCandidateVersion ?? '?'}</span>}
                {shot.blockingAnnotationCount > 0 ? <span className="chip bad">阻断 {shot.blockingAnnotationCount}</span> : null}
                {shot.annotationCount > 0 ? <span className="chip neutral">批注 {shot.annotationCount}</span> : null}
                {selectedShot?.shotId === shot.shotId ? null : (
                  <button type="button" className="flat" aria-label={'查看第 ' + shot.shotNo + ' 镜审片'} onClick={() => setSelectedShotId(shot.shotId)}>查看</button>
                )}
              </div>
            </li>
          ))}
          {review.data !== undefined && shots.length === 0 ? <li className="muted small">项目还没有镜头，先在剧本或镜头页创建镜头。</li> : null}
        </ol>
      </div>

      {selectedShot === null ? null : (
        <>
          <div className="reviewsection">
            <header className="problockhead"><b>指派审核人 · {String(selectedShot.shotNo).padStart(2, '0')} {selectedShot.title}</b><small>{readyCandidates.length} 个就绪候选</small></header>
            <div className="reviewform">
              <div className="reviewrow">
                <label>候选版本
                  <select aria-label="指派候选" value={chosenCandidateId} onChange={(e) => setCandidateChoice({ ...candidateChoice, [selectedShot.shotId]: e.target.value })}>
                    {readyCandidates.length === 0 ? <option value="">暂无就绪候选</option> : null}
                    {readyCandidates.map((c) => <option key={c.id} value={c.id}>V{c.version} · {c.id.slice(0, 8)}</option>)}
                  </select>
                </label>
                <label>审核人
                  <select aria-label="指派审核人" value={chosenAssignee} onChange={(e) => setAssigneeId(e.target.value)}>
                    {memberList.length === 0 ? <option value="">暂无项目成员</option> : null}
                    {memberList.map((m) => <option key={m.userId} value={m.userId}>{m.displayName}（{m.role}）</option>)}
                  </select>
                </label>
              </div>
              <label>指派备注
                <input type="text" maxLength={500} aria-label="指派备注" placeholder="可选，例如：重点看光线连续性" value={assignNote} onChange={(e) => setAssignNote(e.target.value)} />
              </label>
              <button type="button" className="solid" disabled={busy !== null || chosenCandidateId === '' || chosenAssignee === ''} onClick={() => void assign()}>指派审核人</button>
            </div>
          </div>

          <div className="reviewsection">
            <header className="problockhead"><b>追加候选批注</b><small>锁定候选版本与源帧</small></header>
            <div className="reviewform">
              <div className="reviewrow">
                <label>源帧（0 起）
                  <input type="number" min={0} step={1} aria-label="批注源帧" value={sourceFrame} onChange={(e) => setSourceFrame(Number(e.target.value))} />
                </label>
                <label className="reviewcheck"><input type="checkbox" checked={blocking} onChange={(e) => setBlocking(e.target.checked)} />阻断项</label>
              </div>
              <label>批注内容
                <textarea maxLength={2000} aria-label="候选批注内容" placeholder="例如：这里要重新打光" value={body} onChange={(e) => setBody(e.target.value)} />
              </label>
              <button type="button" className="solid" disabled={busy !== null || chosenCandidateId === '' || body.trim() === ''} onClick={() => void annotateCandidate()}>追加批注</button>
              <p className="hint">提交时附带当前采纳指针；若指针已移动，服务端会拒绝并提示重新核对后再写。</p>
            </div>
          </div>

          <div className="reviewsection">
            <header className="problockhead"><b>审核结论</b><small>只追加，不覆盖历史</small></header>
            <div className="reviewform">
              <div className="reviewrow">
                <label>结论
                  <select aria-label="审核结论" value={decision} onChange={(e) => setDecision(e.target.value as 'approved' | 'rejected')}>
                    <option value="approved">通过</option>
                    <option value="rejected">驳回（需说明理由）</option>
                  </select>
                </label>
              </div>
              <label>理由
                <input type="text" maxLength={1000} aria-label="结论理由" placeholder={decision === 'rejected' ? '驳回必填，例如：光源方向反了' : '可选'} value={reason} onChange={(e) => setReason(e.target.value)} />
              </label>
              <button type="button" className="solid" disabled={busy !== null || chosenCandidateId === '' || (decision === 'rejected' && reason.trim() === '')} onClick={() => void decide()}>
                {decision === 'approved' ? '记录通过' : '记录驳回'}
              </button>
            </div>
            <ol className="reviewdecisions" aria-label="结论历史">
              {shotDecisions.map((d) => (
                <li key={d.id}>
                  <span>
                    <span className={'chip ' + reviewDecisionTone(d.decision)}>{reviewDecisionLabel(d.decision)}</span>{' '}
                    <b>V{d.candidateVersion}</b>
                    {d.stale ? <span className="chip warn">旧版 · 需复核</span> : null}
                    {d.reason.length > 0 ? <span> · {d.reason}</span> : null}
                  </span>
                  <small>{d.decidedByDisplayName || '成员'} · {renderTimeLabel(d.createdAt)}</small>
                </li>
              ))}
              {shotDecisions.length === 0 ? <li className="muted small">这个镜头还没有审核结论。</li> : null}
            </ol>
          </div>
        </>
      )}

      <div className="reviewsection">
        <header className="problockhead"><b>追加粗剪批注</b><small>{latestRevisionNo === null ? '尚无粗剪修订' : '当前 R' + latestRevisionNo}</small></header>
        <div className="reviewform">
          <div className="reviewrow">
            <label>粗剪修订
              <select aria-label="粗剪修订" value={chosenRevisionId} onChange={(e) => setCutRevisionId(e.target.value)} disabled={revisions.length === 0}>
                {revisions.length === 0 ? <option value="">暂无修订</option> : null}
                {revisions.map((r) => <option key={r.id} value={r.id}>R{r.revisionNo}{r.note.length > 0 ? ' · ' + r.note : ''}</option>)}
              </select>
            </label>
            <label>序列帧
              <input type="number" min={0} step={1} aria-label="粗剪序列帧" value={sequenceFrame} onChange={(e) => setSequenceFrame(Number(e.target.value))} />
            </label>
          </div>
          <label>批注内容
            <input type="text" maxLength={2000} aria-label="粗剪批注内容" placeholder="例如：第二镜切入太早" value={cutBody} onChange={(e) => setCutBody(e.target.value)} />
          </label>
          <button type="button" className="solid" disabled={busy !== null || chosenRevisionId === '' || cutBody.trim() === ''} onClick={() => void annotateCut()}>追加粗剪批注</button>
        </div>
        <ol className="reviewannotations" aria-label="批注列表">
          {shotAnnotations.map((a: ReviewAnnotation) => (
            <li key={a.id} className={'reviewannotation' + (a.stale ? ' stale' : '')}>
              <div className="reviewannotationhead">
                <b>{reviewScopeLabel(a.scope)} · {reviewAnnotationAnchor(a)}</b>
                <span>
                  {a.blocking ? <span className="chip bad">阻断</span> : null}{' '}
                  {a.stale ? <span className="chip warn">旧版批注</span> : <span className="chip ok">当前适用</span>}
                </span>
              </div>
              <p>{a.body}</p>
              <div className="reviewannmeta">
                <span>{a.authorDisplayName || '成员'} · {renderTimeLabel(a.createdAt)}</span>
                {a.scope === 'candidate' && a.currentCandidateVersion !== null && a.currentCandidateVersion !== a.candidateVersion
                  ? <span className="chip neutral">当前版本 V{a.currentCandidateVersion}</span> : null}
                {a.scope === 'candidate' && a.candidateAdopted ? <span className="chip blue">已入剪</span> : null}
              </div>
            </li>
          ))}
          {shotAnnotations.length === 0 ? <li className="muted small">还没有批注；候选批注绑定确切候选版本，粗剪批注绑定修订与序列帧。</li> : null}
        </ol>
      </div>

      <div className="reviewsection reviewnoticebox">
        <div className="reviewnoticehead">
          <span className="problockhead"><b>通知</b><small>{unread} 条未读</small></span>
          <span>
            <label className="reviewcheck">
              <input type="checkbox" checked={unreadOnly} onChange={(e) => setUnreadOnly(e.target.checked)} />仅未读
            </label>{' '}
            <button type="button" className="flat" disabled={busy !== null || unread === 0} onClick={() => void readAll()}>全部已读</button>
          </span>
        </div>
        <ol className="reviewnoticelist">
          {notifications.map((n) => (
            <li key={n.id} className={'reviewnotice' + (n.readAt === null ? ' unread' : '')}>
              <div className="reviewnoticehead">
                <b>{notificationSummary(n)}</b>
                <span className={'chip ' + notificationKindTone(n.kind)}>{notificationKindLabel(n.kind)}</span>
              </div>
              <small>
                {renderTimeLabel(n.createdAt)}
                {n.actorUserId === null ? '' : n.actorUserId === currentUserId ? ' · 我的操作' : ' · 他人操作'}
                {n.readAt !== null ? ' · 已读' : ''}
              </small>
              <div className="reviewnoticebody">
                {n.readAt === null ? (
                  <button type="button" className="flat" aria-label={'标为已读 ' + n.id.slice(0, 8)} disabled={busy !== null} onClick={() => void readOne(n.id)}>标为已读</button>
                ) : null}
              </div>
            </li>
          ))}
          {notifications.length === 0 ? <li className="muted small">{unreadOnly ? '没有未读通知。' : '还没有通知；被指派审核、有新批注、结论或采纳指针移动时会出现在这里。'}</li> : null}
        </ol>
        <p className="hint">通知只带镜号、版本、帧号等符号信息，不带批注正文或驳回理由。</p>
      </div>
    </section>
  );
}
