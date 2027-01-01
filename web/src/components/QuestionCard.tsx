import { useMemo, useState, type JSX } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { QuestionCardData } from '../lib/types';

export function QuestionCard({
  card,
  projectId,
  conversationId,
  compact = false,
}: {
  card: QuestionCardData;
  projectId: string;
  conversationId: string;
  compact?: boolean;
}): JSX.Element {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<Record<string, string[]>>(() => card.answers || {});
  const [custom, setCustom] = useState<Record<string, string>>(() => card.customInputs || {});
  const [localMsg, setLocalMsg] = useState<string | null>(null);

  const pending = card.status === 'pending';

  const answerMut = useMutation({
    mutationFn: async (mode: 'answer' | 'skip') => {
      const res = mode === 'skip'
        ? await api.answerQuestionCard(conversationId, card.id, { action: 'skip' })
        : await api.answerQuestionCard(conversationId, card.id, { answers: selected, customInputs: custom });
      return res;
    },
    onSuccess: (res) => {
      if (res.turnId) {
        // Trigger transcript polling by invalidating turns/messages so the new running turn appears
        void queryClient.invalidateQueries({ queryKey: ['turns', conversationId] });
        void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
      }
      void queryClient.invalidateQueries({ queryKey: ['question-cards', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['creative-brief', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      setLocalMsg(res.turnStarted ? '已提交，AI 正在根据你的选择继续创作…' : (res.card.status === 'skipped' ? '已跳过，定位已记录。' : '已保存你的选择并更新创作定位。'));
    },
    onError: (err) => {
      setLocalMsg('提交失败：' + (err instanceof Error ? err.message : String(err)));
    },
  });

  const toggleOption = (qid: string, optId: string, multi?: boolean): void => {
    if (!pending || answerMut.isPending) return;
    setSelected((prev) => {
      const cur = prev[qid] ?? [];
      const exists = cur.includes(optId);
      const next = multi ? (exists ? cur.filter((x) => x !== optId) : [...cur, optId]) : (exists ? [] : [optId]);
      return { ...prev, [qid]: next };
    });
  };

  const hasAnyAnswer = useMemo(() => {
    return card.questions.some((q) => (selected[q.id]?.length ?? 0) > 0 || (custom[q.id] ?? '').trim().length > 0);
  }, [card.questions, selected, custom]);

  const summaryText = useMemo(() => {
    if (card.status === 'skipped') return '已跳过提问，由 AI 按专业推荐方案继续推进。';
    return card.questions.map((q) => {
      const vals = (card.answers[q.id] ?? []).map((id) => q.options.find((o) => o.id === id)?.label ?? id);
      const c = card.customInputs[q.id];
      if (c) vals.push(c);
      return q.question + ' → ' + (vals.join('、') || '默认');
    }).join('；');
  }, [card]);

  if (!pending) {
    return (
      <div className={'bq-card is-settled ' + (card.status === 'skipped' ? 'is-skipped' : 'is-answered')} data-testid="question-card" data-status={card.status}>
        <div className="bq-head">
          <span className="bq-badge">{card.status === 'answered' ? '✓ 已回答' : '已跳过'}</span>
          <b className="bq-title">{card.title}</b>
        </div>
        <div className="bq-settled-summary">{summaryText}</div>
      </div>
    );
  }

  return (
    <div className={'bq-card is-pending' + (compact ? ' is-compact' : '')} data-testid="question-card" data-status="pending" data-question-id={card.id}>
      <div className="bq-head">
        <span className="bq-spark" aria-hidden="true">✦</span>
        <b className="bq-title">{card.title}</b>
        <span className="bq-tag">{card.questions.length} 个问题 · 点选即可</span>
      </div>
      {card.contextText ? <p className="bq-context">{card.contextText}</p> : null}
      <div className="bq-questions">
        {card.questions.map((q, qi) => {
          const cur = selected[q.id] ?? [];
          return (
            <div key={q.id} className="bq-q" data-testid={'bq-q-' + q.id}>
              <div className="bq-q-title">
                <span className="bq-q-no">{qi + 1}</span>
                <span>{q.question}</span>
                <small className="bq-q-mode">{q.multi ? '可多选' : '单选'}</small>
              </div>
              {q.options.length > 0 ? (
                <div className="bq-options">
                  {q.options.map((o) => {
                    const active = cur.includes(o.id);
                    return (
                      <button
                        key={o.id}
                        type="button"
                        className={'bq-opt' + (active ? ' is-active' : '') + (o.recommended ? ' is-rec' : '')}
                        aria-pressed={active}
                        data-testid={'bq-opt-' + q.id + '-' + o.id}
                        onClick={() => toggleOption(q.id, o.id, q.multi)}
                      >
                        <span className="bq-opt-top">
                          <span className={'bq-check' + (q.multi ? ' is-box' : '')} aria-hidden="true">{active ? (q.multi ? '✓' : '●') : (q.multi ? '' : '○')}</span>
                          <span className="bq-opt-label">{o.label}</span>
                          {o.recommended ? <span className="bq-rec-badge">推荐</span> : null}
                        </span>
                        {o.description ? <small className="bq-opt-desc">{o.description}</small> : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
              {q.allowCustom !== false ? (
                <input
                  type="text"
                  className="bq-custom-input"
                  placeholder="有其他想法？可直接补充说明…"
                  aria-label={'自定义补充：' + q.question}
                  data-testid={'bq-custom-' + q.id}
                  value={custom[q.id] ?? ''}
                  maxLength={500}
                  onChange={(e) => setCustom((prev) => ({ ...prev, [q.id]: e.target.value }))}
                />
              ) : null}
            </div>
          );
        })}
      </div>
      {localMsg ? <div className={'bq-msg' + (localMsg.startsWith('提交失败') ? ' is-err' : '')} role="status">{localMsg}</div> : null}
      <div className="bq-actions">
        <button
          type="button"
          className="solid bq-submit"
          disabled={answerMut.isPending || !hasAnyAnswer}
          data-testid="question-card-submit"
          onClick={() => answerMut.mutate('answer')}
        >
          {answerMut.isPending ? '提交中…' : '提交选择并继续创作 →'}
        </button>
        <button
          type="button"
          className="flat bq-skip"
          disabled={answerMut.isPending}
          data-testid="question-card-skip"
          title="不逐项填写，让 AI 按专业判断自动完善定位并直接开始创作"
          onClick={() => answerMut.mutate('skip')}
        >
          跳过，按你推荐方案来
        </button>
      </div>
    </div>
  );
}
