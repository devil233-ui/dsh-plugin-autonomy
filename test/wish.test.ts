/**
 * 愿望（`src/core/wish.ts`）的钉子。
 *
 * 这里只钉三件事：去重键忽略空白标点、短句不被误判成重复、超限时丢最旧的。
 * 愿望不参与打分也不进台账，所以这一层不需要更多。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isWishFulfilled, MAX_WISH_NOTE, MAX_WISH_TEXT, sameWish, trimWishes, trimWishNote, trimWishText, wishKey, type Wish } from '../src/core/wish.js';

function wish(id: string, text: string): Wish {
  return { id, text, day: '2026-11-22', source: '/tmp/2026-11-22.md', addedAt: '2026-11-22T15:00:00.000Z' };
}

test('wishKey 忽略大小写、空白与常见标点', () => {
  assert.equal(wishKey(' 房子里 养只猫。'), wishKey('房子里养只猫'));
  assert.equal(wishKey('ＡＢＣ'), wishKey('abc'));
});

test('sameWish：一方包含另一方（短句≥6 字）算同一条', () => {
  assert.equal(sameWish('房子里养只猫，把窗边那盏灯打开', '房子里养只猫'), true);
  assert.equal(sameWish('猫', '房子里养只猫'), false);
  assert.equal(sameWish('', '房子里养只猫'), false);
});

test('trimWishText 超长截断并留省略号', () => {
  const long = '愿'.repeat(MAX_WISH_TEXT + 10);
  const trimmed = trimWishText(long);
  assert.equal(trimmed.endsWith('…'), true);
  assert.equal(trimmed.length, MAX_WISH_TEXT + 1);
});

test('trimWishes 超限时丢最旧的', () => {
  const list = [wish('a', '一'), wish('b', '二'), wish('c', '三')];
  const kept = trimWishes(list, 2);
  assert.deepEqual(kept.map((row) => row.id), ['b', 'c']);
});

test('WishStore：去重、划掉、落盘后能读回', async () => {
  const { mkdtempSync, rmSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { WishStore } = await import('../src/host/wishes.js');

  const dir = mkdtempSync(join(tmpdir(), 'wish-'));
  try {
    const file = join(dir, 'wishes.json');
    const store = new WishStore({ file, now: () => 1_700_000_000_000, idFactory: () => 'w1' });
    const first = store.add({ text: '房子里养只猫', day: '2026-11-22', source: '/srv/d.md' });
    assert.equal(first.ok, true);
    assert.equal(store.add({ text: ' 房子里养只猫。', day: '2026-11-22', source: '/srv/d.md' }).ok, false);
    assert.equal(existsSync(file), true);

    const again = new WishStore({ file, now: () => 1_700_000_000_000 });
    assert.equal(again.list().length, 1);
    assert.equal(again.drop('w1'), true);
    assert.equal(again.drop('w1'), false);
    assert.equal(new WishStore({ file, now: () => 0 }).list().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WishStore：每记下一条才通知一次，重复与划掉都不通知', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { WishStore } = await import('../src/host/wishes.js');

  const dir = mkdtempSync(join(tmpdir(), 'wish-hook-'));
  try {
    const seen: string[] = [];
    let n = 0;
    const store = new WishStore({
      file: join(dir, 'wishes.json'),
      now: () => 1_700_000_000_000,
      idFactory: () => `w${(n += 1)}`,
      onAdd: (wish) => seen.push(wish.text),
    });
    assert.equal(store.add({ text: '想把阳台改成能坐着看书的地方', day: '2026-12-05', source: '/srv/d.md' }).ok, true);
    assert.equal(store.add({ text: '想把阳台改成能坐着看书的地方', day: '', source: '' }).ok, false);
    store.drop('w1');
    assert.deepEqual(seen, ['想把阳台改成能坐着看书的地方']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WishStore：已实现归档、备注编辑、恢复与防重复导入', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { WishStore } = await import('../src/host/wishes.js');

  assert.equal(trimWishNote('x'.repeat(MAX_WISH_NOTE + 5)).length, MAX_WISH_NOTE + 1);

  const dir = mkdtempSync(join(tmpdir(), 'wish-fulfill-'));
  try {
    const file = join(dir, 'wishes.json');
    let t = 1_700_000_000_000;
    const store = new WishStore({ file, now: () => (t += 1000), idFactory: () => 'w1' });
    const created = store.add({ text: '想画一本饭堂小故事集', day: '2026-12-23', source: '/srv/d.md', note: '初稿构想' });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.equal(created.wish.note, '初稿构想');
    assert.equal(isWishFulfilled(created.wish), false);

    // 未实现阶段改备注与清空
    assert.equal(store.setNote('w1', '已有第一话')?.note, '已有第一话');
    assert.equal(store.setNote('w1', '   ')?.note, undefined);

    // 归档为已实现（带备注）
    const done = store.fulfill('w1', '第一二话都在正式绘本里');
    assert.ok(done);
    assert.equal(done.status, 'fulfilled');
    assert.ok(done.fulfilledAt);
    assert.equal(done.note, '第一二话都在正式绘本里');
    assert.equal(isWishFulfilled(done), true);

    // 已实现后不带 note 再调 fulfill 应保留既有备注
    const doneAgain = store.fulfill('w1');
    assert.equal(doneAgain?.note, '第一二话都在正式绘本里');

    // 已实现条目仍拦截相同愿望重复导入
    assert.equal(store.add({ text: '想画一本饭堂小故事集。', day: '2026-12-23', source: '/srv/d.md' }).ok, false);

    // 落盘重载后字段完整保留
    const reloaded = new WishStore({ file, now: () => t });
    const row = reloaded.list()[0];
    assert.ok(row);
    assert.equal(row.status, 'fulfilled');
    assert.equal(row.note, '第一二话都在正式绘本里');
    assert.ok(row.fulfilledAt);

    // 恢复为未实现时保留备注，清掉 status 与 fulfilledAt
    const reopened = reloaded.reopen('w1');
    assert.ok(reopened);
    assert.equal(reopened.status, undefined);
    assert.equal(reopened.fulfilledAt, undefined);
    assert.equal(reopened.note, '第一二话都在正式绘本里');
    assert.equal(reloaded.fulfill('missing'), null);
    assert.equal(reloaded.setNote('missing', 'x'), null);
    assert.equal(reloaded.reopen('missing'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
