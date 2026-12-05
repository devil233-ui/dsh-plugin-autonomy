/**
 * 唤醒模型那一栏：`provider/model`，模型 id 自己可以带冒号。
 *
 * 留空必须等于「跟随宿主默认」，否则一装上就把别人机器上的默认模型顶掉。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeWakeModel, effortsFor, parseWakeModel, type ModelChoice } from '../src/core/model.js';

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

test('model: 思考强度按选中的模型筛，模型不报就退回并集', () => {
  const choices: ModelChoice[] = [
    { value: 'wb/cn:glm-5.3-flash', label: 'GLM', efforts: ['low', 'high', 'max'] },
    { value: 'wb/cn:deepseek-v4.1-flash', label: 'DS', efforts: ['low', 'medium', 'high', 'max'] },
    { value: 'wb/quiet', label: 'Quiet', efforts: [] },
  ];
  assert.deepEqual(effortsFor(choices, 'wb/cn:glm-5.3-flash'), ['low', 'high', 'max']);
  assert.deepEqual(effortsFor(choices, 'wb/cn:deepseek-v4.1-flash'), ['low', 'medium', 'high', 'max']);
  assert.deepEqual(effortsFor(choices, 'wb/quiet'), ['low', 'medium', 'high', 'max']);
  assert.deepEqual(effortsFor(choices, ''), ['low', 'medium', 'high', 'max']);
  assert.deepEqual(effortsFor([], ''), []);
});
