import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isQuotaOrUpstreamError, Scheduler } from '../src/host/scheduler.js';
import { normalizeConfig, type AutonomyConfig } from '../src/host/settings.js';
import type { SessionState, StateStore } from '../src/host/state.js';
import type { AgentsFacade } from '../src/host/types.js';
import type { WakeOutcome, WakeRequest } from '../src/host/wake.js';

class MemoryState {
  readonly sessions: Record<string, SessionState> = {};

  session(sessionId: string, createWith?: number): SessionState | undefined {
    const existing = this.sessions[sessionId];
    if (existing !== undefined) return existing;
    if (createWith === undefined) return undefined;
    const created: SessionState = {
      sessionId,
      lastActivityAt: 0,
      nextCheckAt: createWith,
      intents: [],
      runs: [],
      counterRuns: 0,
    };
    this.sessions[sessionId] = created;
    return created;
  }

  update(sessionId: string, mutate: (state: SessionState) => void, createWith?: number): SessionState | undefined {
    const session = this.session(sessionId, createWith);
    if (session === undefined) return undefined;
    mutate(session);
    return session;
  }

  sessionIds(): string[] {
    return Object.keys(this.sessions);
  }
}

function makeScheduler(
  config: Partial<AutonomyConfig>,
  outcome: WakeOutcome,
  onQuotaError: (errorText: string) => void,
) {
  const state = new MemoryState();
  const full = normalizeConfig({ sessions: ['s1'], probability: 1, enabled: true, wakeModel: 'sub2/gpt-6.3-astra', ...config });
  const driver = {
    async wake(_req: WakeRequest): Promise<WakeOutcome> {
      return outcome;
    },
  };
  const agents = { roots: () => [], get: () => undefined } as unknown as AgentsFacade;
  const scheduler = new Scheduler({
    config: () => full,
    state: state as unknown as StateStore,
    driver: driver as unknown as never,
    agents,
    timeZone: 'Asia/Shanghai',
    logger: { warn: () => undefined },
    onQuotaError,
  });
  return { scheduler, state };
}

test('isQuotaOrUpstreamError 识别 429/503 与限流/过载错误且不误触普通错误', () => {
  assert.equal(isQuotaOrUpstreamError('sub2 API error (503): Service temporarily unavailable'), true);
  assert.equal(isQuotaOrUpstreamError('HTTP 429 Too Many Requests'), true);
  assert.equal(isQuotaOrUpstreamError('rate_limit_exceeded'), true);
  assert.equal(isQuotaOrUpstreamError('Rate Limit hit'), true);
  assert.equal(isQuotaOrUpstreamError('insufficient quota remaining'), true);
  assert.equal(isQuotaOrUpstreamError('upstream overloaded'), true);
  assert.equal(isQuotaOrUpstreamError('Service temporarily unavailable'), true);

  assert.equal(isQuotaOrUpstreamError('ENOENT: no such file'), false);
  assert.equal(isQuotaOrUpstreamError('SyntaxError: unexpected token'), false);
  assert.equal(isQuotaOrUpstreamError('socket hang up'), false);
});

test('sub2 唤醒遇 503/429 时立即触发配额检查钩子', async () => {
  const hits: string[] = [];
  const outcome: WakeOutcome = {
    status: 'ok',
    sessionId: 's1',
    observation: {
      decision: 'no_action',
      turnError: 'sub2 API error (503): {"message":"Service temporarily unavailable","type":"api_error"}',
      toolCalls: 0,
      spoke: false,
    },
  };
  const { scheduler, state } = makeScheduler({ wakeModel: 'sub2/gpt-6.3-astra', enabled: true }, outcome, (err) => hits.push(err));
  const session = state.session('s1', 0) as SessionState;
  session.nextCheckAt = 0;

  await scheduler.tick();
  assert.equal(hits.length, 1);
  assert.match(hits[0] ?? '', /503/);
});

test('非 sub2 模型遇 429/503 不触发配额检查钩子', async () => {
  const hits: string[] = [];
  const outcome: WakeOutcome = {
    status: 'error',
    sessionId: 's1',
    error: 'HTTP 429 Too Many Requests',
  };
  const { scheduler, state } = makeScheduler({ wakeModel: 'salgr/gpt-6.3-astra', enabled: true }, outcome, (err) => hits.push(err));
  const session = state.session('s1', 0) as SessionState;
  session.nextCheckAt = 0;

  await scheduler.tick();
  assert.equal(hits.length, 0);
});

test('15 秒防抖窗口内连续报错只触发一次，过窗口后可再次触发', async (t) => {
  let fakeNow = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => fakeNow);

  const hits: string[] = [];
  const outcome: WakeOutcome = {
    status: 'error',
    sessionId: 's1',
    error: 'HTTP 429 rate_limit',
  };
  const { scheduler, state } = makeScheduler({ wakeModel: 'sub2/gpt-6.3-astra', enabled: true, minIdleMinutes: 0 }, outcome, (err) => hits.push(err));
  const session = state.session('s1', 0) as SessionState;

  session.nextCheckAt = 0;
  await scheduler.tick();
  assert.equal(hits.length, 1);

  fakeNow += 5_000;
  session.nextCheckAt = 0;
  session.lastActivityAt = 0;
  await scheduler.tick();
  assert.equal(hits.length, 1, '防抖窗口内不应重复触发');

  fakeNow += 15_000;
  session.nextCheckAt = 0;
  session.lastActivityAt = 0;
  await scheduler.tick();
  assert.equal(hits.length, 2, '过防抖窗口后应允许再次触发');
});
