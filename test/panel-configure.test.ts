/**
 * 面板保存配置的契约：保存后立刻把唤醒模型/强度写进房间，同步失败不影响保存。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { PanelService } from '../src/host/panel.js';
import type { Scheduler } from '../src/host/scheduler.js';
import { DEFAULT_CONFIG, normalizeConfig, type AutonomyConfig } from '../src/host/settings.js';
import type { StateStore } from '../src/host/state.js';

interface MakePanelOptions {
  syncWakeModel?: (sessionId: string) => Promise<unknown>;
  archiveSession?: (sessionId: string) => Promise<unknown>;
  createWakeSession?: () => Promise<string>;
}

function makePanel(options?: MakePanelOptions | ((sessionId: string) => Promise<unknown>)) {
  const opts: MakePanelOptions = typeof options === 'function' ? { syncWakeModel: options } : (options ?? {});
  const dir = mkdtempSync(join(tmpdir(), 'dsh-autonomy-panel-'));
  let config: AutonomyConfig = normalizeConfig({ wakeSession: 'session-room' });
  const panel = new PanelService({
    dataDir: dir,
    timeZone: 'Asia/Shanghai',
    getConfig: () => config,
    setConfig: (next) => {
      config = next;
    },
    state: { sessionIds: () => [], session: () => undefined } as unknown as StateStore,
    scheduler: { managedSessions: () => ['session-room'], rescheduleAll: () => undefined } as unknown as Scheduler,
    isLive: () => false,
    log: () => undefined,
    ...(opts.syncWakeModel === undefined ? {} : { syncWakeModel: opts.syncWakeModel }),
    ...(opts.archiveSession === undefined ? {} : { archiveSession: opts.archiveSession }),
    ...(opts.createWakeSession === undefined ? {} : { createWakeSession: opts.createWakeSession }),
  });
  return { panel, dir, config: () => config };
}

test('panel configure：保存后立刻把唤醒模型写进房间', async () => {
  const synced: string[] = [];
  const { panel, dir, config } = makePanel(async (sessionId) => {
    synced.push(sessionId);
  });
  try {
    const result = await panel.action({ type: 'configure', patch: { wakeModel: 'sub2/gpt-6-luna', wakeReasoningEffort: 'xhigh' } });
    assert.equal(result.ok, true);
    assert.deepEqual(synced, ['session-room']);
    assert.equal(config().wakeReasoningEffort, 'xhigh');
    const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as AutonomyConfig;
    assert.equal(disk.wakeReasoningEffort, 'xhigh');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('panel configure：同步房间失败不影响保存', async () => {
  const { panel, dir, config } = makePanel(async () => {
    throw new Error('房间不可用');
  });
  try {
    const result = await panel.action({ type: 'configure', patch: { wakeReasoningEffort: 'high' } });
    assert.equal(result.ok, true);
    assert.equal(config().wakeReasoningEffort, 'high');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeConfig：partial patch 未传 recallSource/mode 时保留 base 值，显式传入仍覆盖', () => {
  const base: AutonomyConfig = { ...DEFAULT_CONFIG, recallSource: 'http', mode: 'adaptive' };
  const preserved = normalizeConfig({ wakeModel: 'sub2/gpt-6.3-astra' }, base);
  assert.equal(preserved.recallSource, 'http');
  assert.equal(preserved.mode, 'adaptive');

  const explicit = normalizeConfig({ recallSource: 'off', mode: 'fixed' }, base);
  assert.equal(explicit.recallSource, 'off');
  assert.equal(explicit.mode, 'fixed');
});

test('panel configure：修改 wakeSession 时自动归档旧会话', async () => {
  const archived: string[] = [];
  const { panel, dir, config } = makePanel({
    archiveSession: async (sessionId) => {
      archived.push(sessionId);
    },
  });
  try {
    const result = await panel.action({ type: 'configure', patch: { wakeSession: 'session-room-2' } });
    assert.equal(result.ok, true);
    assert.equal(config().wakeSession, 'session-room-2');
    assert.deepEqual(archived, ['session-room']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('panel configure：未改 wakeSession 或清空时不归档', async () => {
  const archived: string[] = [];
  const { panel, dir, config } = makePanel({
    archiveSession: async (sessionId) => {
      archived.push(sessionId);
    },
  });
  try {
    const same = await panel.action({ type: 'configure', patch: { wakeModel: 'sub2/gpt-6-luna' } });
    assert.equal(same.ok, true);
    assert.deepEqual(archived, []);

    const cleared = await panel.action({ type: 'configure', patch: { wakeSession: '' } });
    assert.equal(cleared.ok, true);
    assert.equal(config().wakeSession, '');
    assert.deepEqual(archived, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('panel create-wake-session：创建新房间后自动归档旧会话', async () => {
  const archived: string[] = [];
  const { panel, dir, config } = makePanel({
    createWakeSession: async () => 'session-room-new',
    archiveSession: async (sessionId) => {
      archived.push(sessionId);
    },
  });
  try {
    const result = await panel.action({ type: 'create-wake-session' });
    assert.equal(result.ok, true);
    assert.equal(config().wakeSession, 'session-room-new');
    assert.deepEqual(archived, ['session-room']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('panel archiveSession：归档失败不阻塞配置保存与新建房间', async () => {
  const { panel, dir, config } = makePanel({
    createWakeSession: async () => 'session-room-new',
    archiveSession: async () => {
      throw new Error('归档服务不可用');
    },
  });
  try {
    const configured = await panel.action({ type: 'configure', patch: { wakeSession: 'session-room-2' } });
    assert.equal(configured.ok, true);
    assert.equal(config().wakeSession, 'session-room-2');
    const disk1 = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as AutonomyConfig;
    assert.equal(disk1.wakeSession, 'session-room-2');

    const created = await panel.action({ type: 'create-wake-session' });
    assert.equal(created.ok, true);
    assert.equal(config().wakeSession, 'session-room-new');
    const disk2 = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as AutonomyConfig;
    assert.equal(disk2.wakeSession, 'session-room-new');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
