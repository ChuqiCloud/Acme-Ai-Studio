import type { JSX } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { shortTime } from '../lib/format';
import type { Plan } from '../lib/types';
import { useStudio } from '../state/store';

interface PlanCardProps {
  conversationId: string;
  plans: Plan[];
}

interface SkillPlanContent {
  kind?: unknown;
  goal?: unknown;
  skillPackageIds?: unknown;
}

/**
 * The Agent's draft plan. Accepting a plan is only a workflow acknowledgement — it never reserves
 * budget and never submits work. The quote card below it is the only place that spends money, so
 * the two are visually separated and the accept button says what it does not do.
 */
export function PlanCard({ conversationId, plans }: PlanCardProps): JSX.Element | null {
  const queryClient = useQueryClient();
  const setSelection = useStudio((state) => state.setSelection);
  const selection = useStudio((state) => state.selection);
  const setNotice = useStudio((state) => state.setNotice);
  const latest = [...plans].reverse().find((plan) => plan.status !== 'superseded') ?? null;

  const accept = useMutation({
    mutationFn: async (plan: Plan) => api.acceptPlan(conversationId, plan.id),
    onSuccess: () => {
      setNotice('计划已确认。它只代表你认可这个方向，尚未占用预算。');
      void queryClient.invalidateQueries({ queryKey: ['plans', conversationId] });
    },
  });

  if (latest === null) return null;
  const content = latest.content as SkillPlanContent;
  const goal = typeof content.goal === 'string' ? content.goal : null;
  const packages = Array.isArray(content.skillPackageIds)
    ? content.skillPackageIds.filter((v): v is string => typeof v === 'string')
    : [];
  const kind = typeof content.kind === 'string' ? content.kind : 'plan';
  const sameSelection = selection.packageIds.length === packages.length
    && packages.every((id) => selection.packageIds.includes(id));

  return (
    <section className={'plan ' + latest.status} aria-label="Agent 计划">
      <header>
        <h2>计划 <small>v{latest.version} · {shortTime(latest.createdAt)}</small></h2>
        <span className={'chip ' + latest.status}>
          {latest.status === 'accepted' ? '已确认' : latest.status === 'superseded' ? '已被取代' : '草稿'}
        </span>
      </header>
      {goal === null ? null : <p className="goal">{goal}</p>}
      {packages.length > 0 ? (
        <p className="muted">
          使用 Skill：{packages.join('、')}
          {sameSelection ? null : (
            <button
              type="button"
              className="link"
              onClick={() => setSelection({ packageIds: packages })}
            >
              带入报价清单
            </button>
          )}
        </p>
      ) : (
        <p className="muted">这是一份{kind === 'skill_plan' ? 'Skill 计划' : '产出计划'}草稿，尚未指定 Skill 包；可在下方报价卡中直接勾选。</p>
      )}
      {latest.status === 'draft' ? (
        <footer>
          <button className="flat" type="button" onClick={() => accept.mutate(latest)} disabled={accept.isPending}>
            {accept.isPending ? '确认中…' : '认可这份计划（不扣费）'}
          </button>
        </footer>
      ) : null}
    </section>
  );
}
