/**
 * 记忆库召回结果的整理（纯函数）。
 *
 * 记忆库是 MemoryConstellations 那套：`POST /api/recall` 收 `{query, limit}`，
 * 回 `{success, count, formatted}`。这里只管两件事：怎么判断「这次召回算数」，
 * 以及在塞进提示词之前把它裁到预算内。
 */

/**
 * 召回从哪儿取。刻意做成三选一，而不是默认「装了 MC 才有」：
 * - off      不查；
 * - http     任何兼容 `POST /api/recall` 的服务（MC 是其中一种）；
 * - aurabot  走 dsh-aurabot-qq 的 memory 模块（`recallAsync`），不需要填地址，也不需要 MC。
 */
export type RecallSource = 'off' | 'http' | 'aurabot';

export const RECALL_SOURCES: readonly RecallSource[] = ['off', 'http', 'aurabot'];

/** 旧配置只有 `recallEnabled` + `recallUrl`：开着且填了地址就落到 http，其余一律 off。 */
export function normalizeRecallSource(raw: unknown, legacyEnabled?: unknown, url?: unknown): RecallSource {
  if (raw === 'off' || raw === 'http' || raw === 'aurabot') return raw;
  if (legacyEnabled === true && String(url ?? '').trim() !== '') return 'http';
  return 'off';
}

export interface RecallPayload {
  success?: unknown;
  count?: unknown;
  formatted?: unknown;
}

/** 召回失败、没命中、或内容为空都返回空串——空串等于「这轮没有记忆可看」。 */
export function formatRecall(data: unknown, maxChars: number): string {
  if (data === null || typeof data !== 'object') return '';
  const payload = data as RecallPayload;
  if (payload.success !== true) return '';
  if (!(Number(payload.count) > 0)) return '';
  const body = String(payload.formatted ?? '').trim();
  if (body === '') return '';
  return body.slice(0, Math.max(0, Math.trunc(maxChars)));
}

const TECHNICAL_WAKE_NOTE_RE = /^(?:roll\s+hit\b|manual\b|timer\b|forced?\b|scheduled\b|p\s*=\s*\d)/i;

/** 识别自主调度器内部生成的触发说明（如 "roll hit at p=0.500"），避免拿技术字样去查记忆库。 */
export function isTechnicalWakeNote(note: string): boolean {
  return TECHNICAL_WAKE_NOTE_RE.test(note.trim());
}

/**
 * 召回用的那句话。优先用这一轮排到眼前的候选，没有就退回台账里的头几条；
 * 同时纳入最近完成的运行摘要（最新优先），避免连续唤醒只围绕静态旧条目反复命中无关记忆。
 * 两样都空时仅在 note 非调度技术说明的前提下兜底使用。
 */
export function recallQuery(input: {
  candidates?: readonly { text: string }[];
  openIntents?: readonly { text: string }[];
  recentNotes?: readonly string[];
  note?: string;
  maxChars?: number;
}): string {
  const limit = Math.max(20, Math.trunc(input.maxChars ?? 240));
  const parts: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (raw: string): void => {
    const text = raw.trim();
    if (text === '' || seen.has(text)) return;
    seen.add(text);
    parts.push(text);
  };
  const source = input.candidates !== undefined && input.candidates.length > 0 ? input.candidates : (input.openIntents ?? []);
  for (const item of source.slice(0, 3)) {
    pushUnique(item.text);
  }
  const recent = [...(input.recentNotes ?? [])].reverse();
  if (parts.length === 0) {
    for (const item of recent) {
      pushUnique(item);
      if (parts.length >= 2) break;
    }
  } else if (parts.length < 3) {
    for (const item of recent) {
      const prevLen = parts.length;
      pushUnique(item);
      if (parts.length > prevLen) break;
    }
  }
  if (parts.length === 0 && input.note !== undefined) {
    const note = input.note.trim();
    if (note !== '' && !isTechnicalWakeNote(note)) pushUnique(note);
  }
  return parts.join('；').slice(0, limit);
}
