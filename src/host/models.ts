/**
 * 把宿主 llm 服务能报的 provider / 模型 / 思考强度收成面板下拉框的选项。
 *
 * 只用三个方法（`listProviders` / `listModels` / `resolveModel`），全部包在
 * try 里：宿主版本不同、某个适配器不在、模型目录为空，都只是下拉框少几项，
 * 不影响唤醒本身。
 */

import type { ModelChoice } from '../core/model.js';

interface ProviderInfo {
  id?: unknown;
  name?: unknown;
}

interface ModelInfo {
  id?: unknown;
  name?: unknown;
}

interface ResolvedInfo {
  reasoning?: { efforts?: readonly { id?: unknown }[] };
}

/** 只用到 llm 服务的这几个方法，别把宿主类型引进插件。 */
export interface LlmLike {
  listProviders?: () => readonly ProviderInfo[];
  listModels?: (provider: string) => Promise<readonly ModelInfo[]>;
  /** 服务层的方法名是 resolveModelInfo；适配器上那个才叫 resolveModel。 */
  resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<ResolvedInfo>;
  resolveModel?: (provider: string, model: string, signal?: AbortSignal) => Promise<ResolvedInfo>;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function effortsOf(
  llm: LlmLike,
  provider: string,
  model: string,
  notes: string[],
): Promise<string[]> {
  const resolve = llm.resolveModelInfo ?? llm.resolveModel;
  if (typeof resolve !== 'function') {
    notes.push(`${provider}/${model}: 没有 resolveModelInfo / resolveModel`);
    return [];
  }
  try {
    const info = await resolve.call(llm, provider, model);
    const list = info?.reasoning?.efforts ?? [];
    const out = list.map((effort) => text(effort?.id)).filter((effort) => effort !== '');
    notes.push(`${provider}/${model}: keys=${Object.keys(info ?? {}).join('+')} efforts=${out.length}`);
    return out;
  } catch (error) {
    notes.push(`${provider}/${model}: 抛错 ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

export async function collectModelChoices(
  llm: LlmLike | undefined,
  notes: string[] = [],
): Promise<ModelChoice[]> {
  if (llm === undefined) {
    notes.push('llm 服务不可用');
    return [];
  }
  if (typeof llm.listProviders !== 'function') {
    notes.push(`llm 没有 listProviders，keys=${Object.keys(llm).join(',')}`);
    return [];
  }
  let providers: readonly ProviderInfo[] = [];
  try {
    providers = llm.listProviders() ?? [];
  } catch {
    return [];
  }
  const out: ModelChoice[] = [];
  for (const provider of providers) {
    const providerId = text(provider?.id);
    if (providerId === '') continue;
    const providerName = text(provider?.name) === '' ? providerId : text(provider?.name);
    let models: readonly ModelInfo[] = [];
    if (typeof llm.listModels === 'function') {
      try {
        models = (await llm.listModels(providerId)) ?? [];
      } catch {
        models = [];
      }
    }
    for (const model of models) {
      const modelId = text(model?.id);
      if (modelId === '') continue;
      const modelName = text(model?.name) === '' ? modelId : text(model?.name);
      out.push({
        value: `${providerId}/${modelId}`,
        label: `${providerName} · ${modelName}`,
        efforts: await effortsOf(llm, providerId, modelId, notes),
      });
    }
  }
  return out;
}

/** 一份可随时被面板读走的目录；刷新失败保留上一份，不清空。 */
export class ModelDirectory {
  #choices: ModelChoice[] = [];
  #notes: string[] = [];

  async refresh(llm: LlmLike | undefined): Promise<void> {
    const notes: string[] = [];
    try {
      const next = await collectModelChoices(llm, notes);
      if (next.length > 0) this.#choices = next;
    } catch (error) {
      notes.push(`收集失败：${error instanceof Error ? error.message : String(error)}`);
    }
    this.#notes = notes;
  }

  /** 诊断用：最近一次刷新里每个模型拿到的元数据。 */
  notes(): readonly string[] {
    return this.#notes;
  }

  list(): readonly ModelChoice[] {
    return this.#choices;
  }
}
