/**
 * 愿望的持久化。
 *
 * 单独一个文件（`<dataDir>/wishes.json`），不塞进按会话组织的 `state.json`：
 * 愿望是跨会话的事实，属于她而不是某一条聊天。写入走临时文件 + rename，
 * 崩溃不会留下半个 JSON。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { sameWish, trimWishes, trimWishNote, trimWishText, type Wish } from '../core/wish.js';

export interface WishInput {
  text: string;
  day: string;
  source: string;
  note?: string;
}

export interface WishStoreDeps {
  file: string;
  now: () => number;
  idFactory?: () => string;
  log?: { warn(message: string): void };
  /**
   * 记下一条新愿望之后的通知口。愿望不再塞进每轮唤醒提示，改由这里送进记忆库，
   * 唤醒时靠按素材召回取到——所以「记进记忆库」是记录的一部分，不另起定时任务。
   */
  onAdd?: (wish: Wish) => void;
}

function newId(): string {
  return `w${Math.random().toString(16).slice(2, 10)}`;
}

export class WishStore {
  readonly #deps: WishStoreDeps;
  #items: Wish[];

  constructor(deps: WishStoreDeps) {
    this.#deps = deps;
    this.#items = this.#load();
  }

  list(): readonly Wish[] {
    return this.#items;
  }

  /** 重复的不再记：归一化后一方包含另一方即视为同一条。 */
  add(input: WishInput): { ok: true; wish: Wish } | { ok: false; reason: 'empty' | 'duplicate' } {
    const text = trimWishText(input.text);
    if (text === '') return { ok: false, reason: 'empty' };
    if (this.#items.some((wish) => sameWish(wish.text, text))) return { ok: false, reason: 'duplicate' };

    const note = input.note === undefined ? '' : trimWishNote(input.note);
    const wish: Wish = {
      id: (this.#deps.idFactory ?? newId)(),
      text,
      day: String(input.day ?? '').trim(),
      source: String(input.source ?? '').trim(),
      addedAt: new Date(this.#deps.now()).toISOString(),
      ...(note === '' ? {} : { note }),
    };
    this.#items = trimWishes([...this.#items, wish]);
    this.#flush();
    this.#deps.onAdd?.(wish);
    return { ok: true, wish };
  }

  /** 将愿望归档为「已实现」；若传 note（含空串）则同步更新/清空备注，否则保留原备注。 */
  fulfill(id: string, note?: string): Wish | null {
    const idx = this.#items.findIndex((wish) => wish.id === id);
    if (idx === -1) return null;
    const prev = this.#items[idx]!;
    const next: Wish = {
      ...prev,
      status: 'fulfilled',
      fulfilledAt: new Date(this.#deps.now()).toISOString(),
    };
    if (note !== undefined) {
      const cleaned = trimWishNote(note);
      if (cleaned === '') delete next.note;
      else next.note = cleaned;
    }
    this.#items = [...this.#items.slice(0, idx), next, ...this.#items.slice(idx + 1)];
    this.#flush();
    return next;
  }

  /** 将已实现的愿望恢复为未实现（保留备注）。 */
  reopen(id: string): Wish | null {
    const idx = this.#items.findIndex((wish) => wish.id === id);
    if (idx === -1) return null;
    const prev = this.#items[idx]!;
    const next: Wish = { ...prev };
    delete next.status;
    delete next.fulfilledAt;
    this.#items = [...this.#items.slice(0, idx), next, ...this.#items.slice(idx + 1)];
    this.#flush();
    return next;
  }

  /** 为任意愿望（未实现或已实现）设置或清空备注。 */
  setNote(id: string, note: string): Wish | null {
    const idx = this.#items.findIndex((wish) => wish.id === id);
    if (idx === -1) return null;
    const prev = this.#items[idx]!;
    const cleaned = trimWishNote(note);
    const next: Wish = { ...prev };
    if (cleaned === '') delete next.note;
    else next.note = cleaned;
    this.#items = [...this.#items.slice(0, idx), next, ...this.#items.slice(idx + 1)];
    this.#flush();
    return next;
  }

  drop(id: string): boolean {
    const next = this.#items.filter((wish) => wish.id !== id);
    if (next.length === this.#items.length) return false;
    this.#items = next;
    this.#flush();
    return true;
  }

  #load(): Wish[] {
    try {
      const raw = JSON.parse(readFileSync(this.#deps.file, 'utf8')) as unknown;
      if (!Array.isArray(raw)) return [];
      const out: Wish[] = [];
      for (const row of raw) {
        if (typeof row !== 'object' || row === null) continue;
        const item = row as Partial<Wish>;
        if (typeof item.id !== 'string' || typeof item.text !== 'string') continue;
        const wish: Wish = {
          id: item.id,
          text: item.text,
          day: typeof item.day === 'string' ? item.day : '',
          source: typeof item.source === 'string' ? item.source : '',
          addedAt: typeof item.addedAt === 'string' ? item.addedAt : '',
        };
        if (item.status === 'fulfilled' || item.status === 'open') wish.status = item.status;
        if (typeof item.fulfilledAt === 'string' && item.fulfilledAt !== '') wish.fulfilledAt = item.fulfilledAt;
        if (typeof item.note === 'string' && item.note.trim() !== '') wish.note = item.note;
        out.push(wish);
      }
      return out;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== 'ENOENT') this.#deps.log?.warn(`wishes.json 读取失败：${String(error)}`);
      // 文件不存在属于正常首次运行；把加载失败也当成空，避免插件起不来。
      return [];
    }
  }

  #flush(): void {
    try {
      mkdirSync(dirname(this.#deps.file), { recursive: true });
      const tmp = `${this.#deps.file}.tmp-${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify(this.#items, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.#deps.file);
    } catch (error) {
      this.#deps.log?.warn(`wishes.json 写盘失败：${String(error)}`);
    }
  }
}
