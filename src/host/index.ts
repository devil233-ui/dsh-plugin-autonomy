/**
 * dsh-autonomy — an autonomy loop for DSH agent sessions.
 *
 * Semantics carried over from whalelife-plugin-autonomy and
 * its upstream `whalelife` original: the *host* decides when to wake a
 * session (a jittered interval, then a probability gate, optionally scaled by
 * how long the session has been quiet), and the model decides what to do with
 * the awakened moment — including doing nothing. The plugin never makes the
 * model set its own timers; a self-scheduled wake exists only as an explicit
 * supplement an agent may request with `autonomy_schedule`.
 *
 * Wire-up:
 *   - config from `<DSH_HOME>/autonomy/config.json`
 *   - per-session state in `<DSH_HOME>/autonomy/state.json`
 *   - Scheduler sweeps due sessions every 15s
 *   - WakeDriver reuses the live agent or resumes a cold session, delivers a
 *     notice-sourced framing message, and observes the settled turn
 *   - autonomy_* tools are registered on every root agent
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';

import { markOutbox, pendingItems, sweepExpired } from '../core/outbox.js';
import { parseWakeModel, syncWakeModelFromSessionEvent } from '../core/model.js';
import { ModelDirectory, type LlmLike } from './models.js';
import { describeWakeRoom, wakeRoomRequest, wakeRoomTitle } from '../core/workspace.js';
import { interjectionDenied, markWakeSpeech, parseSpeakEvents, speakDenied } from '../core/speak.js';
import { loadConfig, saveConfig, type AutonomyConfig } from './settings.js';
import { StateStore } from './state.js';
import { Scheduler } from './scheduler.js';
import { Reviewer } from './reviewer.js';
import { WakeDriver, type SessionControllerLike } from './wake.js';
import { registerAutonomyTools } from './tools.js';
import { PanelService, installPanelRoutes } from './panel.js';
import { createWakeRoomPreStepHandler, extractRecentSessionContext, MemoryRecall } from './recall.js';
import { MoodProbe } from './mood.js';
import { WishStore } from './wishes.js';
import { createPottery } from './pottery.js';
import type { Wish } from '../core/wish.js';
import { WakeChatlog } from './chatlog.js';
import { createWorkroomSyncControl } from './sync-control.js';
import { listRootAgents, sessionLogOf, type AgentsFacade } from './types.js';
import { PLUGIN_NAME } from './framing.js';

export const name = PLUGIN_NAME;
export const inject = ['agents', 'tools'];

function resolveDataDir(): string {
  const home = process.env['DSH_HOME'];
  const base = home !== undefined && home !== '' ? home : join(homedir(), '.dsh');
  return join(base, 'autonomy');
}

function resolveTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function apply(ctx: Context): void {
  const dataDir = resolveDataDir();
  const timeZone = resolveTimeZone();
  const logger = {
    warn: (message: string) => ctx.logger.warn(message),
    error: (message: string) => ctx.logger.error(message),
    info: (message: string) => ctx.logger.info(message),
  };

  let config: AutonomyConfig = loadConfig(dataDir, logger);

  const state = new StateStore(dataDir, config.maxRuns, config.maxIntents);
  // 面板下拉框用的模型目录；读不到只是少几项，不影响唤醒。
  const modelDirectory = new ModelDirectory();
  const llm = (): LlmLike | undefined => {
    try {
      return ctx.get('llm') as unknown as LlmLike | undefined;
    } catch {
      return undefined;
    }
  };
  let schedulerRef: Scheduler | undefined;
  const driver = new WakeDriver({
    agents: ctx.agents as unknown as AgentsFacade,
    timeZone,
    speakTargets: () => config.speakTargets,
    wakeModel: () => parseWakeModel(config.wakeModel, config.wakeReasoningEffort),
    // wakeModel 留空时选回宿主当前的默认模型，否则上一次显式选过的模型会留在会话里。
    hostDefaultModel: () => {
      try {
        const service = ctx.get('agentDefaultModel') as unknown as
          | { currentSelection?: () => { provider?: unknown; model?: unknown; reasoningEffort?: unknown } }
          | undefined;
        const current = service?.currentSelection?.();
        if (
          current === undefined
          || typeof current.provider !== 'string'
          || typeof current.model !== 'string'
          || current.provider === ''
          || current.model === ''
        ) {
          return undefined;
        }
        return {
          provider: current.provider,
          model: current.model,
          ...(typeof current.reasoningEffort === 'string' && current.reasoningEffort !== ''
            ? { reasoningEffort: current.reasoningEffort }
            : {}),
        };
      } catch {
        return undefined;
      }
    },
    logger,
    // 冷会话按控制器恢复，才带得上预设与模型；取不到就退回裸 resume。
    sessionController: () => {
      try {
        return ctx.get('sessionController') as unknown as SessionControllerLike | undefined;
      } catch {
        return undefined;
      }
    },
    onPhase: (sessionId, runId, phase) => {
      if (phase === 'settling') schedulerRef?.markSettling(sessionId, runId);
    },
  });
  let panel: PanelService | undefined;
  // 排队消息的投递口：调度器每 15 秒扫一遍，服务对象在同一次 apply 里稍后才
  // 构造好，所以这里先留一个可替换的引用。
  let drainOutboxRef: (() => Promise<void>) | undefined;
  // 日记里许下的愿望：与意图台账并列，单独一个文件，不属于任何会话。
  // 它们不再铺进每轮唤醒提示（十几条愿望和她这一轮要做的事无关，纯占篇幅），
  // 改成记进她的记忆库，醒来时按这一轮的素材召回，相关的才浮出来。
  // 冥想盆的片段写入：与 memory 模块并行，两边都记，哪边失败都不影响愿望本身
  // 落盘。地址与口令从配置现读，改了不用重启。
  const pottery = createPottery(
    () => ({ url: config.mcUrl, password: config.mcPassword }),
    (level, message) => logger[level](message),
  );
  const mirrorWishToPottery = (wish: Wish): void => {
    const day = wish.day.trim();
    const source = wish.source.trim();
    void pottery
      .write({
        title: `愿望（${day === '' ? '日记里' : day}）`,
        content: `${wish.text}${source === '' ? '' : `\n（日记原文：${source}）`}`,
        tags: ['wish'],
      })
      .then((result) => {
        if (!result.ok) logger.warn(`愿望没写进冥想盆：${result.message ?? '原因不明'}`);
      })
      .catch((error: unknown) => logger.warn(`愿望写进冥想盆失败：${error instanceof Error ? error.message : String(error)}`));
  };
  const mirrorWishToMemory = (wish: Wish): void => {
    mirrorWishToPottery(wish);
    let bridge: { call?: (input: { module: string; method: string; args?: unknown }) => Promise<unknown> } | undefined;
    try {
      bridge = ctx.get('aurabot') as unknown as typeof bridge;
    } catch {
      bridge = undefined;
    }
    if (bridge === undefined || typeof bridge.call !== 'function') return;
    const day = wish.day.trim();
    void bridge
      .call({
        module: 'memory',
        method: 'add',
        args: {
          text: `愿望（${day === '' ? '日记里' : day}）：${wish.text}`,
          aboutName: '鲸屿',
          importance: 0.6,
          tags: ['wish'],
          source: 'wish',
        },
      })
      .then((result) => {
        const answer = result as { ok?: boolean; message?: string } | null;
        if (answer !== null && answer.ok === false) logger.warn(`愿望没记进记忆库：${answer.message ?? '原因不明'}`);
      })
      .catch((error: unknown) => {
        logger.warn(`愿望记进记忆库失败：${error instanceof Error ? error.message : String(error)}`);
      });
  };
  const wishStore = new WishStore({
    file: join(dataDir, 'wishes.json'),
    now: () => Date.now(),
    log: logger,
    onAdd: mirrorWishToMemory,
  });
  let reviewRef: (() => Promise<void>) | undefined;
  const scheduler = new Scheduler({
    config: () => config,
    state,
    driver,
    agents: ctx.agents as unknown as AgentsFacade,
    timeZone,
    logger,
    onChange: () => {
      panel?.notify();
    },
    drainOutbox: async () => {
      await drainOutboxRef?.();
    },
    recall: async (query) => memoryRecall.recall(query),
    mood: () => moodProbe.read(),
    review: async () => {
      await reviewRef?.();
    },
  });

  const applyConfig = (next: AutonomyConfig): void => {
    config = next;
    state.setLimits(next.maxRuns, next.maxIntents);
    saveConfig(dataDir, next);
    if (next.enabled) scheduler.start();
    else scheduler.stop();
    scheduler.rescheduleAll();
    panel?.notify();
  };

  schedulerRef = scheduler;

  panel = new PanelService({
    dataDir,
    timeZone: () => (config.timezone !== '' ? config.timezone : timeZone),
    getConfig: () => config,
    setConfig: applyConfig,
    state,
    scheduler,
    wishes: wishStore,
    isLive: (sessionId: string) => {
      try {
        return ctx.agents.get(sessionId as never) !== undefined;
      } catch {
        return false;
      }
    },
    createWakeSession: async () => {
      const controller = ctx.get('sessionController') as unknown as
        | {
            create?: (input: Record<string, unknown>) => Promise<{ sessionId: string }>;
            rename?: (input: { sessionId: string; title: string }) => Promise<unknown>;
          }
        | undefined;
      if (controller === undefined || typeof controller.create !== 'function') {
        throw new Error('宿主的会话控制器不可用，无法新建会话');
      }
      const request = wakeRoomRequest(config.wakeWorkspace, config.wakePreset);
      const created = await controller.create({ ...request });
      const sessionId = String(created.sessionId);
      // create() 不会给标题：不取名的话面板里就是一条「未命名」。
      if (typeof controller.rename === 'function') {
        try {
          await controller.rename({ sessionId, title: wakeRoomTitle(config.wakeTitle) });
        } catch (error) {
          logger.warn(`命名房间失败（${sessionId}）：${String(error)}`);
        }
      }
      logger.info(`新建唤醒房间 ${sessionId}，落在 ${describeWakeRoom(request)}`);
      return sessionId;
    },
    log: (message: string) => logger.info(message),
    listModels: () => modelDirectory.list(),
    modelNotes: () => modelDirectory.notes(),
    syncWakeModel: (sessionId: string) => driver.syncModel(sessionId),
    archiveSession: async (sessionId: string) => {
      let reg: { archivedSessionIds?: string[]; archiveSession?: (id: string) => unknown } | undefined;
      try {
        reg = ctx.get('workspaceRegistry') as unknown as typeof reg;
      } catch {
        reg = undefined;
      }
      if (reg === undefined || typeof reg.archiveSession !== 'function') return;
      if ((reg.archivedSessionIds ?? []).includes(sessionId)) return;
      const result = (await reg.archiveSession(sessionId)) as boolean | { ok?: boolean; message?: string } | undefined;
      if (result === false || (typeof result === 'object' && result !== null && result.ok === false)) {
        const message = typeof result === 'object' && result !== null && typeof result.message === 'string'
          ? result.message
          : '归档会话失败';
        throw new Error(message);
      }
      logger.info(`已自动归档旧唤醒房间 ${sessionId}`);
    },
  });
  const disposePanel = installPanelRoutes(ctx, panel);

  const services = {
    config: () => config,
    state,
    scheduler,
    // 愿望栏：她可以自己 list / fulfill / note / reopen / drop（台账之外，不当待办）。
    wishes: {
      list: () => wishStore.list(),
      fulfill: (id: string, note?: string) => wishStore.fulfill(id, note),
      reopen: (id: string) => wishStore.reopen(id),
      setNote: (id: string, note: string) => wishStore.setNote(id, note),
      drop: (id: string) => wishStore.drop(id),
    },
    // 小房间 ↔ 主人私聊上下文同步隔离控制（仅在小房间会话挂载同名工具）。
    syncControl: createWorkroomSyncControl(),
    now: () => Date.now(),
    log: (level: 'info' | 'warn' | 'error', message: string) => logger[level](message),
    // 说话走 dsh-aurabot-qq 的服务（同进程直接调用），不经它的 tools.restrict：
    // 群会话里的工具闸只在「这一轮不是主人」时收起工具，管不到这条服务路径；
    // 目标白名单、试运行、总开关仍然是 dsh-aurabot-qq 自己的 canSend 说了算。
    say: async (target: string, text: string): Promise<unknown> => {
      // 唤醒回合说出去的话带标记，QQ 里能看出这是她自己醒来时说的。
      const said = markWakeSpeech(text);
      let bridge: { send?: (input: { target?: string; text: string }) => Promise<unknown> } | undefined;
      try {
        bridge = ctx.get('aurabot') as unknown as typeof bridge;
      } catch {
        bridge = undefined;
      }
      if (bridge === undefined || typeof bridge.send !== 'function') {
        return { ok: false, message: 'aurabot 服务不可用（没装 dsh-aurabot-qq 插件）' };
      }
      return target === '' ? await bridge.send({ text: said }) : await bridge.send({ target, text: said });
    },
    recentEvents: async (): Promise<unknown> => {
      try {
        const bridge = ctx.get('aurabot') as unknown as {
          events?: (query: { after?: number; limit?: number }) => Promise<unknown>;
        };
        if (typeof bridge.events === 'function') return await bridge.events({ after: 0, limit: 400 });
      } catch {
        // 拿不到就当没有可用的近期事件；守卫退化成只查名单。
      }
      return undefined;
    },
  };

  // 投递排在队里的话：目标一空下来就发，过期就作废。判定与 autonomy_say 用
  // 同一组纯函数，所以排队前后的行为完全一致。
  drainOutboxRef = async (): Promise<void> => {
    const room = config.wakeSession.trim();
    if (room === '') return;
    const queued = state.session(room)?.outbox ?? [];
    if (queued.length === 0) return;
    state.update(room, (session) => {
      session.outbox = sweepExpired(session.outbox ?? [], Date.now());
    }, Date.now());
    for (const item of pendingItems(state.session(room)?.outbox ?? [])) {
      if (speakDenied(item.target, config.speakTargets) !== '') continue;
      const blocked = interjectionDenied(
        item.target,
        parseSpeakEvents(await services.recentEvents()),
        Date.now(),
        config.answerWindowMinutes * 60_000,
      );
      if (blocked !== '') continue;
      let delivered: { ok?: boolean; message?: string } = { ok: false };
      try {
        delivered = (await services.say(item.target, item.text)) as { ok?: boolean; message?: string };
      } catch (error) {
        delivered = { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      const sent = delivered.ok === true;
      state.update(room, (session) => {
        session.outbox = markOutbox(
          session.outbox ?? [],
          item.id,
          sent ? 'sent' : 'failed',
          sent ? (delivered.message ?? 'sent') : (delivered.message ?? 'send failed'),
        );
      }, Date.now());
      logger.info(`[autonomy] outbox ${item.id} → ${item.target === '' ? 'owner private' : item.target}: ${sent ? 'sent' : 'failed'}`);
    }
  };

  // 召回走记忆库自己的只读接口；它跟 dsh-aurabot-qq 无关，dsh-aurabot-qq 那边只剩它自己跑的系统回合。
  // 心情走 dsh-aurabot-qq 的 mood 模块（同进程直接拿对象）。拿不到就当这轮没有心情。
  const moodProbe = new MoodProbe({
    module: () => (ctx.get('aurabot') as unknown as { use?: (id: string) => unknown } | undefined)?.use?.('mood'),
    log: logger,
  });

  const memoryRecall = new MemoryRecall({
    source: () => config.recallSource,
    aurabot: () => {
      try {
        return ctx.get('aurabot') as unknown as
          | { call?: (input: { module: string; method: string; args?: unknown[] }) => Promise<unknown> }
          | undefined;
      } catch {
        return undefined;
      }
    },
    url: () => config.recallUrl,
    limit: () => config.recallLimit,
    timeoutMs: () => config.recallTimeoutMs,
    maxChars: () => config.recallMaxChars,
    log: logger,
  });

  ctx.on(
    'agent/pre-step',
    createWakeRoomPreStepHandler({
      wakeSession: () => config.wakeSession,
      recall: (query) => memoryRecall.recall(query),
      recentContext: (agent) => extractRecentSessionContext(sessionLogOf(agent.session)),
      personaReminderEnabled: () => config.personaReminderEnabled,
      personaReminderText: () => config.personaReminderText,
      log: logger,
    }),
  );

  // 复盘那一轮走 dsh-aurabot-qq 的系统回合（不占任何聊天），记忆走它的 memory 模块；
  // 两样都拿不到就退回确定性模板，复盘照做，只是不蒸馏。
  const reviewer = new Reviewer({
    config: () => config,
    state,
    dataDir,
    now: () => Date.now(),
    log: logger,
    runTurn: async (prompt, options) => {
      const bridge = ctx.get('aurabot') as unknown as
        | { hub?: { runSystemTurn?: (name: string, title: string, prompt: string, opts: Record<string, unknown>) => Promise<unknown> } }
        | undefined;
      const hub = bridge?.hub;
      if (hub === undefined || typeof hub.runSystemTurn !== 'function') throw new Error('dsh-aurabot-qq 的 hub 不可用');
      const reply = await hub.runSystemTurn('autonomy-review', '自主 · 复盘', prompt, {
        timeoutMs: options.timeoutMs,
        noTools: true,
        key: 'review',
      });
      return String(reply ?? '');
    },
    // 写记忆默认关着：库那边只开了召回，memory 模块也停着，硬写只会得到
    // 一句「模块没在跑」。真要用时开 reviewWriteMemory，失败照实返回给日志。
    remember: async (text) => {
      if (!config.reviewWriteMemory) return 'reviewWriteMemory 关着，没写';
      const bridge = ctx.get('aurabot') as unknown as
        | { call?: (input: { module: string; method: string; args: unknown[] }) => Promise<unknown> }
        | undefined;
      if (bridge === undefined || typeof bridge.call !== 'function') return 'dsh-aurabot-qq 的 call 不可用';
      const result = (await bridge.call({ module: 'memory', method: 'addEvent', args: [{ text, tags: ['自主', '复盘'], importance: 0.5 }] })) as
        | { ok?: boolean; message?: string }
        | undefined;
      if (result?.ok !== true) return result?.message ?? '记忆模块没给回执';
      return undefined;
    },
  });
  reviewRef = async (): Promise<void> => {
    await reviewer.maybeReview();
  };

  // Tools live on the agent scope, so they are re-registered for every root
  // agent the registry publishes — including ones resumed by a cold wake.
  const registered = new WeakSet<Agent>();
  const wakeChatlog = new WakeChatlog(dataDir, () => (config.timezone !== '' ? config.timezone : timeZone), logger);

  const registerOne = (agent: Agent): void => {
    if (registered.has(agent)) return;
    registered.add(agent);
    try {
      const session = (agent as unknown as { session?: { id?: string; seq?: number } }).session;
      if (session?.id) {
        const events = sessionLogOf(session);
        const curSeq = typeof session.seq === 'number' && Number.isFinite(session.seq) ? session.seq : events.length;
        wakeChatlog.initCursor(session.id, Math.max(curSeq, events.length));
      }
    } catch (error) {
      logger.warn(`dsh-autonomy: could not init wake chatlog cursor on agent ${String(agent.id)} (${String(error)})`);
    }
    try {
      const session = (agent as unknown as { session?: { id?: string } }).session;
      const sessionId = typeof session?.id === 'string' ? session.id : '';
      const wakeSessionId = config.wakeSession.trim();
      registerAutonomyTools(agent.ctx, agent, services, {
        includeSyncControl: sessionId !== '' && sessionId === wakeSessionId,
      });
    } catch (error) {
      logger.warn(`dsh-autonomy: could not register tools on agent ${String(agent.id)} (${String(error)})`);
    }
  };
  (ctx as unknown as { on(name: string, fn: (session: unknown, event: unknown) => void): void }).on('session/event', (session, event) => {
    try {
      const sess = (session ?? {}) as { id?: string };
      const synced = syncWakeModelFromSessionEvent({
        config,
        sessionId: sess.id,
        event,
        isApplying: sess.id !== undefined && driver.isApplyingModel(sess.id),
      });
      if (synced !== undefined) {
        config = synced.next;
        saveConfig(dataDir, config);
        panel?.notify();
        logger.info(
          `dsh-autonomy: synced wake model from room ${sess.id}: ${synced.wakeModel}${synced.wakeReasoningEffort ? ` (${synced.wakeReasoningEffort})` : ''}`,
        );
        return;
      }
      const ev = (event ?? {}) as { type?: string; data?: { crematorCopy?: boolean } };
      if (ev.type !== 'turn/end' || ev.data?.crematorCopy === true) return;
      const wakeId = config.wakeSession.trim();
      if (!wakeId || sess.id !== wakeId) return;
      wakeChatlog.recordTurn(wakeId, sessionLogOf(sess));
    } catch (error) {
      logger.warn(`dsh-autonomy: session event listener error (${error instanceof Error ? error.message : String(error)})`);
    }
  });
  ctx.on('agent/created', ({ agent }) => {
    registerOne(agent as Agent);
    return undefined;
  });
  for (const agent of listRootAgents(ctx.agents as unknown as AgentsFacade)) registerOne(agent as Agent);

  if (config.enabled) scheduler.start();

  // 模型目录是只读素材：apply 时拉一次、五秒后再补一次（llm 服务可能比本插件起得晚），
  // 之后十分钟刷一次。宿主里换了模型不用重启插件。
  const refreshModels = (): void => {
    void modelDirectory.refresh(llm());
  };

  ctx.effect(() => {
    refreshModels();
    const retry = setTimeout(refreshModels, 5_000);
    const timer = setInterval(refreshModels, 10 * 60 * 1000);
    return () => {
      clearTimeout(retry);
      clearInterval(timer);
      scheduler.stop();
      disposePanel?.();
    };
  }, 'dsh-autonomy:lifecycle');

  logger.info(
    `dsh-autonomy: started (interval ${config.intervalMinutes}m ±${Math.round(config.jitterRatio * 100)}%, p=${config.probability}, mode=${config.mode}, data ${dataDir})`,
  );
}
