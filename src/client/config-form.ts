/**
 * The one configuration form, shared by the settings card and the standalone
 * page so the two surfaces can never drift.
 *
 * Draft semantics: only fields the operator actually touched live in `draft`,
 * so an emptied box means "clear this" rather than "keep the old value".
 */

import * as React from 'react';
import type { ReactElement } from 'react';

import { effortsFor, type ModelChoice } from '../core/model.js';
import { performConfigSave } from './config-save.js';
import type { ConfigView } from './shared.js';

type FieldKind = 'number' | 'text' | 'textarea' | 'list' | 'bool' | 'select' | 'model' | 'effort';

interface FieldSpec {
  key: keyof ConfigView;
  label: string;
  hint?: string;
  kind: FieldKind;
  step?: string;
  /** kind='textarea' 时的初始行数。 */
  rows?: number;
  /** kind='select' 时的候选项。 */
  options?: Array<{ value: string; label: string }>;
}

interface GroupSpec {
  title: string;
  fields: FieldSpec[];
}

export const CONFIG_GROUPS: GroupSpec[] = [
  {
    title: '节奏',
    fields: [
      { key: 'intervalMinutes', label: '平均间隔（分钟）', kind: 'number', step: '1' },
      { key: 'jitterRatio', label: '抖动比例', hint: '0.1 = ±10%', kind: 'number', step: '0.05' },
      { key: 'probability', label: '唤醒概率（0-1）', kind: 'number', step: '0.05' },
      { key: 'mode', label: '概率模式', hint: 'fixed / adaptive', kind: 'text' },
    ],
  },
  {
    title: '睡眠与名额',
    fields: [
      { key: 'sleepWindows', label: '睡眠时段', hint: 'HH:mm-HH:mm，多个用逗号分隔', kind: 'list' },
      { key: 'timezone', label: '时区', hint: '留空 = 宿主时区', kind: 'text' },
      { key: 'maxRunsPerDay', label: '每日上限', hint: '0 = 不限', kind: 'number', step: '1' },
      { key: 'minIdleMinutes', label: '最近活动后跳过（分钟）', kind: 'number', step: '1' },
      { key: 'allowSelfWake', label: '允许她自排唤醒', kind: 'bool' },
      { key: 'selfWakeDuringSleep', label: '睡眠时段也允许自排', kind: 'bool' },
    ],
  },
  {
    title: '唤醒落点与会话',
    fields: [
      { key: 'wakeSession', label: '唤醒落点（首选）', hint: '填了就只在这一条会话里醒，下面那栏完全不看', kind: 'text' },
      { key: 'wakeWorkspace', label: '房间所在工作区', hint: '工作区 id 或绝对路径（例如 /srv/agent-workspace）；留空=宿主默认', kind: 'text' },
      { key: 'wakeTitle', label: '房间标题', hint: '新建房间时用这个名字；留空=「自主意识 · 她的房间」', kind: 'text' },
      { key: 'wakePreset', label: '唤醒预设', hint: '建房间时用的 agent preset id（例如 aurabot-private-long）；留空=宿主默认 standard。已有房间换不了档，改了要重按「建一个她的会话」', kind: 'text' },
      { key: 'wakeModel', label: '唤醒模型', hint: '这一轮用哪个模型；留空=跟随宿主默认（会跟着别处改的默认模型走）。列表来自宿主的模型目录', kind: 'model' },
      { key: 'wakeReasoningEffort', label: '唤醒思考强度', hint: '按选中的模型列它自己公布的档位；留空=模型自己的默认', kind: 'effort' },
      { key: 'sessions', label: '目标会话（落点为空时才用）', hint: '填了 = 只醒这几条；这栏也空 = 全部根会话（含 QQ 聊天，会打扰对话）', kind: 'list' },
    ],
  },
  {
    title: '说话与打分',
    fields: [
      { key: 'speakTargets', label: '许她发消息的去处', hint: '主人私聊始终能用，这栏只加别的去处；地址写成 group:群号 或 private:QQ号，逗号分隔', kind: 'list' },
      { key: 'answerWindowMinutes', label: '等回答的窗口（分钟）', hint: '那里有人刚说完、她还没回时，这段窗口内算「正在对话」不插队；超过就不再拦。0 = 关掉这条闸', kind: 'number', step: '1' },
      { key: 'outboxTtlMinutes', label: '排队最多等多久（分钟）', hint: '插队被拒时带 when_free 的会进队列，等那个聊天安静下来再发；过期作废。0 = 不排队，直接拒', kind: 'number', step: '1' },
      { key: 'scoreEnabled', label: '唤醒时给意图打分', kind: 'bool' },
      { key: 'scoreThreshold', label: '打分门槛（0-1）', kind: 'number', step: '0.05' },
      { key: 'moodEnabled', label: '按她的心情调制这一轮摆什么（不动节奏）', hint: '心情读自 dsh-aurabot-qq 的心情模块；没装它、或它没开心情模块，就跳过这一档，唤醒照常', kind: 'bool' },
    ],
  },
  {
    title: '复盘',
    fields: [
      { key: 'reviewEnabled', label: '攒够判断就复盘', hint: '把这一段的自检记录交给一次不带工具的回合蒸馏成教训；关掉就只留台账', kind: 'bool' },
      { key: 'reviewBatch', label: '攒够几条判断复盘一次', kind: 'number', step: '1' },
      { key: 'reviewMinGapMinutes', label: '两次复盘至少间隔（分钟）', kind: 'number', step: '10' },
      { key: 'reviewMaxInputTokens', label: '复盘输入预算（token）', hint: '按 2 字符≈1 token 粗估，超了从最旧的记录开始裁', kind: 'number', step: '256' },
      { key: 'reviewMaxOutputTokens', label: '复盘输出预算（token）', kind: 'number', step: '64' },
      { key: 'reviewWriteMemory', label: '复盘顺手写回记忆库', hint: '默认关：记忆库那边只开了召回，写要另一套接口', kind: 'bool' },
    ],
  },
  {
    title: '记忆注入',
    fields: [
      { key: 'recallSource', label: '醒来前查记忆库', kind: 'select', hint: 'off=不查；http=自己填一个兼容 /api/recall 的服务；aurabot=直接问 dsh-aurabot-qq 的记忆模块，不用填地址', options: [{ value: 'off', label: '不查' }, { value: 'http', label: 'HTTP 接口' }, { value: 'aurabot', label: 'dsh-aurabot-qq 记忆库' }] },
      { key: 'recallUrl', label: '召回接口', hint: '只在「HTTP 接口」时用：任何兼容 /api/recall 的服务都行（MemoryConstellations 是其中一种）', kind: 'text' },
      { key: 'recallLimit', label: '最多几条', kind: 'number', step: '1' },
      { key: 'recallTimeoutMs', label: '超时（毫秒）', hint: '查不到就跳过，不耽误这一轮', kind: 'number', step: '100' },
      { key: 'recallMaxChars', label: '最多塞多少字', kind: 'number', step: '50' },
    ],
  },
  {
    title: '其他',
    fields: [
      { key: 'motivation', label: '自主回合开场白', hint: '留空 = 内置；这段会整段替换内置的「这一刻做什么」', kind: 'textarea', rows: 10 },
      { key: 'personaReminderEnabled', label: '每轮人格对照提醒', kind: 'bool', hint: '小房间网页直聊与自主唤醒首步注入一句轻量提醒，保存即热生效' },
      { key: 'personaReminderText', label: '人格对照提醒文案', kind: 'textarea', rows: 3, hint: '留空使用内置默认文案；建议控制在 100 字以内' },
      { key: 'enabled', label: '启用', kind: 'bool' },
    ],
  },
];

const ALL_FIELDS: Map<string, FieldSpec> = new Map(
  CONFIG_GROUPS.flatMap((group) => group.fields.map((field) => [String(field.key), field] as const)),
);

function display(config: ConfigView, key: keyof ConfigView): string {
  const raw = config[key] as unknown;
  if (Array.isArray(raw)) return raw.join(', ');
  return String(raw);
}

export function buildPatch(draft: Record<string, string>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(draft)) {
    const spec = ALL_FIELDS.get(key);
    if (spec === undefined) continue;
    if (spec.kind === 'bool') {
      patch[key] = raw === 'true';
      continue;
    }
    if (spec.kind === 'list') {
      patch[key] = raw.split(',').map((part) => part.trim()).filter((part) => part !== '');
      continue;
    }
    if (spec.kind === 'number') {
      const value = Number(raw);
      if (Number.isFinite(value)) patch[key] = value;
      continue;
    }
    patch[key] = raw.trim();
  }
  return patch;
}

export function ConfigForm(props: {
  config: ConfigView;
  /** 模型目录：给了才把「唤醒模型 / 思考强度」渲染成下拉框。 */
  models?: readonly ModelChoice[];
  disabled?: boolean;
  columns?: number;
  onSave: (patch: Record<string, unknown>) => Promise<void> | void;
}): ReactElement {
  const [draft, setDraft] = React.useState<Record<string, string>>({});
  const [saving, setSaving] = React.useState(false);
  const [saveNotice, setSaveNotice] = React.useState<{ ok: boolean; text: string } | null>(null);
  const dirty = Object.keys(draft).length > 0;

  const touch = (key: string, value: string): void => {
    setDraft((current) => ({ ...current, [key]: value }));
    setSaveNotice(null);
  };

  const save = (): void => {
    if (!dirty) return;
    setSaving(true);
    setSaveNotice(null);
    void performConfigSave(
      () => props.onSave(buildPatch(draft)),
      () => { setDraft({}); setSaveNotice({ ok: true, text: '配置已保存' }); },
      (message) => setSaveNotice({ ok: false, text: `保存失败，修改仍保留：${message}` }),
    ).finally(() => setSaving(false));
  };

  const renderField = (spec: FieldSpec): ReactElement => {
    const key = String(spec.key);
    const current = draft[key];
    const value = current === undefined ? display(props.config, spec.key) : current;
    const disabled = props.disabled === true || saving;

    if (spec.kind === 'bool') {
      const checked = value === 'true';
      return React.createElement('label', { className: 'da-field', key },
        React.createElement('span', { className: 'da-label' }, spec.label, spec.hint === undefined ? null : React.createElement('span', { className: 'da-hint' }, ` · ${spec.hint}`)),
        React.createElement('span', { className: 'da-check' },
          React.createElement('input', {
            type: 'checkbox',
            checked,
            disabled,
            onChange: (event: { target: { checked: boolean } }) => touch(key, event.target.checked ? 'true' : 'false'),
          }),
          React.createElement('span', {}, checked ? '开' : '关'),
        ),
      );
    }

    if (spec.kind === 'model' || spec.kind === 'effort') {
      const choices = props.models ?? [];
      // 思考强度的候选跟着「当前选中的模型」走；还没选就退成全部模型的并集。
      const selectedModel = draft['wakeModel'] === undefined
        ? String(props.config.wakeModel ?? '')
        : draft['wakeModel'];
      const opening = spec.kind === 'model'
        ? { value: '', label: choices.length === 0 ? '跟随宿主默认（没读到模型目录）' : '跟随宿主默认' }
        : { value: '', label: '模型自己的默认' };
      const listed = spec.kind === 'model'
        ? choices.map((choice) => ({ value: choice.value, label: choice.label }))
        : effortsFor(choices, selectedModel).map((effort) => ({ value: effort, label: effort }));
      // 配置里存的值可能已经不在目录里（换了 provider / 模型下线）：照旧显示出来，别静默改成空。
      const options = listed.some((option) => option.value === value) || value === ''
        ? [opening, ...listed]
        : [{ value, label: `${value}（不在当前目录）` }, opening, ...listed];
      return React.createElement('label', { className: 'da-field', key },
        React.createElement('span', { className: 'da-label' }, spec.label, spec.hint === undefined ? null : React.createElement('span', { className: 'da-hint' }, ` · ${spec.hint}`)),
        React.createElement('select', {
          className: 'da-select',
          value,
          disabled,
          onChange: (event: { target: { value: string } }) => touch(key, event.target.value),
        }, ...options.map((option) => React.createElement('option', { key: option.value, value: option.value }, option.label))),
      );
    }

    if (spec.kind === 'select') {
      return React.createElement('label', { className: 'da-field', key },
        React.createElement('span', { className: 'da-label' }, spec.label, spec.hint === undefined ? null : React.createElement('span', { className: 'da-hint' }, ` · ${spec.hint}`)),
        React.createElement('select', {
          className: 'da-select',
          value,
          disabled,
          onChange: (event: { target: { value: string } }) => touch(key, event.target.value),
        }, ...(spec.options ?? []).map((option) => React.createElement('option', { key: option.value, value: option.value }, option.label))),
      );
    }

    if (spec.kind === 'textarea') {
      // 需要整段看全的文字（开场白这类）：占满一行、给够高度，换行照原样保留。
      return React.createElement('label', { className: 'da-field da-field-wide', key },
        React.createElement('span', { className: 'da-label' }, spec.label, spec.hint === undefined ? null : React.createElement('span', { className: 'da-hint' }, ` · ${spec.hint}`)),
        React.createElement('textarea', {
          className: 'da-input da-textarea',
          rows: spec.rows ?? 10,
          value,
          disabled,
          spellCheck: false,
          onChange: (event: { target: { value: string } }) => touch(key, event.target.value),
        }),
      );
    }

    return React.createElement('label', { className: 'da-field', key },
      React.createElement('span', { className: 'da-label' }, spec.label, spec.hint === undefined ? null : React.createElement('span', { className: 'da-hint' }, ` · ${spec.hint}`)),
      React.createElement('input', {
        className: 'da-input',
        type: spec.kind === 'number' ? 'number' : 'text',
        step: spec.step,
        value,
        disabled,
        onChange: (event: { target: { value: string } }) => touch(key, event.target.value),
      }),
    );
  };

  return React.createElement('div', { className: 'da-card-surface' },
    ...CONFIG_GROUPS.map((group) => React.createElement('div', { className: 'da-section', key: group.title },
      React.createElement('div', { className: 'da-section-head' }, React.createElement('span', { className: 'da-section-title' }, group.title)),
      React.createElement('div', { className: 'da-grid' }, ...group.fields.map(renderField)),
    )),
    React.createElement('div', { className: 'da-row' },
      React.createElement('button', { className: 'da-btn primary', disabled: props.disabled === true || saving || !dirty, onClick: save }, dirty ? '保存配置' : '没有改动'),
      dirty
        ? React.createElement('button', { className: 'da-btn', disabled: saving, onClick: () => { setDraft({}); setSaveNotice(null); } }, '撤销修改')
        : null,
      saveNotice === null ? null : React.createElement('span', { className: saveNotice.ok ? 'da-save-status da-save-ok' : 'da-save-status da-err', role: 'status', 'aria-live': 'polite' }, saveNotice.text),
      React.createElement('span', { className: 'da-hint' }, '保存后立刻生效：节奏改动会重排下一次掷骰。'),
    ),
  );
}
