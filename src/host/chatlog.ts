/**
 * Persistent cross-session chatlog for the autonomous wake room.
 *
 * Writes daily JSONL files to `<dataDir>/chatlog/YYYY-MM-DD.jsonl` (isolated
 * from aurabot's QQ chatlog so it never pollutes QQ memory ingestion).
 * Rotating `wakeSession` keeps every turn from the same day readable in order
 * via `qq_chatlog_read(chat="autonomy:wake")`.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const WAKE_CHAT_ID = 'autonomy:wake';
const MAX_TEXT_CHARS = 3500;

export interface WakeChatlogEntry {
  t: number;
  chatId: string;
  sessionId: string;
  who: 'devil' | 'bot' | 'system';
  text: string;
}

interface MinimalBlock {
  type?: unknown;
  text?: unknown;
}

interface MinimalEvent {
  type?: unknown;
  seq?: unknown;
  time?: unknown;
  timestamp?: unknown;
  data?: unknown;
}

interface LoggerLike {
  warn(message: string): void;
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return (content as MinimalBlock[])
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n')
    .trim();
}

function eventTimeOf(event: MinimalEvent, fallback: number): number {
  const raw = event.time ?? event.timestamp;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e11 ? Math.round(raw) : Math.round(raw * 1000);
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

export function dayKeyInZone(ms: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(ms));
    const map = new Map(parts.map((part) => [part.type, part.value]));
    const y = map.get('year');
    const m = map.get('month');
    const d = map.get('day');
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback below if timezone string is invalid.
  }
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const INJECTED_BOILERPLATE_PREFIXES = [
  'Time sampled while preparing',
  '【开口前提醒】',
  '【记忆库自动召回',
  '【记忆注入',
  '<system-reminder>',
  'Untrusted reference material',
  '[model changed:',
  '[not retained]',
  '[SCHEDULE ',
  'Current runtime context.',
  'background job ',
];

function isWakeFraming(source: Record<string, unknown>, text: string): boolean {
  if (source.kind === 'notice') return true;
  return (
    text.startsWith('[dsh-autonomy wake') ||
    text.startsWith('【自主') ||
    text.startsWith('自主唤醒')
  );
}

function isInjectedBoilerplate(text: string): boolean {
  return INJECTED_BOILERPLATE_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/**
 * Extract readable chatlog entries from session events at or after `startSeq`.
 * Returns both extracted entries and the next cursor value.
 */
export function extractChatlogEntries(
  events: readonly unknown[],
  startSeq: number,
  sessionId: string,
  now: number = Date.now(),
): { entries: WakeChatlogEntry[]; nextSeq: number } {
  const entries: WakeChatlogEntry[] = [];
  let nextSeq = startSeq;

  for (let i = 0; i < events.length; i++) {
    const event = (events[i] ?? {}) as MinimalEvent;
    const seq = typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : i;
    if (seq < startSeq) continue;
    if (seq + 1 > nextSeq) nextSeq = seq + 1;

    const data = (event.data ?? {}) as Record<string, unknown>;
    if (data.crematorCopy === true) continue;

    const type = event.type;
    const isGeneric = type === 'message/inserted' || type === 'message';
    if (type !== 'user/message' && type !== 'assistant/message' && !isGeneric) continue;

    const message = (data.message ?? data) as Record<string, unknown>;
    const role = type === 'user/message' ? 'user' : type === 'assistant/message' ? 'assistant' : message.role;
    const rawText = textOfContent(message.content);
    if (rawText === '') continue;

    const t = eventTimeOf(event, now);
    if (role === 'user') {
      const source = (message.source ?? data.source ?? {}) as Record<string, unknown>;
      if (isWakeFraming(source, rawText)) {
        entries.push({ t, chatId: WAKE_CHAT_ID, sessionId, who: 'system', text: '[自主唤醒]' });
        continue;
      }
      if (source.kind !== undefined && source.kind !== 'user') continue;
      if (isInjectedBoilerplate(rawText)) continue;
      entries.push({ t, chatId: WAKE_CHAT_ID, sessionId, who: 'devil', text: rawText.slice(0, MAX_TEXT_CHARS) });
      continue;
    }

    if (role === 'assistant') {
      if (data.interrupted === true) continue;
      entries.push({ t, chatId: WAKE_CHAT_ID, sessionId, who: 'bot', text: rawText.slice(0, MAX_TEXT_CHARS) });
    }
  }

  return { entries, nextSeq };
}

/**
 * Tracks per-session cursors and appends daily JSONL entries for wake room turns.
 */
export class WakeChatlog {
  readonly #dir: string;
  readonly #timeZone: () => string;
  readonly #logger?: LoggerLike;
  readonly #cursors = new Map<string, number>();

  constructor(dataDir: string, timeZone: () => string, logger?: LoggerLike) {
    this.#dir = join(dataDir, 'chatlog');
    this.#timeZone = timeZone;
    if (logger !== undefined) this.#logger = logger;
  }

  initCursor(sessionId: string, currentSeq: number): void {
    if (sessionId === '' || this.#cursors.has(sessionId)) return;
    const safeSeq = Number.isFinite(currentSeq) && currentSeq > 0 ? Math.floor(currentSeq) : 0;
    this.#cursors.set(sessionId, safeSeq);
  }

  recordTurn(sessionId: string, events: readonly unknown[], now: number = Date.now()): WakeChatlogEntry[] {
    if (sessionId === '') return [];
    const startSeq = this.#cursors.get(sessionId) ?? 0;
    const { entries, nextSeq } = extractChatlogEntries(events, startSeq, sessionId, now);
    this.#cursors.set(sessionId, nextSeq);
    if (entries.length === 0) return [];

    try {
      mkdirSync(this.#dir, { recursive: true });
      const byDay = new Map<string, string[]>();
      const tz = this.#timeZone() || 'Asia/Shanghai';
      for (const entry of entries) {
        const day = dayKeyInZone(entry.t, tz);
        const bucket = byDay.get(day) ?? [];
        bucket.push(JSON.stringify(entry));
        byDay.set(day, bucket);
      }
      for (const [day, lines] of byDay.entries()) {
        appendFileSync(join(this.#dir, `${day}.jsonl`), `${lines.join('\n')}\n`, 'utf8');
      }
    } catch (error) {
      this.#logger?.warn(`dsh-autonomy: failed to append wake chatlog (${error instanceof Error ? error.message : String(error)})`);
    }
    return entries;
  }
}
