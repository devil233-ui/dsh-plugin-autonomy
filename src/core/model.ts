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
