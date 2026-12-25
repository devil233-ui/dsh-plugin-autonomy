/**
 * 唤醒这一轮用哪个模型。
 *
 * 宿主给会话的默认模型是全局的（`agent-default-model`），所以她醒来时会跟着
 * 那边走。这里给出一栏显式覆盖：`provider/model`；模型 id 自己可以带冒号
 * （例如 `cn:deepseek-v4.1-flash`），所以只按第一个 `/` 切。
 *
 * 留空 = 跟随宿主默认，行为与以前一样。
 */

export interface WakeModelPick {
  provider: string;
  model: string;
  /** 推理强度；留空＝用模型自己的默认。 */
  reasoningEffort?: string;
}

export function parseWakeModel(raw: string, effort = ''): WakeModelPick | undefined {
  const value = String(raw ?? '').trim();
  if (value === '') return undefined;
  const at = value.indexOf('/');
  if (at <= 0 || at === value.length - 1) return undefined;
  const provider = value.slice(0, at).trim();
  const model = value.slice(at + 1).trim();
  if (provider === '' || model === '') return undefined;
  const want = String(effort ?? '').trim();
  return want === '' ? { provider, model } : { provider, model, reasoningEffort: want };
}

/** 给日志与面板回显用的短写。 */
export function describeWakeModel(pick: WakeModelPick | undefined): string {
  if (pick === undefined) return 'host default';
  return `${pick.provider}/${pick.model}${pick.reasoningEffort === undefined ? '' : ` (${pick.reasoningEffort})`}`;
}

/** 面板下拉框的一条：`provider/model` 与它可选的思考强度。 */
export interface ModelChoice {
  /** 配置里存的值：`provider/model`。 */
  value: string;
  /** 下拉框里显示的文本。 */
  label: string;
  /** 这个模型公布的思考强度（可能为空：模型不暴露）。 */
  efforts: string[];
}

/**
 * 某个模型能用的思考强度；拿不到就退回全部模型的并集（宁可多给几档，
 * 也别让人面对一只空下拉框）。
 */
export function effortsFor(choices: readonly ModelChoice[], value: string): string[] {
  const hit = choices.find((choice) => choice.value === value);
  if (hit !== undefined && hit.efforts.length > 0) return [...hit.efforts];
  // 并集按常见档位从小到大排，认不出来的排在后面——顺序稳定，下拉框不会每轮换位置。
  const rank = (effort: string): number => {
    const index = EFFORT_ORDER.indexOf(effort);
    return index === -1 ? EFFORT_ORDER.length : index;
  };
  const union = new Set<string>();
  for (const choice of choices) for (const effort of choice.efforts) union.add(effort);
  return [...union].sort((a, b) => rank(a) - rank(b));
}

/** 常见档位；不认识的名字排在它们之后。 */
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'max', 'extra-high'];

/** 从会话的 model/selection 事件中提取 wakeModel / wakeReasoningEffort。 */
export function extractModelSelectionEvent(
  event: unknown,
): { wakeModel: string; wakeReasoningEffort: string } | undefined {
  if (event === null || typeof event !== 'object') return undefined;
  const ev = event as { type?: unknown; data?: unknown };
  if (ev.type !== 'model/selection') return undefined;
  if (ev.data === null || typeof ev.data !== 'object') return undefined;
  const data = ev.data as { provider?: unknown; model?: unknown; reasoningEffort?: unknown };
  if (typeof data.provider !== 'string' || typeof data.model !== 'string') return undefined;
  const provider = data.provider.trim();
  const model = data.model.trim();
  if (provider === '' || model === '') return undefined;
  const wakeReasoningEffort = typeof data.reasoningEffort === 'string' ? data.reasoningEffort.trim() : '';
  return { wakeModel: `${provider}/${model}`, wakeReasoningEffort };
}

/** 判定小房间会话的 model/selection 事件是否需要反向写回自主配置；无需更新时返回 undefined。 */
export function syncWakeModelFromSessionEvent<T extends { wakeSession: string; wakeModel: string; wakeReasoningEffort: string }>(input: {
  config: T;
  sessionId: string | undefined;
  event: unknown;
  isApplying?: boolean;
}): { next: T; wakeModel: string; wakeReasoningEffort: string } | undefined {
  if (input.isApplying === true) return undefined;
  const wakeId = input.config.wakeSession.trim();
  if (wakeId === '' || input.sessionId !== wakeId) return undefined;
  const sel = extractModelSelectionEvent(input.event);
  if (sel === undefined) return undefined;
  if (sel.wakeModel === input.config.wakeModel && sel.wakeReasoningEffort === input.config.wakeReasoningEffort) {
    return undefined;
  }
  return {
    next: { ...input.config, wakeModel: sel.wakeModel, wakeReasoningEffort: sel.wakeReasoningEffort },
    wakeModel: sel.wakeModel,
    wakeReasoningEffort: sel.wakeReasoningEffort,
  };
}
