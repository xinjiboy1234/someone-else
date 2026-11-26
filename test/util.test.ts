import test from 'node:test';
import assert from 'node:assert/strict';
import { globToRegExp, matchesAnyGlob } from '../src/util/glob.ts';
import { redactText, redactValue } from '../src/util/redact.ts';
import { escapeHtml } from '../src/util/misc.ts';

test('glob 匹配 **、* 和 ?', () => {
  assert.equal(globToRegExp('src/**').test('src/a/b.ts'), true);
  assert.equal(globToRegExp('**/logs/**').test('a/logs/x'), true);
  assert.equal(globToRegExp('**/logs/**').test('logs/x'), true);
  assert.equal(globToRegExp('*.ts').test('a/b.ts'), false);
  assert.equal(matchesAnyGlob('persona/style.md', ['persona/**']), 'persona/**');
});

test('脱敏常见令牌和环境变量值', () => {
  const secret = 'env-secret-value';
  const text = 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaa sk-abcdefghijklmnop AKIAABCDEFGHIJKLMNOP ' + secret;
  const result = redactText(text, [secret]);
  assert.match(result.value, /\[REDACTED:github_token\]/);
  assert.match(result.value, /\[REDACTED:openai_token\]/);
  assert.match(result.value, /\[REDACTED:aws_access_key\]/);
  assert.match(result.value, /\[REDACTED:env_value\]/);
  assert.ok(result.hits.includes('github_token'));
});

test('嵌套对象里的敏感字段被处理', () => {
  const result = redactValue({ token: 'plain-value', nested: { password: 'x' }, list: ['ghp_aaaaaaaaaaaaaaaaaaaaaaaa'] });
  assert.equal(result.value.token, '[REDACTED:field]');
  assert.equal(result.value.nested.password, '[REDACTED:field]');
  assert.match(result.value.list[0]!, /REDACTED/);
});

test('HTML 转义', () => {
  assert.equal(escapeHtml('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
});
