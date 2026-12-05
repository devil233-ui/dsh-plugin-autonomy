/**
 * 唤醒模型那一栏：`provider/model`，模型 id 自己可以带冒号。
 *
 * 留空必须等于「跟随宿主默认」，否则一装上就把别人机器上的默认模型顶掉。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeWakeModel, parseWakeModel } from '../src/core/model.js';

test('model: 留空跟随宿主默认', () => {
  assert.equal(parseWakeModel(''), undefined);
  assert.equal(parseWakeModel('   '), undefined);
  assert.equal(parseWakeModel('', 'max'), undefined);
  assert.equal(describeWakeModel(undefined), 'host default');
});

test('model: provider/model 与推理强度', () => {
  assert.deepEqual(parseWakeModel('wb/cn:deepseek-v4.1-flash'), {
    provider: 'wb',
    model: 'cn:deepseek-v4.1-flash',
  });
  assert.deepEqual(parseWakeModel('wb/cn:deepseek-v4.1-flash', 'high'), {
    provider: 'wb',
    model: 'cn:deepseek-v4.1-flash',
    reasoningEffort: 'high',
  });
  assert.equal(
    describeWakeModel({ provider: 'wb', model: 'cn:deepseek-v4.1-flash', reasoningEffort: 'high' }),
    'wb/cn:deepseek-v4.1-flash (high)',
  );
});

test('model: 形状不对就当没填，别猜', () => {
  assert.equal(parseWakeModel('deepseek-chat'), undefined);
  assert.equal(parseWakeModel('wb/'), undefined);
  assert.equal(parseWakeModel('/model'), undefined);
});
