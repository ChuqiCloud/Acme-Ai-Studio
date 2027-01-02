import type { ApiErrorEnvelope } from './types';

/**
 * User-facing messages for server error envelopes (P4-03). Severity and retryability are
 * derived from the stable error code, never from a message string, so a re-worded server reply
 * still maps to the right phone state.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detailCode: string | null;
  readonly requestId: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, requestId: string, details: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
    this.detailCode = typeof details === 'object' && details !== null && typeof (details as { code?: unknown }).code === 'string'
      ? (details as { code: string }).code
      : null;
  }
}

export function parseErrorEnvelope(text: string): { code: string; message: string; requestId: string; details: unknown } | null {
  if (text.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const env = parsed as ApiErrorEnvelope | null;
  const err = env?.error;
  if (err === undefined || err === null || typeof err.code !== 'string') return null;
  return {
    code: err.code,
    message: typeof err.message === 'string' ? err.message : '',
    requestId: typeof err.requestId === 'string' ? err.requestId : '',
    details: err.details,
  };
}

export function apiErrorFromResponse(status: number, text: string): ApiError {
  const env = parseErrorEnvelope(text);
  if (env === null) return new ApiError(status, 'HTTP_' + status, '请求失败（' + status + '）', '', null);
  return new ApiError(status, env.code, env.message.length > 0 ? env.message : '请求失败（' + status + '）', env.requestId, env.details);
}

/** True for transient transport/server failures where retrying makes sense (not 4xx logic errors). */
export function isRetryableStatus(status: number): boolean {
  return status === 0 || status === 429 || status >= 500;
}

/** Short Chinese message for a failed phone operation. Pairing gets dedicated copy. */
export function describeApiError(error: unknown): string {
  if (!(error instanceof ApiError)) {
    if (error instanceof Error && error.message.length > 0) return '网络异常：' + error.message;
    return '网络异常，请检查实例地址和网络后重试';
  }
  if (error.detailCode === 'PAIRING_CODE_INVALID') return '配对码无效或已过期，请在电脑上重新生成';
  if (error.detailCode === 'PAIRING_RATE_LIMITED' || error.code === 'RATE_LIMITED') return '尝试次数过多，请一分钟后再试';
  if (error.code === 'UNAUTHORIZED') return '登录已失效，请重新配对或登录';
  if (error.code === 'FORBIDDEN') return error.detailCode === 'CSRF_INVALID' ? '会话校验失败，请重新登录' : '没有权限执行该操作';
  if (error.detailCode === 'REVIEW_VERSION_CHANGED') return '镜头版本已更新，请刷新后重新核对';
  if (error.detailCode === 'REVIEW_IDEMPOTENCY_KEY_REUSED') return '这个草稿已用于另一条内容，请重新填写';
  if (error.detailCode === 'ADOPTION_CONFLICT') return '镜头采纳版本已更新，请刷新后重试';
  if (error.detailCode === 'ADOPTION_UNCHANGED') return '这个候选已经是当前采纳版本';
  if (error.detailCode === 'CANDIDATE_NOT_READY') return '候选尚未就绪，暂时无法采纳';
  if (error.detailCode === 'CANDIDATE_NOT_IN_SHOT') return '这个候选不属于当前镜头';
  if (error.detailCode === 'SHOT_NOT_FOUND') return '镜头不存在或已被移除';
  if (error.code === 'REQUOTE_REQUIRED') return '报价条款已变化，需要重新报价后再确认';
  if (error.code === 'BUDGET_EXCEEDED') return '项目预算不足，无法确认这份报价';
  if (error.detailCode === 'IDEMPOTENCY_KEY_REUSED') return '这次确认的幂等键已用于另一份报价，请刷新后重试';
  if (error.detailCode === 'ACTOR_MISMATCH') return '这份报价由其他账号冻结，只能由该账号确认';
  if (error.detailCode === 'QUOTE_ALREADY_CONFIRMED') return '这份报价已经确认过了';
  if (error.detailCode === 'QUOTE_NOT_OPEN') return '这份报价已失效或已被替换';
  if (error.detailCode === 'QUOTE_EMPTY') return '这份报价没有可执行的工作';
  if (error.detailCode === 'QUOTE_ZERO_COST') return '零金额报价无需预留预算';
  if (error.code === 'NOT_FOUND') return '内容不存在或已被移除';
  if (error.code === 'CONFLICT') return '操作与当前状态冲突，请刷新后重试';
  if (error.code === 'VALIDATION_FAILED') return error.message.length > 0 ? error.message : '请求参数不正确';
  if (error.code === 'CHECKSUM_MISMATCH') return '文件校验不一致，请重新上传这一块';
  if (error.code === 'PAYLOAD_TOO_LARGE') return '文件过大，超过上传上限';
  if (error.code === 'UPSTREAM_UNAVAILABLE') return '服务暂时不可用，请稍后重试';
  if (error.code === 'RATE_LIMITED') return '操作过于频繁，请稍后再试';
  return error.message.length > 0 ? error.message : '请求失败（' + error.status + '）';
}

/** Whether the phone should offer a "重试" button for a failed call. */
export function shouldOfferRetry(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return isRetryableStatus(error.status);
}
