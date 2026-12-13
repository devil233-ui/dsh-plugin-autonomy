/**
 * 「冥想盆」（MemoryConstellations）的片段写入。
 *
 * 愿望原来只写进 aurabot 的 memory 模块；那边是按角色组织的印象库，冥想盆才是
 * 「星座」——它的每一条记忆都从逐条消息长出来，带主体、引文和指纹。愿望记进
 * 那边以后，唤醒回合的 `recall_memory` 合并查 MC 时就能一起召回。
 *
 * 三条通道的鉴权不一样（2026-12-13 实测）：
 * - `POST /api/recall`   免鉴权（所以 mc-inject 只读注入不用存凭据）；
 * - `POST /api/messages` 免鉴权（聊天记录回填）；
 * - `POST /api/memory`   要 session（`requireAuth` → `/login`）。
 *
 * 所以只有这里需要口令：先 `POST /login` 换 cookie，再带 cookie 写片段。
 * cookie 留在内存里复用，过期（302/401）就重登一次。
 */

export interface PotteryOptions {
  /** 站点根，例如 `http://127.0.0.1:3100`；空＝不写。 */
  url: string;
  /** 登录口令（MC 进程的 `LOGIN_PASSWORD`）；空＝不写。 */
  password: string;
}

export interface PotteryFragment {
  title: string;
  content: string;
  tags?: string[];
  /** MC 的状态字段，默认 permanent。 */
  status?: string;
}

export interface PotteryResult {
  ok: boolean;
  message?: string;
  id?: number;
}

export interface PotteryDeps {
  /** 测试注入；生产用全局 fetch。 */
  fetchImpl?: typeof fetch;
  /** 单次请求超时（毫秒），默认 8000。 */
  timeoutMs?: number;
}

export interface Pottery {
  /** 写一条片段。失败不抛，返回 `{ok:false, message}`。 */
  write(fragment: PotteryFragment): Promise<PotteryResult>;
}

interface LoginReply {
  ok: boolean;
  cookie?: string;
  message?: string;
}

function trimBase(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function cookieFrom(response: Response): string {
  const getSetCookie = (response.headers as { getSetCookie?: () => string[] }).getSetCookie;
  const list = typeof getSetCookie === 'function' ? getSetCookie.call(response.headers) : [];
  for (const raw of list) {
    const pair = raw.split(';')[0]?.trim() ?? '';
    if (pair !== '') return pair;
  }
  return '';
}

/**
 * 建一个写入器。`read` 每次现读配置，改了不用重启（口令与地址都在配置里）。
 */
export function createPottery(
  read: () => PotteryOptions,
  log: (level: 'info' | 'warn' | 'error', message: string) => void,
  deps: PotteryDeps = {},
): Pottery {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 8000;
  let cookie = '';

  const login = async (base: string, password: string): Promise<LoginReply> => {
    const response = await fetchImpl(`${base}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    // 登录成功是 302 跳首页；口令错是 401。
    if (response.status === 401) return { ok: false, message: '冥想盆登录失败（口令不对）' };
    const fresh = cookieFrom(response);
    if (fresh === '') return { ok: false, message: `冥想盆登录没拿到会话（HTTP ${response.status}）` };
    return { ok: true, cookie: fresh };
  };

  const post = async (base: string, fragment: PotteryFragment): Promise<Response> =>
    fetchImpl(`${base}/api/memory`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        title: fragment.title,
        content: fragment.content,
        tags: fragment.tags ?? [],
        status: fragment.status ?? 'permanent',
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

  return {
    async write(fragment: PotteryFragment): Promise<PotteryResult> {
      const options = read();
      const base = trimBase(options.url ?? '');
      const password = String(options.password ?? '').trim();
      if (base === '' || password === '') return { ok: false, message: '没配冥想盆地址或口令' };
      if (fragment.title.trim() === '' || fragment.content.trim() === '') {
        return { ok: false, message: '片段要有标题和正文' };
      }

      try {
        if (cookie === '') {
          const reply = await login(base, password);
          if (!reply.ok || reply.cookie === undefined) return { ok: false, message: reply.message ?? '登录失败' };
          cookie = reply.cookie;
        }
        let response = await post(base, fragment);
        if (response.status === 302 || response.status === 401) {
          // 会话过期：重登一次再写。
          cookie = '';
          const reply = await login(base, password);
          if (!reply.ok || reply.cookie === undefined) return { ok: false, message: reply.message ?? '重新登录失败' };
          cookie = reply.cookie;
          response = await post(base, fragment);
        }
        const text = await response.text();
        let body: { success?: unknown; id?: unknown; message?: unknown; error?: unknown } = {};
        try {
          body = JSON.parse(text) as typeof body;
        } catch {
          return { ok: false, message: `冥想盆回了非 JSON（HTTP ${response.status}）：${text.slice(0, 120)}` };
        }
        if (body.success === true) {
          const id = typeof body.id === 'number' ? body.id : undefined;
          log('info', `愿望片段已写进冥想盆${id === undefined ? '' : `（#${id}）`}`);
          return { ok: true, id };
        }
        const reason = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : text.slice(0, 120);
        return { ok: false, message: `冥想盆拒绝了这条片段（HTTP ${response.status}）：${reason}` };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
