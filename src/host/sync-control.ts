/**
 * 小房间 ↔ 主人 QQ 私聊上下文同步的共享控制层（单一真相）。
 *
 * 直接读写 aurabot 模块 `session-context-bridge` 的 `state.json`，
 * 并读取 `aurabot/config.json` 中 `ext['session-context-bridge']` 的面板开关。
 * 与 `aurabot` 侧的 `/隔离` 命令和私聊工具保持完全一致的到期自动解除与游标跳过语义。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_SYNC_STATE_FILE = join(
  homedir(),
  '.dsh',
  'plugins-data',
  'aurabot',
  'modules-data',
  'session-context-bridge',
  'state.json',
);

export const DEFAULT_AURABOT_CONFIG_FILE = join(
  homedir(),
  '.dsh',
  'plugins-data',
  'aurabot',
  'config.json',
);

const MAX_ISOLATE_MINUTES = 7 * 24 * 60;

export interface SyncState {
  privateCursorTs: number;
  workroomCursorTs: number;
  isolated: boolean;
  isolatedUntil: number;
  isolatedReason: string;
  isolatedSince: number;
}

export interface SyncStatus {
  enabled: boolean;
  isolated: boolean;
  isolationSource: '' | 'panel' | 'runtime';
  isolatedUntil: number;
  remainingMs: number;
  remainingText: string;
  reason: string;
  privateCursorTs: number;
  workroomCursorTs: number;
}

export interface WorkroomSyncControl {
  status(): SyncStatus;
  isolate(input?: { minutes?: number; reason?: string }): SyncStatus;
  resume(input?: { catchUp?: boolean }): SyncStatus;
}

export interface WorkroomSyncControlOptions {
  stateFile?: string;
  aurabotConfigFile?: string;
  now?: () => number;
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, value: SyncState): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

function formatRemaining(ms: number): string {
  const n = Math.max(0, Number(ms) || 0);
  if (n <= 0) return '永久（直到手动解除）';
  const totalSec = Math.ceil(n / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  if (h > 0) return `${h} 小时 ${m} 分钟`;
  if (m > 0) return `${m} 分钟`;
  return `${totalSec} 秒`;
}

export function createWorkroomSyncControl(options: WorkroomSyncControlOptions = {}): WorkroomSyncControl {
  const stateFile = options.stateFile ?? DEFAULT_SYNC_STATE_FILE;
  const aurabotConfigFile = options.aurabotConfigFile ?? DEFAULT_AURABOT_CONFIG_FILE;
  const nowFn = options.now ?? (() => Date.now());

  const readModuleSettings = (): { enabled: boolean; isolated: boolean } => {
    const cfg = readJsonSafe(aurabotConfigFile);
    const ext = cfg?.['ext'];
    const modCfg =
      ext !== null && typeof ext === 'object' && !Array.isArray(ext)
        ? (ext as Record<string, unknown>)['session-context-bridge']
        : undefined;
    const rec =
      modCfg !== null && typeof modCfg === 'object' && !Array.isArray(modCfg)
        ? (modCfg as Record<string, unknown>)
        : null;
    return {
      enabled: rec?.['enabled'] !== false,
      isolated: rec?.['isolated'] === true,
    };
  };

  const loadState = (): SyncState => {
    const raw = readJsonSafe(stateFile);
    if (raw !== null) {
      return {
        privateCursorTs: Number(raw['privateCursorTs']) || 0,
        workroomCursorTs: Number(raw['workroomCursorTs']) || 0,
        isolated: raw['isolated'] === true,
        isolatedUntil: Number(raw['isolatedUntil']) || 0,
        isolatedReason: String(raw['isolatedReason'] ?? ''),
        isolatedSince: Number(raw['isolatedSince']) || 0,
      };
    }
    const ts = nowFn();
    return {
      privateCursorTs: ts,
      workroomCursorTs: ts,
      isolated: false,
      isolatedUntil: 0,
      isolatedReason: '',
      isolatedSince: 0,
    };
  };

  const computeStatus = (): SyncStatus => {
    const now = nowFn();
    const settings = readModuleSettings();
    const state = loadState();
    let expired = false;

    if (state.isolated && state.isolatedUntil > 0 && now >= state.isolatedUntil) {
      const cutoff = state.isolatedUntil;
      state.isolated = false;
      state.isolatedUntil = 0;
      state.isolatedReason = '';
      state.isolatedSince = 0;
      // 到期自动恢复时跳过隔离期内容，保持双盲不剧透
      state.privateCursorTs = Math.max(state.privateCursorTs, cutoff);
      state.workroomCursorTs = Math.max(state.workroomCursorTs, cutoff);
      expired = true;
    }

    if (expired) {
      writeJsonAtomic(stateFile, state);
    }

    const isolated = settings.isolated || state.isolated;
    const isolationSource: SyncStatus['isolationSource'] = settings.isolated
      ? 'panel'
      : state.isolated
        ? 'runtime'
        : '';
    const isolatedUntil = state.isolated ? state.isolatedUntil : 0;
    const remainingMs = isolatedUntil > now ? isolatedUntil - now : 0;
    const remainingText = isolated
      ? isolationSource === 'panel'
        ? '面板开关已锁定隔离'
        : formatRemaining(remainingMs)
      : '';

    return {
      enabled: settings.enabled,
      isolated,
      isolationSource,
      isolatedUntil,
      remainingMs,
      remainingText,
      reason: state.isolated ? state.isolatedReason : '',
      privateCursorTs: state.privateCursorTs,
      workroomCursorTs: state.workroomCursorTs,
    };
  };

  return {
    status: () => computeStatus(),
    isolate: (input = {}) => {
      const now = nowFn();
      const state = loadState();
      const rawMins = Number(input.minutes) || 0;
      const mins = rawMins > 0 ? Math.min(Math.floor(rawMins), MAX_ISOLATE_MINUTES) : 0;
      const next: SyncState = {
        ...state,
        isolated: true,
        isolatedSince: now,
        isolatedUntil: mins > 0 ? now + mins * 60_000 : 0,
        isolatedReason: String(input.reason ?? '').trim().slice(0, 200),
      };
      writeJsonAtomic(stateFile, next);
      return computeStatus();
    },
    resume: (input = {}) => {
      const now = nowFn();
      const state = loadState();
      const next: SyncState = {
        ...state,
        isolated: false,
        isolatedSince: 0,
        isolatedUntil: 0,
        isolatedReason: '',
      };
      if (input.catchUp !== true) {
        next.privateCursorTs = Math.max(next.privateCursorTs, now);
        next.workroomCursorTs = Math.max(next.workroomCursorTs, now);
      }
      writeJsonAtomic(stateFile, next);
      return computeStatus();
    },
  };
}
