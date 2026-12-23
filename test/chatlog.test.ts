import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { WakeChatlog, WAKE_CHAT_ID, extractChatlogEntries } from '../src/host/chatlog.js';

const BASE = Date.parse('2026-12-23T10:00:00+08:00');

test('extractChatlogEntries：区分主人直聊、唤醒提示与助手正文，忽略 thinking/tool 与 interrupted', () => {
  const events = [
    {
      seq: 0,
      time: BASE,
      type: 'user/message',
      data: { source: { kind: 'notice' }, message: { content: [{ type: 'text', text: '【自主唤醒】很长一段提示词...' }] } },
    },
    {
      seq: 1,
      time: BASE + 5000,
      type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'thinking', text: '这是思考过程，不能写进流水' },
            { type: 'tool-call', name: 'qq_chatlog_read' },
            { type: 'text', text: '刚去翻了日记，补了一段。' },
          ],
        },
      },
    },
    {
      seq: 2,
      time: BASE + 10000,
      type: 'user/message',
      data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '主群为什么只读了200条？' }] } },
    },
    {
      seq: 3,
      time: BASE + 12000,
      type: 'assistant/message',
      data: { interrupted: true, message: { content: [{ type: 'text', text: '中断的半句话' }] } },
    },
    {
      seq: 4,
      time: BASE + 15000,
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '因为 limit 上限是 200。' }] } },
    },
  ];

  const { entries, nextSeq } = extractChatlogEntries(events, 0, 'sess-a', BASE);
  assert.equal(nextSeq, 5);
  assert.equal(entries.length, 4);
  assert.deepEqual(entries.map((e) => [e.who, e.text]), [
    ['system', '[自主唤醒]'],
    ['bot', '刚去翻了日记，补了一段。'],
    ['devil', '主群为什么只读了200条？'],
    ['bot', '因为 limit 上限是 200。'],
  ]);
  assert.ok(entries.every((e) => e.chatId === WAKE_CHAT_ID && e.sessionId === 'sess-a'));
});

test('WakeChatlog：游标推进防重复写入；切换 sessionId 后同日仍落进同一 JSONL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autonomy-chatlog-test-'));
  try {
    const log = new WakeChatlog(dir, () => 'Asia/Shanghai');

    // 模拟重启时已有历史 seq=0..1：初始化游标后不重复落盘
    const hist = [
      { seq: 0, time: BASE, type: 'user/message', data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '历史旧话' }] } } },
    ];
    log.initCursor('sess-old', 1);
    assert.equal(log.recordTurn('sess-old', hist).length, 0);

    // sess-old 新一轮
    const oldTurn = [
      ...hist,
      { seq: 1, time: BASE + 60_000, type: 'user/message', data: { source: { kind: 'notice' }, message: { content: [{ type: 'text', text: '【自主唤醒】' }] } } },
      { seq: 2, time: BASE + 70_000, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '旧房间发言' }] } } },
    ];
    assert.equal(log.recordTurn('sess-old', oldTurn).length, 2);
    // 再次调用不重复写
    assert.equal(log.recordTurn('sess-old', oldTurn).length, 0);

    // 切换成 sess-new，同日追加
    const newTurn = [
      { seq: 0, time: BASE + 120_000, type: 'user/message', data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '换新房间了' }] } } },
      { seq: 1, time: BASE + 130_000, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '新房间发言' }] } } },
    ];
    assert.equal(log.recordTurn('sess-new', newTurn).length, 2);

    const file = readFileSync(join(dir, 'chatlog', '2026-12-23.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { sessionId: string; chatId: string; who: string; text: string });
    assert.equal(file.length, 4);
    assert.deepEqual(
      file.map((row) => [row.sessionId, row.chatId, row.who, row.text]),
      [
        ['sess-old', 'autonomy:wake', 'system', '[自主唤醒]'],
        ['sess-old', 'autonomy:wake', 'bot', '旧房间发言'],
        ['sess-new', 'autonomy:wake', 'devil', '换新房间了'],
        ['sess-new', 'autonomy:wake', 'bot', '新房间发言'],
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractChatlogEntries：识别 message.source 与 [dsh-autonomy wake] 并过滤宿主注入提示', () => {
  const events = [
    {
      seq: 0,
      time: BASE,
      type: 'user/message',
      data: { message: { source: { kind: 'system' }, content: [{ type: 'text', text: '[dsh-autonomy wake 1f2f3cb018d3 random] ...' }] } },
    },
    {
      seq: 1,
      time: BASE + 1000,
      type: 'user/message',
      data: { message: { source: { kind: 'persona-reminder' }, content: [{ type: 'text', text: '【开口前提醒】...' }] } },
    },
    {
      seq: 2,
      time: BASE + 2000,
      type: 'user/message',
      data: { message: { content: [{ type: 'text', text: 'Time sampled while preparing turn 97' }] } },
    },
    {
      seq: 3,
      time: BASE + 3000,
      type: 'user/message',
      data: { message: { content: [{ type: 'text', text: '[model changed: assistant turns above this point]' }] } },
    },
    {
      seq: 4,
      time: BASE + 4000,
      type: 'user/message',
      data: { message: { content: [{ type: 'text', text: '<system-reminder> Updated info' }] } },
    },
    {
      seq: 5,
      time: BASE + 5000,
      type: 'user/message',
      data: { message: { source: { kind: 'user' }, content: [{ type: 'text', text: '这是真实主人消息' }] } },
    },
  ];
  const { entries } = extractChatlogEntries(events, 0, 'sess-x', BASE);
  assert.deepEqual(entries.map((e) => [e.who, e.text]), [
    ['system', '[自主唤醒]'],
    ['devil', '这是真实主人消息'],
  ]);
});
