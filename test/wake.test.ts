/**
 * 唤醒路径的护栏测试。
 *
 * 2026-11-19 真实事故：宿主重启后会话控制器还没就绪，`resolveAgent` 回了一个
 * 不认识的对象，旧代码盲目 cast 成 agent，读 `.session.seq` 直接抛错——而这是
 * 在 async wake 里逃出去的 rejection，DSH 的 fail-loud 让它把整个宿主带走。
 * 这两条钉子钉住：认不出就不当 agent；以及 wake 本身绝不向外抛。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { WakeDriver, type WakeDeps } from '../src/host/wake.js';
import type { AgentsFacade } from '../src/host/types.js';

function fakeAgent(id: string) {
  return {
    id,
    session: { id, seq: 5 },
    followup() {
      /* delivered */
    },
    runMaintenance<T>(task: () => Promise<T>): Promise<T> {
      return task();
    },
    whenIdle(): Promise<void> {
      return Promise.resolve();
    },
  };
}

function makeDriver(overrides: Partial<WakeDeps> = {}): WakeDriver {
  const agents: AgentsFacade = {
    get: () => undefined,
    resume: async () => ({ agent: fakeAgent('s1') as never, dispose: async () => {} }),
    roots: () => [],
  };
  return new WakeDriver({
    agents,
    timeZone: 'Asia/Shanghai',
    logger: { warn() {} },
    ...overrides,
  });
}

const request = {
  sessionId: 's1',
  runId: 'r1',
  trigger: 'manual' as const,
  openIntents: [],
};

test('wake-guard：控制器回 { error } 时记成失败，不把 error 对象当 agent', async () => {
  const driver = makeDriver({
    sessionController: () => ({ resolveAgent: async () => ({ error: { message: 'boom' } }) }),
  });
  const outcome = await driver.wake(request);
  assert.equal(outcome.status, 'error');
  assert.match(outcome.error ?? '', /boom/);
});

test('wake-guard：控制器回 resume 句柄 { agent } 时能拆出 agent 并跑完一轮', async () => {
  const driver = makeDriver({
    sessionController: () => ({ resolveAgent: async () => ({ agent: fakeAgent('s1'), dispose: async () => {} }) }),
  });
  const outcome = await driver.wake(request);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.sessionId, 's1');
});

test('wake-guard：认不出的对象一律不算 agent，退回 resume 那条路', async () => {
  let resumed = 0;
  const agents: AgentsFacade = {
    get: () => ({ id: 's1' }) as never, // 形状不全：没有 session / followup
    resume: async () => {
      resumed += 1;
      return { agent: fakeAgent('s1') as never, dispose: async () => {} };
    },
    roots: () => [],
  };
  const driver = makeDriver({ agents });
  const outcome = await driver.wake(request);
  assert.equal(resumed, 1);
  assert.equal(outcome.status, 'ok');
});

// ── 唤醒模型 ────────────────────────────────────────────────────────────
// 2026-12-15：真实宿主里 `sessionController.selectForNextRequest` 根本不存在，
// 配了 `wakeModel` 也被每次忽略（今天一轮轮全是宿主默认）。宿主真正的接口是
// `agent.model.select()`；它是会话级持久选择，网页里房间显示的模型也跟着它。

function agentWithModel(select: (selection: unknown) => void) {
  return { ...fakeAgent('s1'), model: { select } };
}

test('wake model：配了就在唤醒前写进会话（agent.model.select 收到 provider/model/effort）', async () => {
  const picks: unknown[] = [];
  const agent = agentWithModel((selection) => picks.push(selection));
  const driver = makeDriver({
    agents: { get: () => undefined, resume: async () => ({ agent: agent as never, dispose: async () => {} }), roots: () => [] },
    wakeModel: () => ({ provider: 'sub2', model: 'gpt-6.3-astra', reasoningEffort: 'medium' }),
    hostDefaultModel: () => ({ provider: 'wb', model: 'cn:deepseek-v4.1-flash', reasoningEffort: 'max' }),
  });
  const outcome = await driver.wake(request);
  assert.equal(outcome.status, 'ok');
  assert.deepEqual(picks, [{ provider: 'sub2', model: 'gpt-6.3-astra', reasoningEffort: 'medium' }]);
});

test('wake model：留空时选回宿主默认，不让上次选过的模型留在会话里', async () => {
  const picks: unknown[] = [];
  const agent = agentWithModel((selection) => picks.push(selection));
  const driver = makeDriver({
    agents: { get: () => undefined, resume: async () => ({ agent: agent as never, dispose: async () => {} }), roots: () => [] },
    hostDefaultModel: () => ({ provider: 'wb', model: 'cn:deepseek-v4.1-flash', reasoningEffort: 'max' }),
  });
  const outcome = await driver.wake(request);
  assert.equal(outcome.status, 'ok');
  assert.deepEqual(picks, [{ provider: 'wb', model: 'cn:deepseek-v4.1-flash', reasoningEffort: 'max' }]);
});

test('wake model：agent 上没有 model.select 时记 warn，唤醒照常完成', async () => {
  const warnings: string[] = [];
  const driver = makeDriver({
    logger: { warn(message: string) { warnings.push(message) } },
    wakeModel: () => ({ provider: 'sub2', model: 'gpt-6.3-astra' }),
  });
  const outcome = await driver.wake(request);
  assert.equal(outcome.status, 'ok');
  assert.match(warnings.join('\n'), /wake model sub2\/gpt-6\.3-astra ignored: agent has no model\.select/);
});

test('wake model：面板保存时立刻写进房间（syncModel 不等唤醒）', async () => {
  const picks: unknown[] = [];
  const agent = agentWithModel((selection) => picks.push(selection));
  const driver = makeDriver({
    agents: { get: () => agent as never, resume: async () => ({ agent: agent as never, dispose: async () => {} }), roots: () => [] },
    wakeModel: () => ({ provider: 'sub2', model: 'gpt-6-luna', reasoningEffort: 'xhigh' }),
  });
  const ok = await driver.syncModel('s1');
  assert.equal(ok, true);
  assert.deepEqual(picks, [{ provider: 'sub2', model: 'gpt-6-luna', reasoningEffort: 'xhigh' }]);
});

test('wake model：syncModel 拿不到房间时记 warn，不抛错', async () => {
  const warnings: string[] = [];
  const driver = makeDriver({
    logger: { warn(message: string) { warnings.push(message) } },
    agents: { get: () => undefined, resume: async () => { throw new Error('unused'); }, roots: () => [] },
    wakeModel: () => ({ provider: 'sub2', model: 'gpt-6-luna', reasoningEffort: 'xhigh' }),
  });
  const ok = await driver.syncModel('s1');
  assert.equal(ok, false);
  assert.match(warnings.join('\n'), /wake model not synced to s1/);
});
