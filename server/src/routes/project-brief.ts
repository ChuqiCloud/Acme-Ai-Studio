import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import type { Actor } from '../domain/identity.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import {
  BRIEF_CATEGORIES, ASPECT_CHOICES, computeBriefCompleteness, describeQuestionAnswersForTurn,
  getProjectCreativeBrief, saveProjectCreativeBrief, listQuestionCards, getQuestionCard, normalizeBriefCategoryValue,
} from '../domain/project-brief.js';
import { requireProjectPermission } from '../domain/projects.js';
import {
  createTurn, requireConversationAccess, listTurns, appendEvent, appendMessage, type ConversationRecord,
} from '../domain/conversations.js';
import { startConversationTurnInBackground, type ConversationRouteOptions } from './conversations.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

async function buildBriefResponse(database: Database, projectId: string) {
  const { brief, explicit, updatedAt } = await getProjectCreativeBrief(database, projectId);
  const completeness = computeBriefCompleteness(brief);
  return {
    brief, completeness, explicit, updatedAt,
    categories: BRIEF_CATEGORIES,
    aspectChoices: ASPECT_CHOICES,
  };
}

function buildAnswerPrompt(card: import('../domain/project-brief.js').QuestionCardRecord, skipped: boolean): string {
  if (skipped) {
    return [
      '刚才「' + card.title + '」这几个问题我就不逐项填了，按你推荐的专业方案来吧。',
      '（请结合当前项目创作定位用 update_project_brief 记下你选定的专业默认值，然后直接开始推进创作，不要再为同样的问题反复追问。）',
    ].join('\n');
  }
  return [
    '关于「' + card.title + '」，我的选择是：',
    describeQuestionAnswersForTurn(card),
    '',
    '请按我上面选的方向用 update_project_brief 核对并补全创作定位，然后直接开始创作、给出具体成果，不要只复述选项，也不要重复问刚确认过的问题。',
  ].join('\n');
}

async function triggerContinuationTurn(
  database: Database,
  secretBox: SecretBox,
  options: ConversationRouteOptions,
  actor: Actor,
  conversation: ConversationRecord,
  text: string,
  questionId: string,
  mode: 'answered' | 'skipped',
) {
  // Append a system-readable assistant note so history reads cleanly even if model cannot run.
  await appendEvent(database, {
    conversationId: conversation.id, turnId: null, type: 'question_answered',
    payload: { questionId, mode },
  }).catch(() => undefined);

  const startNew = async () => {
    const created = await createTurn(database, actor, {
      conversationId: conversation.id,
      clientMessageId: 'qcard-' + questionId + '-' + mode,
      text,
    });
    if (created.replayed) {
      return { turnStarted: false, replayed: true, turn: created.turn };
    }
    await startConversationTurnInBackground(database, secretBox, options, created.turn, created.conversation, actor, conversation.id);
    return { turnStarted: true, turnId: created.turn.id, turn: created.turn };
  };

  const checkBusy = async (): Promise<boolean> => {
    const turns = await listTurns(database, conversation.id).catch(() => []);
    return turns.some((t) => !t.supersededAt && (t.status === 'queued' || t.status === 'running'));
  };

  try {
    if (await checkBusy()) {
      // Current turn is still wrapping up its closing message after calling ask_user_question.
      // Wait in background for it to finish (up to 45s) and then start the continuation turn automatically.
      void (async () => {
        for (let i = 0; i < 90; i += 1) {
          await new Promise((r) => setTimeout(r, 500));
          if (!(await checkBusy())) break;
        }
        await startNew().catch((e) => {
          console.warn('[question-card] deferred continuation failed:', e instanceof Error ? e.message : String(e));
        });
      })();
      return { turnStarted: false, turnScheduled: true as const };
    }
    return await startNew();
  } catch (err) {
    // Never fail answer persistence if AI continuation cannot start (e.g. no brain model configured yet).
    const msg = err instanceof Error ? err.message : String(err);
    await appendMessage(database, {
      conversationId: conversation.id, turnId: null, role: 'assistant',
      content: '已记录你的选择与创作定位，但自动续跑未启动：' + msg,
      contentJson: { text: '已记录你的选择与创作定位，但自动续跑未启动：' + msg },
    }).catch(() => undefined);
    return { turnStarted: false, reason: msg };
  }
}

export function registerProjectBriefRoutes(
  app: FastifyInstance,
  database: Database,
  secretBox: SecretBox,
  options: ConversationRouteOptions = {},
): void {
  app.get('/v1/projects/:projectId/creative-brief', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return buildBriefResponse(database, projectId);
  });

  app.put('/v1/projects/:projectId/creative-brief', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const patch = (typeof body.brief === 'object' && body.brief !== null ? body.brief : body) as Record<string, unknown>;
    const saved = await saveProjectCreativeBrief(database, actor, projectId, patch, {
      ...(body.replace === true ? { merge: false } : { merge: true }),
      ...(body.syncAspect === false ? { syncAspect: false } : {}),
    });
    return { ...saved, categories: BRIEF_CATEGORIES, aspectChoices: ASPECT_CHOICES };
  });

  app.get('/v1/conversations/:conversationId/questions', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    return { questions: await listQuestionCards(database, actor, conversationId) };
  });

  app.post('/v1/conversations/:conversationId/questions/:questionId/answer', async (request, reply) => {
    const actor = requireActor(request);
    const { conversationId, questionId } = request.params as { conversationId: string; questionId: string };
    const body = bodyObject(request.body);
    const card = await getQuestionCard(database, questionId);
    if (!card || card.conversationId !== conversationId) {
      throw new DomainError('NOT_FOUND', '提问卡不存在或不属于该对话', { questionId });
    }
    await requireProjectPermission(database, actor, card.projectId, 'content_write');

    if (card.status === 'answered' || card.status === 'skipped') {
      // Idempotent: re-submitting the same answered card never spawns duplicate paid LLM turns.
      return { card, alreadyAnswered: true, turnStarted: false };
    }

    const { conversation } = await requireConversationAccess(database, actor, conversationId, 'content_write');
    const nowIso = new Date().toISOString();

    if (body.action === 'skip') {
      const updSkip = await database.query(
        "UPDATE agent_question_card SET status = 'skipped', answered_by = ?, answered_at = ?, updated_at = ? WHERE id = ? AND status = 'pending' RETURNING id",
        [actor.userId, nowIso, nowIso, questionId],
      );
      if (updSkip.rows.length === 0) {
        return { card: (await getQuestionCard(database, questionId))!, alreadyAnswered: true, turnStarted: false };
      }
      const updated = (await getQuestionCard(database, questionId))!;
      const res = body.startTurn === false
        ? { turnStarted: false }
        : await triggerContinuationTurn(database, secretBox, options, actor, conversation, buildAnswerPrompt(updated, true), questionId, 'skipped');
      reply.code(200);
      return { card: updated, alreadyAnswered: false, ...res };
    }

    const rawAnswers = (typeof body.answers === 'object' && body.answers !== null && !Array.isArray(body.answers) ? body.answers : {}) as Record<string, unknown>;
    const rawCustom = (typeof body.customInputs === 'object' && body.customInputs !== null && !Array.isArray(body.customInputs) ? body.customInputs : {}) as Record<string, unknown>;
    const merged: Record<string, unknown> = {};
    for (const q of card.questions) {
      const vals = Array.isArray(rawAnswers[q.id])
        ? (rawAnswers[q.id] as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 8).map((s) => s.slice(0, 200))
        : [];
      merged[q.id] = vals;
      const rawC = rawCustom[q.id];
      const custom = typeof rawC === 'string' ? rawC.trim().slice(0, 500) : '';
      if (custom) merged[q.id + '__custom'] = custom;
    }

    const updAns = await database.query(
      "UPDATE agent_question_card SET status = 'answered', answers_json = ?, answered_by = ?, answered_at = ?, updated_at = ? WHERE id = ? AND status = 'pending' RETURNING id",
      [JSON.stringify(merged), actor.userId, nowIso, nowIso, questionId],
    );
    if (updAns.rows.length === 0) {
      return { card: (await getQuestionCard(database, questionId))!, alreadyAnswered: true, turnStarted: false };
    }

    // Auto-apply structured brief fields from question.field -> answer mapping.
    const autoPatch: Record<string, unknown> = { ...card.briefPatch };
    for (const q of card.questions) {
      if (!q.field) continue;
      const vals = (merged[q.id] as string[] | undefined) ?? [];
      const custom = typeof merged[q.id + '__custom'] === 'string' ? String(merged[q.id + '__custom']) : '';
      const labels = vals.map((optId) => {
        if (optId.startsWith('custom:')) return optId.slice(7);
        const opt = q.options.find((o) => o.id === optId);
        return opt ? opt.label.replace(/（[^）]*）$/, '').trim() || opt.label : optId;
      });
      if (q.field === 'aspect') {
        const m = (labels[0] || custom).match(/(\d+:\d+)/);
        if (m && m[1]) autoPatch.aspect = m[1];
      } else if (q.field === 'category' && labels[0]) {
        autoPatch.category = normalizeBriefCategoryValue(labels[0]);
        if (custom) autoPatch.subGenre = custom;
      } else if (labels.length > 0 || custom) {
        autoPatch[q.field] = q.multi ? [...labels, ...(custom ? [custom] : [])].join('；') : (custom ? (labels[0] ? labels[0] + '（补充：' + custom + '）' : custom) : (labels[0] || custom));
      }
    }
    await saveProjectCreativeBrief(database, actor, card.projectId, autoPatch, { merge: true });

    const updated = (await getQuestionCard(database, questionId))!;
    const res = body.startTurn === false
      ? { turnStarted: false }
      : await triggerContinuationTurn(database, secretBox, options, actor, conversation, buildAnswerPrompt(updated, false), questionId, 'answered');
    reply.code(200);
    return { card: updated, alreadyAnswered: false, ...res };
  });
}
