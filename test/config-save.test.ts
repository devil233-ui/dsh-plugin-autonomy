import assert from 'node:assert/strict';
import { test } from 'node:test';

import { performConfigSave } from '../src/client/config-save.js';

test('config save: 成功后清草稿并提示已保存', async () => {
  let draft: { recallSource?: string } = { recallSource: 'http' };
  let notice = '';
  await performConfigSave(
    async () => {},
    () => { draft = {}; notice = '配置已保存'; },
    (message) => { notice = message; },
  );
  assert.deepEqual(draft, {});
  assert.equal(notice, '配置已保存');
});

test('config save: 失败时保留草稿并提示失败原因', async () => {
  const draft = { recallSource: 'http' };
  let cleared = false;
  let notice = '';
  await performConfigSave(
    async () => { throw new Error('连接中断'); },
    () => { cleared = true; },
    (message) => { notice = `保存失败，修改仍保留：${message}`; },
  );
  assert.equal(cleared, false);
  assert.equal(draft.recallSource, 'http');
  assert.equal(notice, '保存失败，修改仍保留：连接中断');
});
