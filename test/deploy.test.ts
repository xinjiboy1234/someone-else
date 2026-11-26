import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { Deployer, extractUrl, sanitizeEnv } from '../src/deploy/deployer.ts';
import { Journal } from '../src/journal/journal.ts';
import { tempRoot } from './helpers.ts';

test('部署环境变量去掉生产凭据和 gitops 令牌', () => {
  const env = sanitizeEnv({
    PATH: 'x',
    PROD_TOKEN: 'a',
    API_KEY: 'b',
    TEST_DEPLOY_TOKEN: 'c',
    TWIN_GITOPS_TOKEN: 'd',
    GITHUB_TOKEN: 'e',
  });
  assert.equal(env['PROD_TOKEN'], undefined);
  assert.equal(env['API_KEY'], 'b');
  assert.equal(env['TEST_DEPLOY_TOKEN'], 'c');
  assert.equal(env['TWIN_GITOPS_TOKEN'], undefined);
  assert.equal(env['GITHUB_TOKEN'], undefined);
});

test('从输出提取测试环境地址', () => {
  assert.equal(extractUrl('deployed\nhttps://test.example/orders'), 'https://test.example/orders');
  assert.equal(extractUrl('TWIN_TEST_URL=http://127.0.0.1:9/x'), 'http://127.0.0.1:9/x');
  assert.equal(extractUrl('no url'), null);
});

test('部署命令成功时写日志和 blob 地址', async () => {
  const root = tempRoot('twin-deploy-');
  writeFileSync(join(root, 'deploy.js'), "console.log('TWIN_TEST_URL=https://test.example/orders');\n", 'utf8');
  const journal = new Journal(join(root, 'logs'), []);
  const deployer = new Deployer({ command: 'node deploy.js', journal });
  const result = await deployer.deploy('T-0001', 'abc123', root);
  assert.equal(result.ok, true);
  assert.equal(result.url, 'https://test.example/orders');
  assert.ok(result.logPath);
  assert.ok(journal.read('T-0001').some((entry) => entry.kind === 'deploy'));
});

test('未配置部署命令时如实标记跳过', async () => {
  const journal = new Journal(join(tempRoot('twin-deploy-'), 'logs'), []);
  const deployer = new Deployer({ command: '', journal });
  const result = await deployer.deploy('T-0002', 'abc', process.cwd());
  assert.equal(result.ok, true);
  assert.equal(result.url, null);
});
