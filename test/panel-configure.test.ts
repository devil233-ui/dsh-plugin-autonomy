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

function makePanel(syncWakeModel?: (sessionId: string) => Promise<unknown>) {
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
    ...(syncWakeModel === undefined ? {} : { syncWakeModel }),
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
