import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { loadRules, renderTemplate, requireRule } from '../src/rules/load.ts';
import { workspace, tempRoot } from './helpers.ts';
import { mkdirSync, writeFileSync } from 'node:fs';

test('加载仓库内的规则并通过校验', () => {
  const rules = loadRules(join(workspace, 'rules'));
  assert.ok(rules.rules.size >= 20);
  assert.equal(requireRule(rules, 'CH-001').version, 3);
  assert.equal(rules.params.maxQuestionsPerRound, 3);
  assert.equal(rules.params.maxQuestionsPerTask, 5);
  assert.ok(rules.writeDeny.includes('persona/**'));
  assert.ok(rules.selfReferenceDeny.includes('分身'));
  assert.ok(rules.authority.some((entry) => entry.pattern === 'src/core/**'));
  assert.ok(renderTemplate(rules, 'identity_truth', {}).includes('助理'));
});

test('规则 id 重复时拒绝加载', () => {
  const dir = tempRoot('twin-rules-');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'a.yaml'),
    ['rules:', '  - { id: XX-001, version: 1, status: active, check: code, title: a }', '  - { id: XX-001, version: 1, status: active, check: code, title: b }'].join('\n'),
  );
  assert.throws(() => loadRules(dir), /重复/);
});

test('缺少必需规则时拒绝启动', () => {
  const dir = tempRoot('twin-rules-');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.yaml'), 'rules:\n  - { id: XX-001, version: 1, status: active, check: code, title: a }\n');
  assert.throws(() => loadRules(dir), /缺少必需规则/);
});
