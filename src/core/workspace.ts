/**
 * 她的房间建在哪个工作区。
 *
 * `sessionController.create()` 只给 `{ workspaceId }` 或 `{ cwd }` 二选一，
 * 不传就落到宿主的默认 cwd（通常是 `/root`）——那样房间会掉进「root」
 * 工作区、跟她的聊天会话（宿主默认工作区）分家，列表里还是一片未命名。
 *
 * 所以配置里那一栏允许用户写工作区 id 或绝对路径，由这里判形状：
 * 36 位 UUID 当 id 传，其余当 cwd 传。
 */
export const WAKE_ROOM_TITLE = '自主意识 · 她的房间';

/** 配置里没写标题时用内置那个。 */
export function wakeRoomTitle(raw: string): string {
  const value = raw.trim();
  return value === '' ? WAKE_ROOM_TITLE : value;
}

const WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WakeRoomRequest {
  readonly workspaceId?: string;
  readonly cwd?: string;
  /** 建会话时用的 agent preset id；留空＝宿主默认（standard）。 */
  readonly agentPreset?: string;
}

/**
 * Turn the configured values into the create() argument.
 *
 * `wakePreset` 只在 create() 时有效：宿主恢复会话用的是会话头里存的那个
 * `agentPreset`，已有房间换不了档，只能新建房间再把落点指过去。
 * Empty means "host default".
 */
export function wakeRoomRequest(raw: string, preset = ''): WakeRoomRequest {
  const value = raw.trim();
  const wanted = preset.trim();
  const request: WakeRoomRequest =
    value === '' ? {} : WORKSPACE_ID.test(value) ? { workspaceId: value } : { cwd: value };
  return wanted === '' ? request : { ...request, agentPreset: wanted };
}

/** Read back what a create() request asked for, for logs and error messages. */
export function describeWakeRoom(request: WakeRoomRequest): string {
  const where =
    request.workspaceId !== undefined
      ? `workspace ${request.workspaceId.slice(0, 8)}`
      : request.cwd !== undefined
        ? request.cwd
        : 'the host default workspace';
  return request.agentPreset === undefined ? where : `${where}, preset ${request.agentPreset}`;
}
