import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { applyGlossary, isChannelDisclosed, loadPersona, samplesFor } from '../src/notify/persona.ts';
import { workspace } from './helpers.ts';

test('加载口吻资料、披露登记和术语表', () => {
  const persona = loadPersona(join(workspace, 'persona'));
  assert.ok(persona.style.includes('语气与用词'));
  assert.equal(isChannelDisclosed(persona, 'console_simulated'), true);
  assert.equal(isChannelDisclosed(persona, 'wecom'), false);
  assert.ok(persona.samples['clarify']!.length >= 1);
  assert.equal(applyGlossary('看 order-service 的导出', persona), '看 订单中心 的导出');
  assert.equal(samplesFor(persona, 'clarify', 3).length, 3);
});
