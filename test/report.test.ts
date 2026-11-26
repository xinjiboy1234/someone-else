import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReport, sanitizeSection, upsertReportBody, REPORT_END, REPORT_START, type ReportFacts } from '../src/report/build.ts';
import type { Decision, Plan, Task } from '../src/core/types.ts';

const task: Task = {
  taskId: 'T-0042',
  title: '订单导出 Excel',
  requesterId: 'alice',
  channel: 'console_simulated',
  status: 'delivering',
  planGate: 'wait',
  branch: 'twin/T-0042',
  baseCommit: 'a1b2c3d4',
  headCommit: 'e5f6a7b8',
  testEnvUrl: 'https://test.example/orders',
  reportVersion: 0,
  createdAt: '',
  updatedAt: '',
  closedAt: null,
};

const plan: Plan & { version: number } = {
  version: 1,
  summary: '复用 CSV 逻辑新增 Excel',
  steps: [{ id: 'S1', title: '新增接口' }],
  confirmed: [{ item: '金额含税', quote: 'A' }],
  assumptions: ['文件名沿用 CSV 规则'],
};

const decisions: Decision[] = [
  {
    decisionId: 17,
    taskId: 'T-0042',
    level: 'L2',
    ruleId: 'RISK-020',
    question: '新增运行时依赖',
    chosen: 'exceljs 4.4.0',
    status: 'pending_confirm',
    source: 'decision',
    commitRef: '9f8e7d6a',
    revertHint: '回退 9f8e7d6a',
    createdAt: '',
  },
  {
    decisionId: 18,
    taskId: 'T-0042',
    level: 'L1',
    ruleId: 'CLR-012',
    question: '文件名规则',
    chosen: 'orders-<日期>.xlsx',
    status: 'confirmed',
    source: 'assumption',
    commitRef: null,
    revertHint: null,
    createdAt: '',
  },
];

const facts: ReportFacts = {
  diffStat: ' src/orders/export.ts | 20 ++++++++++++++\n 1 file changed, 20 insertions(+)',
  changedFiles: ['src/orders/export.ts'],
  commits: [{ sha: '9f8e7d6a123', subject: 'S1 新增导出' }],
  checks: [{ name: 'npm run check', ok: true, detailPath: 'T-0042/blobs/abc' }],
  deploy: { ok: true, url: 'https://test.example/orders' },
  stats: { modelCalls: 3, costUsd: 0.01 },
  modelSections: { changes: '新增 `src/orders/export.ts`，复用筛选结果。' },
};

test('报告包含固定章节、待确认事项和合并清单', () => {
  const built = buildReport({
    task,
    plan,
    decisions,
    questions: [],
    authority: [{ pattern: 'src/core/**', level: 'L2', reason: '状态机' }],
    facts,
    kind: 'delivered',
    version: 1,
    generatedAt: '',
  });
  assert.match(built.markdown, /^# T-0042 订单导出 Excel/);
  assert.match(built.markdown, /## 需要你确认（1）/);
  assert.match(built.markdown, /D-17/);
  assert.match(built.markdown, /## 我做的假设/);
  assert.match(built.markdown, /orders-<日期>\.xlsx/);
  assert.match(built.markdown, /## 改动清单/);
  assert.match(built.markdown, /## 检查与部署/);
  assert.match(built.markdown, /## 执行统计/);
  assert.match(built.markdown, /## 合并清单/);
  assert.match(built.markdown, /- \[ \] 所有 L2 事项/);
  assert.equal(built.modelSectionDropped, false);
});

test('模型段落提到不存在的文件时被删去', () => {
  const validation = sanitizeSection('改了 `src/secret.ts`', ['src/orders/export.ts'], [{ sha: 'abcdef1', subject: 'x' }]);
  assert.equal(validation.dropped, true);
  assert.match(validation.reason ?? '', /不存在/);
  const built = buildReport({
    task,
    plan,
    decisions,
    questions: [],
    authority: [],
    facts: { ...facts, modelSections: { changes: '改了 `src/secret.ts`' } },
    kind: 'delivered',
    version: 1,
    generatedAt: '',
  });
  assert.match(built.markdown, /模型说明未通过代码校验/);
});

test('只更新标记包围的区段，保留本人编辑', () => {
  const existing = `本人写的说明\n\n${REPORT_START}\n旧报告\n${REPORT_END}\n\n后面的话`;
  const merged = upsertReportBody(existing, '# 新报告\n');
  assert.match(merged, /本人写的说明/);
  assert.match(merged, /# 新报告/);
  assert.doesNotMatch(merged, /旧报告/);
  assert.match(merged, /后面的话/);
});
