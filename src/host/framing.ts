/**
 * The message that starts an autonomous turn.
 *
 * It is a user-role message, because that is the only role that can start a
 * turn, but it carries a producer-owned `notice` source so the GUI renders it
 * as a context chip rather than a user bubble, and so the model can tell it
 * apart from a real person talking. The text states that fact explicitly and
 * says how the turn can end — speak, act, or stay silent — then asks for the
 * `autonomy_finish` bookkeeping call.
 *
 * 文案口径：中文、能省就省。这段每一轮都要付一次，空话就是白烧注意力。
 */

import { boundContextSummary, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm';

import { formatLocalStamp } from '../core/schedule.js';

export const PLUGIN_NAME = 'dsh-autonomy';
export const SOURCE_KIND = `plugin:${PLUGIN_NAME}`;
export const FRAMING_MARKER = '[dsh-autonomy wake ';

export type WakeTrigger = 'random' | 'self' | 'agreement' | 'manual';

export interface FramingInput {
  runId: string;
  sessionId: string;
  trigger: WakeTrigger;
  now: Date;
  /** Why this roll woke the session (probability value, self-note, …). */
  note?: string;
  /** Open intents rendered into the prompt so the model need not re-read them. */
  openIntents: readonly { text: string; kind: string; dueAt?: string; overdue?: boolean }[];
  timeZone: string;
  /** Replaces the built-in "decide what to do" paragraph when non-empty. */
  motivation?: string;
  /** Chats the operator whitelisted. Empty means this turn cannot send at all. */
  speakTargets?: readonly string[];
  /** Scored intents for this moment, highest first. Empty means nothing cleared the bar. */
  candidates?: readonly { text: string; kind: string; score: number; why: string }[];
  /** 记忆库按这一轮的素材捞回来的旧事；空串等于这轮没有。 */
  memories?: string;
  /** 她日记里的愿望：不是待办，只摆出来，附原文路径供回看。 */
  wishes?: readonly { text: string; day: string; source: string }[];
}

/**
 * Notice-form producer source. The cast is needed because the published
 * `dsh-llm` types still model the retired v3 `{kind:'plugin'}` wrapper as the
 * only plugin source, while the v4 write path requires a producer-owned kind.
 */
export function autonomyNoticeSource(summary: string): UserMessage['source'] {
  return {
    kind: SOURCE_KIND,
    form: 'notice',
    summary: boundContextSummary(summary),
  } as unknown as UserMessage['source'];
}

function intentLine(intent: FramingInput['openIntents'][number], timeZone: string): string {
  const parts = [`- [${intent.kind}] ${intent.text}`];
  if (intent.dueAt !== undefined) {
    const stamp = formatLocalStamp(new Date(intent.dueAt), timeZone);
    parts.push(intent.overdue === true ? `（原定 ${stamp}，已经过了还没做）` : `（定于 ${stamp}）`);
  }
  return parts.join(' ');
}

/** Render the framing text. Kept small: it is paid on every wake. */
export function renderFramingText(input: FramingInput): string {
  const lines: string[] = [];
  lines.push(`${FRAMING_MARKER}${input.runId} ${input.trigger} session=${input.sessionId}]`);
  lines.push(`现在 ${formatLocalStamp(input.now, input.timeZone)}。自主插件的定时自检，不是用户发来的消息。`);
  const note = input.note?.trim() ?? '';
  if (note !== '') lines.push(`这次醒来的理由：${note}`);
  if (input.openIntents.length > 0) {
    lines.push('你自己留的待办：');
    // 上游 whalelife 的 intent-visibility 契约：未完成意图必须全部可见，
    // 所以这里不再截断，只受台账上限（MAX_INTENTS=50）约束。
    for (const intent of input.openIntents) lines.push(intentLine(intent, input.timeZone));
  }
  const wishes = input.wishes ?? [];
  if (wishes.length > 0) {
    lines.push(
      '日记里的愿望（不是待办：可能很久，也可能永远做不到，没人要求你完成。行尾是原文路径，想回看就去读；做完了或不想再留着，用 autonomy_wishes({ action: "drop", id }) 自己划掉）：',
    );
    for (const wish of wishes) {
      const day = wish.day.trim();
      const source = wish.source.trim();
      const where = source === '' ? '' : ` — ${source}${day === '' ? '' : ` (${day})`}`;
      lines.push(`- ${wish.text}${where}`);
    }
  }
  const memories = input.memories?.trim() ?? '';
  if (memories !== '') {
    lines.push('记忆库里按上面的素材捞的旧事（可能过期或记错；以当下为准，别原样复述）：');
    for (const line of memories.split('\n')) {
      const text = line.trim();
      if (text !== '') lines.push(`  ${text}`);
    }
  }
  const candidates = input.candidates ?? [];
  if (candidates.length > 0) {
    lines.push('下面按固定公式排了序（时钟、新鲜度、出处、承诺）——只是顺序，不是命令：');
    for (const candidate of candidates) {
      lines.push(`- ${candidate.score.toFixed(2)} [${candidate.kind}] ${candidate.text} — ${candidate.why}`);
    }
    if (input.openIntents.length > candidates.length) {
      lines.push('清单里其余的还没做完，只是此刻分数低。');
    }
  }
  lines.push('');
  const motivation = input.motivation?.trim() ?? '';
  if (motivation !== '') {
    lines.push(motivation);
  } else {
    lines.push('这一刻做什么：说话（真有值得说的）、做点有用的事、或者什么都不做——沉默也是正常结果。');
  }
  lines.push('还可以留个意图（autonomy_intents）或自定下次醒来（autonomy_schedule）。');
  const speakTargets = input.speakTargets ?? [];
  if (speakTargets.length === 0) {
    lines.push('私聊主人始终能发：autonomy_say({ text })。别的聊天都不在名单里，别提。');
  } else {
    lines.push(
      `要说话就 autonomy_say({ text }) 发私聊（始终开），或用 autonomy_say({ target, text }) 发名单里的：${speakTargets.join(', ')}。名单外的、对方还在等你回答的、同一聊天还在冷却里的，都会被拒；dsh-aurabot-qq 还会再过一遍自己的出站规则，并把结果告诉你。`,
    );
  }
  lines.push(
    '这一轮结束调 autonomy_finish(run_id, decision, reason)：decision 取 "acted" 或 "no_action"，reason 一句话。',
  );
  return lines.join('\n');
}

/** Build the wire message for one autonomous turn. */
export function createFramingMessage(input: FramingInput): UserMessage {
  const text = renderFramingText(input);
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: autonomyNoticeSource(`autonomy ${input.trigger} check`),
  });
}
