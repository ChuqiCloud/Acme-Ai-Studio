import { useEffect, useRef, useState, type JSX } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { shortTime } from '../lib/format';
import { useConversationEvents, useMessages } from '../lib/useConversation';
import type { PlanningEnvelope, Turn } from '../lib/types';

interface ChatPanelProps {
  conversationId: string;
  planning: PlanningEnvelope | undefined;
}

/**
 * Normal-mode chat: history on the left of each row, one composer at the bottom.
 *
 * The composer refuses to send while the Agent is switched off or paid planning is unavailable,
 * because the server would answer those turns with a 409 that has already consumed the message
 * id. Turning that refusal into a disabled composer keeps the conversation history honest.
 */
export function ChatPanel({ conversationId, planning }: ChatPanelProps): JSX.Element {
  const queryClient = useQueryClient();
  const { messages } = useMessages(conversationId);
  const [draft, setDraft] = useState('');
  const [activeTurn, setActiveTurn] = useState(false);
  const [turnError, setTurnError] = useState<string | null>(null);
  const stream = useConversationEvents(conversationId, activeTurn);
  const bottom = useRef<HTMLDivElement>(null);
  const closed = planning !== undefined && (!planning.agentEnabled || !planning.subscription.paidAllowed || !planning.conversationBudget.allowed);

  const send = useMutation({
    mutationFn: async (text: string) => api.sendMessage(conversationId, clientMessageId(), text),
    onSuccess: () => {
      setDraft('');
      setActiveTurn(true);
      setTurnError(null);
      void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['plans', conversationId] });
    },
    onError: (error: unknown) => {
      setActiveTurn(false);
      if (error instanceof ApiError) {
        const payload = error.details as { code?: string } | null;
        setTurnError(
          payload?.code === 'AGENT_DISABLED'
            ? '实例已关闭 Agent，无法继续对话。'
            : payload?.code === 'PLANNING_ROUTE_NOT_CONFIGURED'
              ? '管理员尚未配置付费规划路由。'
              : error.message,
        );
        void queryClient.invalidateQueries({ queryKey: ['planning', conversationId] });
      } else {
        setTurnError('发送失败');
      }
    },
  });

  const cancel = useMutation({
    mutationFn: async (turn: Turn) => api.cancelTurn(conversationId, turn.id),
    onSuccess: () => {
      setActiveTurn(false);
      void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
    },
  });

  // A settled turn refreshes the message list once, so the assistant row replaces the live bubble.
  const settled = stream.events.some((e) => e.type === 'turn_completed' || e.type === 'turn_failed' || e.type === 'turn_cancelled' || e.type === 'planning_blocked');
  useEffect(() => {
    if (!activeTurn || !settled) return;
    setActiveTurn(false);
    void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
    void queryClient.invalidateQueries({ queryKey: ['plans', conversationId] });
  }, [activeTurn, settled, queryClient, conversationId]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, stream.streamed]);

  const runningTurnId = stream.events.filter((e) => e.type === 'turn_started').at(-1)?.turnId ?? null;
  // Once the turn is persisted as a message, the live bubble must disappear: the event log replays
  // from seq 0 after a reload, so deltas of a finished turn would otherwise render twice.
  const lastTurnId = stream.events.filter((e) => e.type === 'turn_started').at(-1)?.turnId ?? null;
  const persisted = lastTurnId !== null && messages.some((message) => message.turnId === lastTurnId && message.role === 'assistant');
  const blocked = stream.events.find((e) => e.type === 'planning_blocked');

  return (
    <section className="chat" aria-label="普通模式对话">
      <div className="chatlog">
        {messages.length === 0 && stream.streamed.length === 0 ? (
          <p className="empty">
            用一句话说清这一集要做什么，例如“把第 1 到第 3 镜做成夜戏，先出分镜再出视频”。
            我会先给计划，再给一张可以直接确认的报价。
          </p>
        ) : null}
        {messages.map((message) =>
          message.role === 'tool' || message.role === 'system' ? null : (
            <article key={message.id} className={'bubble ' + message.role}>
              <header>
                <b>{message.role === 'user' ? '我' : 'Agent'}</b>
                <time>{shortTime(message.createdAt)}</time>
              </header>
              <p>{message.content}</p>
            </article>
          ),
        )}
        {stream.streamed.length > 0 && !persisted ? (
          <article className="bubble assistant live">
            <header>
              <b>Agent</b>
              <time>{stream.streaming ? '正在写…' : '已完成'}</time>
            </header>
            <p>{stream.streamed}</p>
          </article>
        ) : null}
        {stream.streaming && !persisted && stream.streamed.length === 0 ? (
          <p className="working">Agent 正在读取项目上下文…</p>
        ) : null}
        {blocked === undefined ? null : (
          <p className="error" role="alert">
            {String((blocked.payload as { message?: unknown }).message ?? '本轮被拒绝')}
          </p>
        )}
        {turnError === null ? null : <p className="error" role="alert">{turnError}</p>}
        <div ref={bottom} />
      </div>

      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft.trim().length === 0 || send.isPending || closed) return;
          send.mutate(draft.trim());
        }}
      >
        <textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              if (draft.trim().length > 0 && !send.isPending && !closed) send.mutate(draft.trim());
            }
          }}
          placeholder={closed ? 'Agent 当前不可用' : '描述这一集要做什么，Enter 发送，Shift+Enter 换行'}
          disabled={closed}
          rows={3}
          aria-label="对话输入"
        />
        <div className="composerbar">
          <span className={closed ? 'warn' : 'muted'}>
            {planning === undefined
              ? '读取规划配置…'
              : !planning.agentEnabled
                ? '实例已关闭 Agent'
                : !planning.subscription.paidAllowed
                  ? '付费规划未配置：' + (planning.subscription.disabledReason ?? '未知原因')
                  : !planning.conversationBudget.allowed
                    ? '本对话预算已用尽'
                    : '规划成本 ' + planning.conversationPlanningCostMinor + ' 分'}
          </span>
          {activeTurn && runningTurnId !== null ? (
            <button
              type="button"
              className="flat"
              onClick={() => cancel.mutate({ id: runningTurnId } as Turn)}
              disabled={cancel.isPending}
            >
              停止
            </button>
          ) : null}
          <button className="solid" type="submit" disabled={closed || send.isPending || draft.trim().length === 0}>
            {send.isPending ? '发送中…' : '发送'}
          </button>
        </div>
      </form>
    </section>
  );
}

let counter = 0;

/** A stable idempotency key per send: a retry of the same click must not create a second turn. */
function clientMessageId(): string {
  counter += 1;
  return 'web-' + Date.now().toString(36) + '-' + counter.toString(36);
}
