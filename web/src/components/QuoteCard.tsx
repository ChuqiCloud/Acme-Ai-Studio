import { useMemo, useState, type JSX } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { expiryLabel, money, quoteBySkill, shortTime } from '../lib/format';
import { suggestNarrowing } from '../lib/narrow';
import { confirmKeyForQuote } from '../lib/previewLogic';
import { costByShot, liveSkillSelection, selectionKey, splitShotCost } from '../lib/skill-panel';
import type { BudgetSummary, FrozenQuote, Shot, ShotOverrideInput, Skill, BuiltinSkillPreset, SkillPreset } from '../lib/types';
import { useStudio } from '../state/store';
import { SkillPanel } from './SkillPanel';

interface QuoteCardProps {
  projectId: string;
  skills: Skill[];
  presets: SkillPreset[];
  builtinPresets: BuiltinSkillPreset[];
  shots: Shot[];
  budget: BudgetSummary | undefined;
  scopeShotIds: string[];
  scopeMode: 'project' | 'shots';
}

/**
 * The plan quote card (tasks P2-08 / P3-12).
 *
 * It is the only surface that spends money, and it does so exactly once: the user ticks skills and
 * a shot range (through the shared Skill panel that professional mode also renders), sees the
 * frozen per-node price split into shared and per-shot cost, may narrow the range when the price
 * does not fit the remaining budget, re-prices after any change, and then confirms the whole
 * batch with one click. Subsequent per-node approval does not exist by design — the server
 * reserves the batch atomically against the quote digest and the idempotency key, so the card
 * never asks twice.
 */
export function QuoteCard({ projectId, skills, presets, builtinPresets, shots, budget, scopeShotIds, scopeMode }: QuoteCardProps): JSX.Element {
  const queryClient = useQueryClient();
  const selection = useStudio((state) => state.selection);
  const quoted = useStudio((state) => state.quoted);
  const setQuote = useStudio((state) => state.setQuote);
  const pricedKey = useStudio((state) => state.pricedKey);
  const setPricedKey = useStudio((state) => state.setPricedKey);
  const setBatch = useStudio((state) => state.setBatch);
  const setNotice = useStudio((state) => state.setNotice);
  const [narrowing, setNarrowing] = useState(false);

  const quote = quoted.quote;
  const live = liveSkillSelection({ shotIds: selection.shotIds, shotOverrides: selection.shotOverrides }, { scopeMode, scopeShotIds }, shots, selection.packageIds);
  const effectiveShotIds = live.effectiveShotIds;

  const price = useMutation({
    mutationFn: async (input: { packageIds: string[]; shotIds: string[] | null; shotOverrides: Record<string, ShotOverrideInput>; externalInputs: Record<string, string> }) => {
      // Price using the exact live active-shot range (explicit narrowing via input.shotIds is re-filtered
      // against live non-archived shots too) so archive/merge can never widen or leak archived ids.
      const pricedInput = liveSkillSelection({ shotIds: input.shotIds, shotOverrides: input.shotOverrides }, { scopeMode, scopeShotIds }, shots, input.packageIds);
      return api.quote(projectId, {
        packageIds: input.packageIds,
        ...pricedInput.range,
        ...(Object.keys(pricedInput.overrides).length > 0 ? { shotOverrides: pricedInput.overrides } : {}),
        ...(Object.keys(input.externalInputs).length > 0 ? { externalInputs: input.externalInputs } : {}),
      });
    },
    onMutate: () => setQuote({ pending: true, failure: null }),
    onSuccess: (next) => {
      setQuote({ quote: next, failure: null, pending: false, repriced: quote !== null });
      setPricedKey(keyOfQuote(next, effectiveShotIds));
      setNotice(null);
      void queryClient.invalidateQueries({ queryKey: ['budget', projectId] });
    },
    onError: (error: unknown) => {
      if (error instanceof ApiError) {
        const details = error.budgetExceeded;
        setQuote({ pending: false, quote: null, failure: { code: error.code, detailCode: error.detailCode, message: error.message, budget: details } });
      } else {
        setQuote({ pending: false, failure: { code: 'INTERNAL_ERROR', detailCode: null, message: '报价失败', budget: null } });
      }
    },
  });

  const repricing = useMutation({
    mutationFn: async (source: FrozenQuote) => api.requote(projectId, source.id),
    onMutate: () => setQuote({ pending: true, failure: null }),
    onSuccess: (next) => {
      setQuote({ quote: next, failure: null, pending: false, repriced: true });
      setPricedKey(keyOfQuote(next, effectiveShotIds));
      setNotice('已按当前单价与权限重新报价，旧报价作废，原选择与按镜覆盖未变。');
      void queryClient.invalidateQueries({ queryKey: ['budget', projectId] });
    },
    onError: (error: unknown) => {
      setQuote({
        pending: false,
        failure: {
          code: error instanceof ApiError ? error.code : 'INTERNAL_ERROR',
          detailCode: error instanceof ApiError ? error.detailCode : null,
          message: error instanceof Error ? error.message : '重新报价失败',
          budget: error instanceof ApiError ? error.budgetExceeded : null,
        },
      });
    },
  });

  const confirm = useMutation({
    mutationFn: async (target: FrozenQuote) => {
      // One key per quote: a retried click returns the same reservation instead of a second one.
      const key = confirmKeyForQuote(target.id);
      const confirmation = await api.confirm(projectId, target.id, key);
      const batch = await api.dispatchBatch(projectId, target.id);
      return { confirmation, batch };
    },
    onSuccess: ({ batch }) => {
      setBatch(batch);
      setNotice('整批已确认并开始执行。刷新页面或关掉浏览器都会继续跑，进度可在右侧查看。');
      void queryClient.invalidateQueries({ queryKey: ['budget', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['batches', projectId] });
    },
    onError: (error: unknown) => {
      setQuote({
        pending: false,
        failure: {
          code: error instanceof ApiError ? error.code : 'INTERNAL_ERROR',
          detailCode: error instanceof ApiError ? error.detailCode : null,
          message: error instanceof Error ? error.message : '确认失败',
          budget: error instanceof ApiError ? error.budgetExceeded : null,
        },
      });
    },
  });

  /**
   * Narrowing is offered only when the server actually refused on budget: the response already
   * lists every priced item, so the client can propose a smaller range from real numbers instead
   * of guessing which skill is expensive.
   */
  const overflow = quoted.failure?.budget ?? null;
  const minDeferral = useMemo(() => {
    if (overflow === null) return 0;
    return Math.max(0, overflow.reserveCeiling - overflow.available);
  }, [overflow]);
  const suggestedShotIds = useMemo(
    () => (overflow === null ? null : suggestNarrowing(overflow, effectiveShotIds)),
    [overflow, effectiveShotIds],
  );

  // A quote is only trustworthy for the ticks/overrides/range it was priced from: changing any
  // of them makes it stale, and the card says so instead of letting the old total look current.
  const currentKey = live.selectionKey;
  const stale = quote !== null && pricedKey !== null && pricedKey !== currentKey;
  const canConfirm = quote !== null && quote.status === 'open' && !stale && !confirm.isPending;
  const settledAmount = batchSafeTotal(quote);
  const cost = quote === null ? null : splitShotCost(quote);
  const perShotRows = quote === null ? [] : costByShot(quote, quote.shotIds);

  return (
    <section className="quote" aria-label="计划报价">
      <header>
        <h2>计划与报价</h2>
        <span className="muted">
          {scopeMode === 'shots' ? '镜头范围：本对话限定的 ' + live.scopeShotIds.length + ' 个有效镜头' : '镜头范围：整个项目（' + live.activeShotIds.length + ' 个有效镜头）'}
        </span>
      </header>

      <SkillPanel
        projectId={projectId}
        skills={skills}
        presets={presets}
        builtinPresets={builtinPresets}
        shots={shots}
        scopeShotIds={scopeShotIds}
        scopeMode={scopeMode}
        pricing={price.isPending}
        onPrice={(input) => price.mutate(input)}
      />

      <div className="actions">
        {quote === null ? null : (
          <button
            type="button"
            className="flat"
            disabled={repricing.isPending}
            onClick={() => repricing.mutate(quote)}
          >
            {repricing.isPending ? '重新报价中…' : '按当前单价重新报价'}
          </button>
        )}
        <span className="muted">
          {budget === undefined ? '' : '剩余可用 ' + money(budget.available)}
        </span>
      </div>

      {quoted.failure === null ? null : (
        <div className="failure" role="alert">
          <b>{failureTitle(quoted.failure.detailCode ?? quoted.failure.code)}</b>
          <p>{quoted.failure.message}</p>
          {overflow === null ? null : (
            <>
              <dl className="budgetgrid">
                <div><dt>本次预留</dt><dd>{money(overflow.reserveCeiling)}</dd></div>
                <div><dt>可用预算</dt><dd>{money(overflow.available)}</dd></div>
                <div><dt>缺口</dt><dd className="warn">{money(minDeferral)}</dd></div>
              </dl>
              {suggestedShotIds === null ? (
                <p className="muted">这次超出与镜头数无关（多半是共享节点或最低收费）。减少 Skill 项或请管理员提高预算后再报价。</p>
              ) : (
                <>
                  <p>
                    可以缩小到 <b>{suggestedShotIds.remaining.length} 镜</b>，先推 {suggestedShotIds.remaining.length} 镜、
                    把 {suggestedShotIds.deferred.length} 镜留到下一批，约省 {money(suggestedShotIds.saved)}。
                  </p>
                  <button
                    type="button"
                    className="solid"
                    disabled={price.isPending}
                    onClick={() => {
                      setNarrowing(true);
                      useStudio.getState().setSelection({ shotIds: suggestedShotIds.remaining });
                      price.mutate({
                        packageIds: selection.packageIds,
                        shotIds: suggestedShotIds.remaining,
                        shotOverrides: live.overrides,
                        externalInputs: selection.externalInputs,
                      });
                    }}
                  >
                    {narrowing && price.isPending ? '按 ' + suggestedShotIds.remaining.length + ' 镜重算…' : '按 ' + suggestedShotIds.remaining.length + ' 镜重新报价'}
                  </button>
                </>
              )}
            </>
          )}
        </div>
      )}

      {quote === null || cost === null ? null : (
        <div className="quoteview">
          <header>
            <div>
              <b>{money(quote.totalAmount, quote.currency)}</b>
              <span className="muted"> 预留上限 {money(quote.reserveCeiling, quote.currency)}</span>
            </div>
            <span className={'chip ' + (quote.status !== 'open' ? 'warn' : stale ? 'warn' : 'ok')}>
              {quote.status !== 'open' ? quote.status : stale ? '选择已改动，需重新报价' : expiryLabel(quote.expiresAt)}
            </span>
          </header>
          <p className="muted">
            {quote.nodes.length} 个节点 · {quote.shotIds.length} 镜 · 报价号 {quote.id.slice(0, 8)} · 定于 {shortTime(quote.quotedAt)}
            {quoted.repriced ? ' · 已重新报价' : ''}
          </p>
          <dl className="costsplit" aria-label="共享费用与逐镜费用">
            <div>
              <dt>共享费用（设定等一次生成）</dt>
              <dd>{money(cost.sharedAmount, quote.currency)}</dd>
            </div>
            <div>
              <dt>逐镜费用（分镜与视频按镜）</dt>
              <dd>{money(cost.perShotAmount, quote.currency)}</dd>
            </div>
            <div>
              <dt>合计</dt>
              <dd>{money(cost.totalAmount, quote.currency)}</dd>
            </div>
          </dl>
          {perShotRows.length > 0 ? (
            <ul className="pershotcost" aria-label="逐镜费用明细">
              {perShotRows.map((row) => {
                const shot = shots.find((s) => s.id === row.shotId);
                return (
                  <li key={row.shotId}>
                    <span>{shot === undefined ? row.shotId : String(shot.shotNo).padStart(2, '0') + ' · ' + (shot.title || '未命名镜头')}</span>
                    <b>{money(row.amount, quote.currency)}</b>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {quote.selectionInputs?.shotOverrides !== undefined && Object.keys(quote.selectionInputs.shotOverrides).length > 0 ? (
            <p className="muted small">
              按镜覆盖：
              {Object.keys(quote.selectionInputs.shotOverrides).sort().map((shotId) => {
                const entry = quote.selectionInputs!.shotOverrides![shotId]!;
                const shot = shots.find((s) => s.id === shotId);
                const label = shot === undefined ? shotId : String(shot.shotNo).padStart(2, '0') + ' 镜';
                return label + '「' + entry.reason + '」' + (entry.durationSeconds === null ? '' : '（时长 ' + entry.durationSeconds + ' 秒）') + (entry.skipPackageIds.length > 0 ? '（跳过 ' + entry.skipPackageIds.join('、') + '）' : '');
              }).join('；')}
            </p>
          ) : null}
          <table className="lines">
            <thead>
              <tr>
                <th>Skill</th>
                <th>节点</th>
                <th>路由</th>
                <th className="num">金额</th>
              </tr>
            </thead>
            <tbody>
              {quoteBySkill(quote).map((line) => (
                <tr key={line.skillId}>
                  <td>{skillTitle(skills, quote, line.skillId)}</td>
                  <td>{line.nodes}</td>
                  <td className="routes">
                    {[...new Set(quote.items.filter((item) => item.skillId === line.skillId).map((item) => item.route))].join(' / ')}
                  </td>
                  <td className="num">{money(line.amount, quote.currency)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={3}>合计（含缓冲 {(quote.reserveCeiling - quote.totalAmount) > 0 ? money(quote.reserveCeiling - quote.totalAmount, quote.currency) : money(0, quote.currency)}）</td>
                <td className="num">{money(quote.reserveCeiling, quote.currency)}</td>
              </tr>
            </tfoot>
          </table>
          <p className="muted small">
            报价时预算统计（仅统计不拦截）：参考预算 {money(quote.budget.budgetLimit, quote.currency)} · 已记账 {money(quote.budget.committed, quote.currency)}
            {' '}· 剩余参考 {money(quote.budget.available, quote.currency)}
            {' '}（顶栏显示的是当前余额）
          </p>
          <footer className="confirmbar">
            <p>
              一次确认即为整批预留 {money(quote.reserveCeiling, quote.currency)} 并开始执行，
              <b>之后不会再逐镜找你审批</b>。确认后按节点进度结算，未提交的任务可取消。
            </p>
            <button
              className="solid big"
              type="button"
              disabled={!canConfirm || settledAmount === 0}
              onClick={() => confirm.mutate(quote)}
            >
              {confirm.isPending ? '确认并开始…' : '确认整批 · ' + money(quote.reserveCeiling, quote.currency)}
            </button>
          </footer>
        </div>
      )}
    </section>
  );
}

function failureTitle(code: string): string {
  switch (code) {
    case 'BUDGET_EXCEEDED': return '超出项目预算';
    case 'REQUOTE_REQUIRED': return '报价已失效，需要重新报价';
    case 'QUOTE_CURRENCY_CONFLICT': return '所选路由计价货币不一致';
    case 'SKILL_UNAVAILABLE': return 'Skill 包不可用';
    case 'SHOT_OVERRIDE_REASON_REQUIRED': return '按镜覆盖缺少原因';
    case 'SHOT_OVERRIDE_SKIP_UNKNOWN': return '按镜覆盖跳过了未选的 Skill';
    case 'SHOT_OVERRIDE_INVALID': return '按镜覆盖参数无效';
    case 'SHOT_RANGE_EMPTY': return '至少选 1 个镜头';
    case 'SHOT_NOT_FOUND': return '所选镜头不在本项目内';
    case 'INPUT_MISSING': return '缺少必要输入';
    case 'QUOTE_ALREADY_CONFIRMED': return '这份报价已经确认过了';
    default: return '报价未生成';
  }
}

/**
 * Quote items carry the manifest's short skill id ("board"), while the skills list exposes the
 * namespaced package id ("builtin.board"), so the title is resolved through the frozen nodes that
 * map one to the other. The fallback is the skill id itself, never a guess.
 */
function skillTitle(skills: Skill[], quote: FrozenQuote, skillId: string): string {
  const node = quote.nodes.find((entry) => entry.skillId === skillId);
  const packageId = node?.skillPackageId ?? skillId;
  const match = skills.find((skill) => skill.packageId === packageId || skill.effective.id === packageId);
  return match?.title ?? skillId;
}

function batchSafeTotal(quote: FrozenQuote | null): number {
  if (quote === null) return 0;
  return quote.reserveCeiling;
}

/** Identity of the selection a server quote was priced from, including normalized overrides. */
function keyOfQuote(quote: FrozenQuote, fallbackShotIds: string[]): string {
  const inputs = quote.selectionInputs;
  if (inputs === null) return selectionKey(quote.selection.map((s) => s.packageId), fallbackShotIds, {});
  const overrides: Record<string, ShotOverrideInput> = {};
  for (const shotId of Object.keys(inputs.shotOverrides ?? {})) {
    const entry = inputs.shotOverrides?.[shotId];
    if (entry !== undefined) overrides[shotId] = { reason: entry.reason, skipPackageIds: entry.skipPackageIds, durationSeconds: entry.durationSeconds };
  }
  return selectionKey(inputs.packageIds, inputs.shotIds, overrides);
}
