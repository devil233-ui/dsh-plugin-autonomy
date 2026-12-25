/**
 * 记忆召回的钉子：召回失败与「没命中」都必须退化成空字符串（这轮就当没记忆），
 * 但真正出错时要留一行 warn，别再像写记忆那次一样把失败吞掉。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatRecall, recallQuery } from '../src/core/recall.js';
import type { PreStepDecision } from '@deepseek-ai/dsh-agent';
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm';

import { SOURCE_KIND } from '../src/host/framing.js';
import {
  buildContextualUserQuery,
  createWakeRoomPreStepHandler,
  extractRecentSessionContext,
  extractUserQueryText,
  MemoryRecall,
  PERSONA_REMINDER_SOURCE_KIND,
  RECALL_SOURCE_KIND,
} from '../src/host/recall.js';

test('recall: 只认 success + count>0，其余一律空', () => {
  assert.equal(formatRecall({ success: true, count: 2, formatted: '甲\n乙' }, 100), '甲\n乙');
  assert.equal(formatRecall({ success: false, count: 2, formatted: '甲' }, 100), '');
  assert.equal(formatRecall({ success: true, count: 0, formatted: '' }, 100), '');
  assert.equal(formatRecall(null, 100), '');
});

test('recall: 按预算截断', () => {
  assert.equal(formatRecall({ success: true, count: 1, formatted: '一二三四五六七八九十' }, 4), '一二三四');
});

test('recall: 查询句用候选、没有候选退回台账', () => {
  assert.equal(recallQuery({ candidates: [{ text: '补发剧透群' }] }), '补发剧透群');
  assert.equal(recallQuery({ openIntents: [{ text: '甲' }, { text: '乙' }] }), '甲；乙');
  assert.equal(recallQuery({ openIntents: [] }), '');
  assert.equal(recallQuery({ openIntents: [], note: '随机抽查' }), '随机抽查');
});

test('recall: 客户端把结果交给 formatRecall，HTTP 失败返回空并告警', async () => {
  const warns: string[] = [];
  const make = (impl: typeof fetch) =>
    new MemoryRecall({
      source: () => 'http' as const,
      url: () => 'http://127.0.0.1:3100/api/recall',
      limit: () => 4,
      timeoutMs: () => 500,
      maxChars: () => 100,
      log: { warn: (message) => warns.push(message) },
      fetchImpl: impl,
    });

  const ok = make((async () =>
    new Response(JSON.stringify({ success: true, count: 1, formatted: '她记着她答应过的事' }), { status: 200 })) as typeof fetch);
  assert.equal(await ok.recall('答应'), '她记着她答应过的事');

  const bad = make((async () => new Response('nope', { status: 502 })) as typeof fetch);
  assert.equal(await bad.recall('答应'), '');
  assert.equal(warns.length, 1);
  assert.match(warns[0] as string, /recall HTTP 502/);
});

test('recall: 三种源——off 不发请求，aurabot 走 memory 模块并拼成几行', async () => {
  const { normalizeRecallSource } = await import('../src/core/recall.js');
  assert.equal(normalizeRecallSource('off'), 'off');
  assert.equal(normalizeRecallSource('aurabot'), 'aurabot');
  // 旧配置迁移
  assert.equal(normalizeRecallSource(undefined, true, 'http://x/api/recall'), 'http');
  assert.equal(normalizeRecallSource(undefined, true, ''), 'off');
  assert.equal(normalizeRecallSource(undefined, false, 'http://x'), 'off');

  let called = 0;
  const off = new MemoryRecall({
    source: () => 'off' as const,
    url: () => 'http://127.0.0.1:3100/api/recall',
    limit: () => 4,
    timeoutMs: () => 500,
    maxChars: () => 200,
    fetchImpl: (async () => {
      called += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(await off.recall('答应'), '');
  assert.equal(called, 0);

  const aura = new MemoryRecall({
    source: () => 'aurabot' as const,
    aurabot: () => ({
      call: async () => ({ ok: true, result: [{ it: { text: '主人常熬夜' } }, { it: { text: '答应过要早睡' } }] }),
    }),
    url: () => '',
    limit: () => 4,
    timeoutMs: () => 500,
    maxChars: () => 200,
  });
  assert.equal(await aura.recall('熬夜'), '- 主人常熬夜\n- 答应过要早睡');
});

function makeUserMsg(text: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  });
}

function makeWakeMsg(text: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND, form: 'notice', summary: 'autonomy wake' } as unknown as UserMessage['source'],
  });
}

test('extractUserQueryText: 只提取真实 user 消息，跳过自主唤醒消息', () => {
  const query = extractUserQueryText([
    makeWakeMsg('[dsh-autonomy wake ...] 唤醒是我自己的时间'),
    makeUserMsg('  昨天小房间说的'),
    makeUserMsg('怎么没召回？ '),
  ]);
  assert.equal(query, '昨天小房间说的 怎么没召回？');
  assert.equal(extractUserQueryText([makeWakeMsg('只有唤醒')]), '');
});

test('createWakeRoomPreStepHandler: 小房间首步注入人格对照提醒与直聊召回，非首步/非小房间跳过', async () => {
  const calls: string[] = [];
  const infos: string[] = [];
  const handler = createWakeRoomPreStepHandler({
    wakeSession: () => 'session-wake',
    recall: async (q) => {
      calls.push(q);
      return q === '空结果问题文本' ? '' : '- [自主意识 · 小房间] 昨天刚排查过';
    },
    log: { info: (m) => infos.push(m) },
  });

  const ac = new AbortController();
  const userMsg = makeUserMsg('查一下昨天小房间记录');

  // 1) step === 1 且命中 wakeSession 的真实 user 消息：同时注入人格对照提醒 + 召回消息
  const resOk = await handler(
    { agent: { session: { id: 'session-wake' } }, step: 1, signal: ac.signal },
    async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg] }),
  );
  assert.equal(resOk.kind, 'enter');
  if (resOk.kind === 'enter') {
    assert.equal(resOk.messages.length, 3);
    const reminderSrc = resOk.messages[1].source as { kind?: unknown; form?: unknown };
    assert.equal(reminderSrc.kind, PERSONA_REMINDER_SOURCE_KIND);
    assert.equal(reminderSrc.form, 'notice');
    const recallSrc = resOk.messages[2].source as { kind?: unknown; form?: unknown };
    assert.equal(recallSrc.kind, RECALL_SOURCE_KIND);
    assert.equal(recallSrc.form, 'notice');
  }
  assert.equal(calls.length, 1);
  assert.equal(infos.length, 1);

  // 2) step !== 1（例如 step === 2）：两者均跳过，保 prompt cache
  const resStep2 = await handler(
    { agent: { session: { id: 'session-wake' } }, step: 2, signal: ac.signal },
    async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg] }),
  );
  assert.equal(resStep2.kind, 'enter');
  if (resStep2.kind === 'enter') assert.equal(resStep2.messages.length, 1);
  assert.equal(calls.length, 1);

  // 3) 非 wakeSession：两者均跳过
  const resOther = await handler(
    { agent: { session: { id: 'session-other' } }, step: 1, signal: ac.signal },
    async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg] }),
  );
  if (resOther.kind === 'enter') assert.equal(resOther.messages.length, 1);
  assert.equal(calls.length, 1);

  // 4) 自主唤醒消息：注入人格对照提醒，但不触发二次召回
  const wakeMsg = makeWakeMsg('[dsh-autonomy wake] 这一轮自省内容够长');
  const resWake = await handler(
    { agent: { session: { id: 'session-wake' } }, step: 1, signal: ac.signal },
    async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [wakeMsg] }),
  );
  if (resWake.kind === 'enter') {
    assert.equal(resWake.messages.length, 2);
    assert.equal((resWake.messages[1].source as { kind?: unknown }).kind, PERSONA_REMINDER_SOURCE_KIND);
  }
  assert.equal(calls.length, 1);

  // 5) 查询词过短（< 4 字）：注入人格对照提醒，跳过召回
  const shortMsg = makeUserMsg('嗯');
  const resShort = await handler(
    { agent: { session: { id: 'session-wake' } }, step: 1, signal: ac.signal },
    async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [shortMsg] }),
  );
  if (resShort.kind === 'enter') {
    assert.equal(resShort.messages.length, 2);
    assert.equal((resShort.messages[1].source as { kind?: unknown }).kind, PERSONA_REMINDER_SOURCE_KIND);
  }
  assert.equal(calls.length, 1);

  // 6) recall 返回空或抛错：仍注入人格对照提醒，不注入召回
  const emptyMsg = makeUserMsg('空结果问题文本');
  const resEmpty = await handler(
    { agent: { session: { id: 'session-wake' } }, step: 1, signal: ac.signal },
    async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [emptyMsg] }),
  );
  if (resEmpty.kind === 'enter') {
    assert.equal(resEmpty.messages.length, 2);
    assert.equal((resEmpty.messages[1].source as { kind?: unknown }).kind, PERSONA_REMINDER_SOURCE_KIND);
  }
  assert.equal(calls.length, 2);

  const throwHandler = createWakeRoomPreStepHandler({
    wakeSession: () => 'session-wake',
    recall: async () => {
      throw new Error('boom');
    },
  });
  const resThrow = await throwHandler(
    { agent: { session: { id: 'session-wake' } }, step: 1, signal: ac.signal },
    async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg] }),
  );
  if (resThrow.kind === 'enter') {
    assert.equal(resThrow.messages.length, 2);
    assert.equal((resThrow.messages[1].source as { kind?: unknown }).kind, PERSONA_REMINDER_SOURCE_KIND);
  }

  // 7) decision.kind === "reject"：两者均跳过
  const resReject = await handler(
    { agent: { session: { id: 'session-wake' } }, step: 1, signal: ac.signal },
    async (): Promise<PreStepDecision> => ({ kind: 'reject' }),
  );
  assert.equal(resReject.kind, 'reject');
  assert.equal(calls.length, 2);
});

test('createWakeRoomPreStepHandler: 开关关闭时不注入提醒，自定义文案实时生效', async () => {
  const ac = new AbortController();
  const userMsg = makeUserMsg('只有几个字');
  let enabled = false;
  let customText = '自定义每轮提醒文本';

  const handler = createWakeRoomPreStepHandler({
    wakeSession: () => 'session-wake',
    recall: async () => '',
    personaReminderEnabled: () => enabled,
    personaReminderText: () => customText,
    minChars: 20,
  });

  const offRes = await handler(
    { agent: { session: { id: 'session-wake' } }, step: 1, signal: ac.signal },
    async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg] }),
  );
  if (offRes.kind === 'enter') assert.equal(offRes.messages.length, 1);

  enabled = true;
  const onRes = await handler(
    { agent: { session: { id: 'session-wake' } }, step: 1, signal: ac.signal },
    async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg] }),
  );
  if (onRes.kind === 'enter') {
    assert.equal(onRes.messages.length, 2);
    const block = (onRes.messages[1].content as { type: string; text?: string }[])[0];
    assert.equal(block.text, '自定义每轮提醒文本');
  }

  customText = '   ';
  const fallbackRes = await handler(
    { agent: { session: { id: 'session-wake' } }, step: 1, signal: ac.signal },
    async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg] }),
  );
  if (fallbackRes.kind === 'enter') {
    assert.equal(fallbackRes.messages.length, 2);
    const block = (fallbackRes.messages[1].content as { type: string; text?: string }[])[0];
    assert.match(String(block.text), /^【开口前提醒】/);
  }
});

test('recallQuery: 忽略技术触发 note 并纳入最新 recentNotes', () => {
  assert.equal(recallQuery({ openIntents: [], note: 'roll hit at p=0.500' }), '');
  assert.equal(recallQuery({ openIntents: [], note: 'manual trigger' }), '');
  assert.equal(
    recallQuery({
      openIntents: [],
      recentNotes: ['更早完成的杂项', '12-24 日记的愿望仍未出现在愿望列表中，索引刷新还没完成。'],
      note: 'roll hit at p=0.500',
    }),
    '12-24 日记的愿望仍未出现在愿望列表中，索引刷新还没完成。；更早完成的杂项',
  );
  assert.equal(
    recallQuery({
      openIntents: [{ text: '画小鱼' }],
      recentNotes: ['旧条目', '12-24 日记索引刷新还没完成'],
      note: 'roll hit at p=0.500',
    }),
    '画小鱼；12-24 日记索引刷新还没完成',
  );
});

test('extractRecentSessionContext: 提取最近有效助手/用户文本并跳过工具与注入消息', () => {
  const events = [
    { type: 'user/message', data: { source: { kind: 'plugin:dsh-autonomy:recall' }, content: [{ type: 'text', text: '旧记忆注入' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '昨天日记写完了吗' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'toolCall', name: 'bash' }] } } },
    {
      type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'reasoning', text: '内部思考' },
            { type: 'text', text: '找到日记模块的索引刷新入口了，但本机 3301 端口未连通，刷新还没完成。' },
          ],
        },
      },
    },
    { type: 'user/message', data: { source: { kind: 'plugin:dsh-autonomy' }, content: [{ type: 'text', text: '自主唤醒系统消息' }] } },
  ];
  const ctx = extractRecentSessionContext(events, 120);
  assert.equal(ctx, '昨天日记写完了吗 找到日记模块的索引刷新入口了，但本机 3301 端口未连通，刷新还没完成。');
});

test('buildContextualUserQuery: 短句/指代句拼入上下文，长自包含句不拼接', () => {
  const ctx = '找到日记模块的索引刷新入口了，但本机 3301 端口未连通，刷新还没完成。';
  assert.equal(
    buildContextualUserQuery('怎么每天都在纠结索引的问题，这事不早就有结果了吗', ctx),
    '怎么每天都在纠结索引的问题，这事不早就有结果了吗 找到日记模块的索引刷新入口了，但本机 3301 端口未连通，刷新还没完成。',
  );
  const longStandalone =
    '请帮我详细对比一下两个不同数据库的分布式事务实现机制、隔离级别、死锁检测策略以及高并发写入场景下的吞吐量差异并整理成表格。';
  assert.equal(buildContextualUserQuery(longStandalone, ctx), longStandalone);
});

test('createWakeRoomPreStepHandler: 网页直聊指代句会把 recentContext 拼进 recall query', async () => {
  const ac = new AbortController();
  const calls: string[] = [];
  const handler = createWakeRoomPreStepHandler({
    wakeSession: () => 'session-wake',
    recall: async (query) => {
      calls.push(query);
      return '- 鲸屿重扫日记索引并等待自动同步愿望';
    },
    recentContext: () => '12-24 日记的愿望仍未出现在愿望列表中，索引刷新还没完成。',
  });
  const msg = makeUserMsg('怎么每天都在纠结索引的问题，这事不早就有结果了吗');
  const res = await handler(
    { agent: { session: { id: 'session-wake' } }, step: 1, signal: ac.signal },
    async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [msg] }),
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0] ?? '', /12-24 日记/);
  if (res.kind === 'enter') {
    assert.ok(res.messages.some((m) => (m.source as { kind?: unknown }).kind === RECALL_SOURCE_KIND));
  }
});
