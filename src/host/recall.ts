import type { PreStepDecision } from '@deepseek-ai/dsh-agent';
import { boundContextSummary, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm';

import { formatRecall, type RecallSource } from '../core/recall.js';

export const RECALL_SOURCE_KIND = 'plugin:dsh-autonomy:recall';
export const PERSONA_REMINDER_SOURCE_KIND = 'plugin:dsh-autonomy:persona-reminder';
export const PERSONA_REMINDER_TEXT =
  '【开口前提醒】张口前先对照本会话最开头 system/message 里的人格与规则，直接对照，不要读文件。';

/**
 * 记忆库的只读客户端。
 *
 * 两种可取之处，选哪种由 `recallSource` 决定：
 * - `http`：任何兼容 `POST /api/recall` 的服务（MemoryConstellations 是其中一种）；
 * - `aurabot`：直接调 dsh-aurabot-qq 的 memory 模块 `recallAsync`，不必知道库在哪。
 * 两种都只读；失败一律返回空串（这轮就当没有记忆），但失败会记一条 warn。
 */

export interface RecallDeps {
  /** 这一轮从哪儿取：off / http / aurabot。 */
  source: () => RecallSource;
  /** aurabot 服务（`ctx.get('aurabot')`），只有 aurabot 源用得上。 */
  aurabot?: () => { call?: (input: { module: string; method: string; args?: unknown[] }) => Promise<unknown> } | undefined;
  url: () => string;
  limit: () => number;
  timeoutMs: () => number;
  maxChars: () => number;
  log?: { warn(message: string): void };
  fetchImpl?: typeof fetch;
}

export class MemoryRecall {
  readonly #deps: RecallDeps;

  constructor(deps: RecallDeps) {
    this.#deps = deps;
  }

  /** 失败一律返回空串（这轮就当没有记忆），但失败本身不再被吞掉。 */
  async recall(query: string): Promise<string> {
    const trimmed = query.trim();
    if (trimmed === '') return '';
    const source = this.#deps.source();
    if (source === 'off') return '';
    if (source === 'aurabot') return await this.#recallFromAurabot(trimmed);
    const url = this.#deps.url().trim();
    if (url === '') return '';
    const fetchImpl = this.#deps.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(200, this.#deps.timeoutMs()));
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: trimmed, limit: Math.min(Math.max(this.#deps.limit(), 1), 20) }),
        signal: controller.signal,
      });
      if (!response.ok) {
        this.#deps.log?.warn(`[autonomy] recall HTTP ${response.status} from ${url}`);
        return '';
      }
      const data = (await response.json().catch(() => null)) as unknown;
      return formatRecall(data, this.#deps.maxChars());
    } catch (error) {
      this.#deps.log?.warn(`[autonomy] recall failed (${error instanceof Error ? error.message : String(error)})`);
      return '';
    } finally {
      clearTimeout(timer);
    }
  }
  /** 走 dsh-aurabot-qq 的 memory 模块：它自己排序，我们只负责把命中拼成几行。 */
  async #recallFromAurabot(query: string): Promise<string> {
    const bridge = this.#deps.aurabot?.();
    if (bridge === undefined || typeof bridge.call !== 'function') return '';
    try {
      const payload = await bridge.call({
        module: 'memory',
        method: 'recallAsync',
        args: [query, { limit: Math.min(Math.max(this.#deps.limit(), 1), 8) }],
      });
      const hits = (payload as { result?: unknown } | undefined)?.result;
      if (!Array.isArray(hits)) return '';
      const lines: string[] = [];
      for (const hit of hits) {
        const text = String((hit as { it?: { text?: unknown } })?.it?.text ?? '').trim();
        if (text !== '') lines.push(`- ${text}`);
        if (lines.length >= 6) break;
      }
      const joined = lines.join('\n');
      const cap = this.#deps.maxChars();
      return joined.length > cap ? `${joined.slice(0, cap)}…` : joined;
    } catch (error) {
      this.#deps.log?.warn(`memory recall via dsh-aurabot-qq failed: ${error instanceof Error ? error.message : String(error)}`);
      return '';
    }
  }

}

/** 提取用户直接发送的文本，只看 source.kind === "user"，跳过自主唤醒与系统注入消息。 */
export function extractUserQueryText(messages: readonly UserMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if ((m.source as { kind?: unknown } | undefined)?.kind !== 'user') continue;
    const content = m.content as unknown;
    if (typeof content === 'string') {
      if (content.trim() !== '') parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (
        block !== null &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string'
      ) {
        const text = (block as { text: string }).text;
        if (text.trim() !== '') parts.push(text);
      }
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** 构造小房间首步自动召回上下文消息，使用独立 source.kind 避免触发 mc-inject 回填中断判定。 */
export function createRecallMessage(memories: string): UserMessage {
  const text = [
    '【记忆注入（仅为旧线索，与实证/当前对话/文件冲突时以实证为准，不得静默覆盖）】',
    memories,
  ].join('\n');
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: RECALL_SOURCE_KIND,
      form: 'notice',
      summary: boundContextSummary('记忆注入'),
    } as unknown as UserMessage['source'],
  });
}

const ANAPHORA_QUERY_RE = /(?:这事|这个|那个|这些|那些|它|刚才|上面|之前|怎么又|怎么每天|为什么又|还[没在]|不是早|当时|那条|那次)/;

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content.replace(/\s+/g, ' ').trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (
      block !== null &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      const text = (block as { text: string }).text.trim();
      if (text !== '') parts.push(text);
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** 从会话事件流倒序提取最近 1–2 条有效助手/真实用户文本，供跨轮指代问句补全检索主题。 */
export function extractRecentSessionContext(events: readonly unknown[], maxChars = 120): string {
  const cap = Math.max(20, Math.trunc(maxChars));
  const picked: string[] = [];
  let used = 0;
  for (let i = events.length - 1; i >= 0 && picked.length < 2 && used < cap; i--) {
    const ev = events[i];
    if (ev === null || typeof ev !== 'object') continue;
    const rec = ev as { type?: unknown; data?: unknown };
    const data = rec.data !== null && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : undefined;
    if (data === undefined) continue;

    let text = '';
    if (rec.type === 'assistant/message') {
      const msg = data['message'] !== null && typeof data['message'] === 'object' ? (data['message'] as Record<string, unknown>) : undefined;
      text = textFromContent(msg?.['content'] ?? data['content']);
    } else if (rec.type === 'user/message') {
      const msg = data['message'] !== null && typeof data['message'] === 'object' ? (data['message'] as Record<string, unknown>) : undefined;
      const srcObj = (data['source'] ?? msg?.['source']) as { kind?: unknown } | undefined;
      if (srcObj?.kind !== 'user') continue;
      text = textFromContent(data['content'] ?? msg?.['content']);
    } else {
      continue;
    }

    if (text === '') continue;
    const remain = cap - used - (picked.length > 0 ? 1 : 0);
    if (remain <= 0) break;
    const slice = text.length > remain ? text.slice(0, remain) : text;
    picked.unshift(slice);
    used += slice.length + (picked.length > 1 ? 1 : 0);
  }
  return picked.join(' ').trim();
}

/** 对短句或含指代/追问线索的用户消息拼接上一轮摘要，解决单轮检索丢主题词的问题。 */
export function buildContextualUserQuery(userText: string, recentContext: string, maxChars = 240): string {
  const base = userText.trim();
  const ctx = recentContext.trim();
  const cap = Math.max(20, Math.trunc(maxChars));
  if (base === '') return '';
  if (ctx === '') return base.slice(0, cap);
  if (base.length <= 36 || ANAPHORA_QUERY_RE.test(base)) {
    if (base.length >= cap) return base.slice(0, cap);
    const remain = cap - base.length - 1;
    if (remain <= 0) return base.slice(0, cap);
    return `${base} ${ctx.slice(0, remain)}`.trim();
  }
  return base.slice(0, cap);
}

export interface WakeRoomPreStepDeps {
  wakeSession: () => string;
  recall: (query: string) => Promise<string>;
  recentContext?: (agent: { session: { id: string } }) => string;
  personaReminderEnabled?: () => boolean;
  personaReminderText?: () => string;
  minChars?: number;
  log?: { info?(msg: string): void; debug?(msg: string): void; warn?(msg: string): void };
}

/** 构造小房间首步轻量人格对照提醒，使用独立 source.kind 避免触发 mc-inject 回填中断判定。 */
export function createPersonaReminderMessage(text = PERSONA_REMINDER_TEXT): UserMessage {
  const normalized = text.trim() || PERSONA_REMINDER_TEXT;
  return createUserMessage({
    content: [{ type: 'text', text: normalized }],
    source: {
      kind: PERSONA_REMINDER_SOURCE_KIND,
      form: 'notice',
      summary: boundContextSummary('人格对照提醒'),
    } as unknown as UserMessage['source'],
  });
}

/** 小房间每轮首步（step === 1）注入轻量人格对照提醒（覆盖网页直聊与自主唤醒），并在网页直聊时自动召回记忆库线索。 */
export function createWakeRoomPreStepHandler(deps: WakeRoomPreStepDeps) {
  return async (
    { agent, step, signal }: { agent: { session: { id: string } }; step: number; signal: AbortSignal },
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> => {
    const decision = await next();
    if (decision.kind !== 'enter' || signal.aborted || step !== 1) return decision;
    const room = deps.wakeSession().trim();
    if (!room || agent.session.id !== room) return decision;

    const extra: UserMessage[] = [];
    const hasReminder = decision.messages.some(
      (m) => (m.source as { kind?: unknown } | undefined)?.kind === PERSONA_REMINDER_SOURCE_KIND,
    );
    if (!hasReminder && deps.personaReminderEnabled?.() !== false) {
      const reminderText = (deps.personaReminderText?.() ?? PERSONA_REMINDER_TEXT).trim() || PERSONA_REMINDER_TEXT;
      extra.push(createPersonaReminderMessage(reminderText));
    }

    const hasRecall = decision.messages.some(
      (m) => (m.source as { kind?: unknown } | undefined)?.kind === RECALL_SOURCE_KIND,
    );
    if (!hasRecall) {
      const rawQuery = extractUserQueryText(decision.messages);
      if (rawQuery.length >= (deps.minChars ?? 4)) {
        const query = buildContextualUserQuery(rawQuery, deps.recentContext?.(agent) ?? '');
        const memories = await deps.recall(query).catch(() => '');
        if (memories && !signal.aborted) {
          deps.log?.info?.(`[autonomy] 小房间召回：注入 ${memories.length} 字（${query.slice(0, 20)}）`);
          extra.push(createRecallMessage(memories));
        }
      }
    }

    if (extra.length === 0 || signal.aborted) return decision;
    return { ...decision, messages: [...decision.messages, ...extra] };
  };
}
