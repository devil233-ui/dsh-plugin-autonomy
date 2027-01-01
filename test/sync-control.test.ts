import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createWorkroomSyncControl } from '../src/host/sync-control.js';

test('sync-control：status、定时隔离与到期自动解除跳过隔离期游标', () => {
  const dir = mkdtempSync(join(tmpdir(), 'da-sync-ctrl-'));
  try {
    const stateFile = join(dir, 'state.json');
    const aurabotConfigFile = join(dir, 'config.json');
    writeFileSync(aurabotConfigFile, JSON.stringify({ ext: { 'session-context-bridge': { enabled: true, isolated: false } } }));

    let now = 1_800_000_000_000;
    const ctrl = createWorkroomSyncControl({ stateFile, aurabotConfigFile, now: () => now });

    const s0 = ctrl.status();
    assert.equal(s0.enabled, true);
    assert.equal(s0.isolated, false);

    const s1 = ctrl.isolate({ minutes: 30, reason: '双盲测试' });
    assert.equal(s1.isolated, true);
    assert.equal(s1.isolationSource, 'runtime');
    assert.equal(s1.reason, '双盲测试');
    assert.equal(s1.isolatedUntil, now + 30 * 60_000);

    // 到期自动解除，并把双侧游标推进到 isolatedUntil
    const cutoff = s1.isolatedUntil;
    now += 35 * 60_000;
    const s2 = ctrl.status();
    assert.equal(s2.isolated, false);
    assert.equal(s2.isolationSource, '');
    assert.equal(s2.privateCursorTs, cutoff);
    assert.equal(s2.workroomCursorTs, cutoff);
    const persisted = JSON.parse(readFileSync(stateFile, 'utf8')) as { isolated: boolean; privateCursorTs: number };
    assert.equal(persisted.isolated, false);
    assert.equal(persisted.privateCursorTs, cutoff);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sync-control：resume 区分跳过隔离期与补同步', () => {
  const dir = mkdtempSync(join(tmpdir(), 'da-sync-resume-'));
  try {
    const stateFile = join(dir, 'state.json');
    const aurabotConfigFile = join(dir, 'config.json');
    writeFileSync(
      stateFile,
      JSON.stringify({
        privateCursorTs: 1000,
        workroomCursorTs: 2000,
        isolated: true,
        isolatedUntil: 0,
        isolatedReason: '盲测',
        isolatedSince: 1000,
      }),
    );

    let now = 5000;
    const ctrl = createWorkroomSyncControl({ stateFile, aurabotConfigFile, now: () => now });

    // catchUp=true 保留旧游标
    const sCatchUp = ctrl.resume({ catchUp: true });
    assert.equal(sCatchUp.isolated, false);
    assert.equal(sCatchUp.privateCursorTs, 1000);
    assert.equal(sCatchUp.workroomCursorTs, 2000);

    // catchUp=false 将游标推进到 now
    ctrl.isolate({ reason: '盲测2' });
    now = 9000;
    const sSkip = ctrl.resume({ catchUp: false });
    assert.equal(sSkip.isolated, false);
    assert.equal(sSkip.privateCursorTs, 9000);
    assert.equal(sSkip.workroomCursorTs, 9000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sync-control：识别面板 isolated 开关锁定状态', () => {
  const dir = mkdtempSync(join(tmpdir(), 'da-sync-panel-'));
  try {
    const stateFile = join(dir, 'state.json');
    const aurabotConfigFile = join(dir, 'config.json');
    writeFileSync(aurabotConfigFile, JSON.stringify({ ext: { 'session-context-bridge': { enabled: true, isolated: true } } }));

    const ctrl = createWorkroomSyncControl({ stateFile, aurabotConfigFile, now: () => 10_000 });
    const st = ctrl.status();
    assert.equal(st.isolated, true);
    assert.equal(st.isolationSource, 'panel');
    assert.equal(st.remainingText, '面板开关已锁定隔离');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
