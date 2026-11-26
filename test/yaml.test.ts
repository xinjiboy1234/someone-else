import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYaml, YamlError } from '../src/util/yaml.ts';

test('解析块映射、序列和行内结构', () => {
  const value = parseYaml(
    [
      '# comment',
      'params:',
      '  max_questions_per_round: 3',
      '  first_round_only_new: true',
      'rules:',
      '  - { id: CLR-001, version: 1, status: active, check: [code, model] }',
      '  - id: PER-002',
      '    title: 出站文本不得出现禁用词',
      "    self_reference_deny: ['分身', '作为 AI']",
      'paths:',
      "  - pattern: 'src/core/**'",
      '    level: L2',
      '    reason: 状态机',
    ].join('\n'),
  );
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
  const map = value as Record<string, unknown>;
  assert.deepEqual(map['params'], { max_questions_per_round: 3, first_round_only_new: true });
  const rules = map['rules'] as Array<Record<string, unknown>>;
  assert.equal(rules.length, 2);
  assert.deepEqual(rules[0]!['check'], ['code', 'model']);
  assert.deepEqual(rules[1]!['self_reference_deny'], ['分身', '作为 AI']);
  const paths = map['paths'] as Array<Record<string, unknown>>;
  assert.equal(paths[0]!['pattern'], 'src/core/**');
});

test('解析字面块与折叠块', () => {
  const value = parseYaml(['a: |', '  第一行', '  第二行', 'b: >', '  折叠', '  在一起'].join('\n')) as Record<string, string>;
  assert.equal(value['a'], '第一行\n第二行\n');
  assert.equal(value['b'], '折叠 在一起\n');
});

test('引号内的 # 不是注释', () => {
  const value = parseYaml("text: 'a # b' # real comment") as Record<string, string>;
  assert.equal(value['text'], 'a # b');
});

test('缩进错误会带行号报错', () => {
  assert.throws(
    () => parseYaml(['a:', '    b: 1', '  c: 2'].join('\n'), 'demo.yaml'),
    (error: unknown) => error instanceof YamlError && error.message.includes('demo.yaml:3'),
  );
});

test('重复键报错', () => {
  assert.throws(() => parseYaml(['a: 1', 'a: 2'].join('\n')), /重复的键/);
});
