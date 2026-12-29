import { useMemo, useState, type JSX } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { expiryLabel, money, percent, quoteBySkill, shortTime } from '../lib/format';
import { suggestNarrowing } from '../lib/narrow';
import type { BudgetSummary, FrozenQuote, Shot, Skill } from '../lib/types';
import { useStudio } from '../state/store';

interface QuoteCardProps {
  projectId: string;
  skills: Skill[];
  shots: Shot[];
  budget: BudgetSummary | undefined;
  scopeShotIds: string[];
  scopeMode: 'project' | 'shots';
}

/**
 * The plan quote card (task P2-08).
 *
 * It is the only surface that spends money, and it does so exactly once: the user ticks skills and
 * a shot range, sees the frozen per-node price, may narrow the range when the price does not fit
 * the remaining budget, re-prices after any change, and then confirms the whole batch with one
 * click. Subsequent per-node approval does not exist by design — the server reserves the batch
 * atomically against the quote digest and the idempotency key, so the card never asks twice.
 */
export function QuoteCard({ projectId, skills, shots, budget, scopeShotIds, scopeMode }: QuoteCardProps): JSX.Element {
  const queryClient = useQueryClient();
  const selection = useStudio((state) => state.selection);
  const togglePackage = useStudio((state) => state.togglePackage);
  const quoted = useStudio((state) => state.quoted);
  const setQuote = useStudio((state) => state.setQuote);
  const pricedKey = useStudio((state) => state.pricedKey);
  const setPricedKey = useStudio((state) => state.setPricedKey);
  const resetQuote = useStudio((state) => state.resetQuote);
  const confirmKey = useStudio((state) => state.confirmKey);
  const setConfirmKey = useStudio((state) => state.setConfirmKey);
  const setBatch = useStudio((state) => state.setBatch);
  const setNotice = useStudio((state) => state.setNotice);
  const [showAllShots, setShowAllShots] = useState(false);
  const [narrowing, setNarrowing] = useState(false);

  const quote = quoted.quote;
  const effectiveShotIds = selection.shotIds === null ? scopeShotIds : selection.shotIds;
  const scopedShots = useMemo(
    () => (scopeMode === 'shots' ? shots.filter((shot) => scopeShotIds.includes(shot.id)) : shots),
    [shots, scopeShotIds, scopeMode],
  );
  const visibleShots = showAllShots ? scopedShots : scopedShots.slice(0, 6);

  const price = useMutation({
    mutationFn: async (input: { packageIds: string[]; shotIds: string[] | null }) =>
      api.quote(projectId, {
        packageIds: input.packageIds,
        ...(input.shotIds !== null && input.shotIds.length > 0 ? { shotIds: input.shotIds } : {}),
      }),
    onMutate: () => setQuote({ pending: true, failure: null }),
    onSuccess: (next) => {
      setQuote({ quote: next, failure: null, pending: false, repriced: quote !== null });
      setPricedKey(next.selectionInputs === null
        ? selectionKey(selection.packageIds, effectiveShotIds)
        : selectionKey(next.selectionInputs.packageIds, next.selectionInputs.shotIds ?? next.selectionInputs.scopeShotIds));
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
      setPricedKey(next.selectionInputs === null
        ? pricedKey
        : selectionKey(next.selectionInputs.packageIds, next.selectionInputs.shotIds ?? next.selectionInputs.scopeShotIds));
      setNotice('已按当前单价与权限重新报价，旧报价作废，原链路内容未变。');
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
      const key = confirmKey ?? 'web-confirm-' + target.id;
      setConfirmKey(key);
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
  // The refusal lists only priced items, so the suggestion is derived from those item keys; it is
  // re-checked by the server on the next quote, which remains the authority on the price.
  const suggestedShotIds = useMemo(
    () => (overflow === null ? null : suggestNarrowing(overflow, effectiveShotIds)),
    [overflow, effectiveShotIds],
  );

  // A quote is only trustworthy for the ticks it was priced from: changing a skill or the range
  // makes it stale, and the card says so instead of letting the old total look current.
  const currentKey = selectionKey(selection.packageIds, effectiveShotIds);
  const stale = quote !== null && pricedKey !== null && pricedKey !== currentKey;
  const canConfirm = quote !== null && quote.status === 'open' && !stale && !confirm.isPending;
  const canPrice = selection.packageIds.length > 0 && !price.isPending;
  const settledAmount = batchSafeTotal(quote);

  return (
    <section className="quote" aria-label="计划报价">
      <header>
        <h2>计划与报价</h2>
        <span className="muted">
          {scopeMode === 'shots' ? '镜头范围：本对话限定的 ' + scopeShotIds.length + ' 镜' : '镜头范围：整个项目'}
        </span>
      </header>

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
                  <input type="checkbox" checked={checked} onChange={() => togglePackage(skill.packageId)} />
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
          <span className="muted">
            {selection.shotIds === null
              ? '默认：对话范围 ' + effectiveShotIds.length + ' 镜'
              : '已缩小到 ' + selection.shotIds.length + ' 镜'}
          </span>
        </div>
        {scopeMode === 'shots' ? (
          <p className="muted">本对话锁定在这 {scopeShotIds.length} 镜内；你只能在这个范围内再缩小，不能越界。</p>
        ) : null}
        <ul className="shotpick">
              {visibleShots.map((shot) => (
                <li key={shot.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={selection.shotIds !== null && selection.shotIds.includes(shot.id)}
                      onChange={() => useStudio.getState().toggleShot(shot.id)}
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
                onClick={() => {
                  useStudio.getState().setSelection({ shotIds: null });
                  resetQuote();
                }}
              >
                取消缩小，恢复对话范围
              </button>
            </div>
      </div>

      <div className="actions">
        <button
          className="solid"
          type="button"
          disabled={!canPrice}
          onClick={() => price.mutate({ packageIds: selection.packageIds, shotIds: selection.shotIds })}
        >
          {price.isPending ? '计算中…' : quoted.repriced ? '按新选择重新报价' : '生成报价'}
        </button>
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
                      price.mutate({ packageIds: selection.packageIds, shotIds: suggestedShotIds.remaining });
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

      {quote === null ? null : (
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
            报价时预算：上限 {money(quote.budget.budgetLimit, quote.currency)} · 已用 {money(quote.budget.committed, quote.currency)}
            {' '}· 可用 {money(quote.budget.available, quote.currency)} · 使用率 {percent(quote.budget.budgetLimit === 0 ? 0 : quote.budget.committed / quote.budget.budgetLimit)}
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

/** Identity of a selection: the ticked skills plus the exact shot range they were priced for. */
function selectionKey(packageIds: string[], shotIds: string[]): string {
  return [...packageIds].sort().join(',') + '|' + [...shotIds].sort().join(',');
}
