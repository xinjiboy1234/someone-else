import type { Decision, Plan, QuestionRecord, Task } from '../core/types.ts';
import type { AuthorityPath } from '../rules/types.ts';
import { matchesAnyGlob } from '../util/glob.ts';
import { validateModelSection } from './validate.ts';

export interface CheckFact {
  name: string;
  ok: boolean;
  detailPath?: string;
}

export interface CommitFact {
  sha: string;
  subject: string;
  stepId?: string;
}

export interface DeployFact {
  ok: boolean;
  url?: string;
  commit?: string;
  logPath?: string;
}

export interface PartialFact {
  remaining: string;
  triedApproaches?: string;
  failurePath?: string;
}

export interface ReportFacts {
  diffStat: string;
  changedFiles: string[];
  commits: CommitFact[];
  checks: CheckFact[];
  deploy?: DeployFact | null;
  stats?: Record<string, unknown>;
  modelSections?: { changes?: string | null; remaining?: string | null };
  partial?: PartialFact | null;
}

export interface BuildReportInput {
  task: Task;
  plan: (Plan & { version: number }) | null;
  decisions: Decision[];
  questions: QuestionRecord[];
  authority: readonly AuthorityPath[];
  facts: ReportFacts;
  kind: 'delivered' | 'partial';
  version: number;
  generatedAt: string;
}

export interface BuiltReport {
  markdown: string;
  modelSectionDropped: boolean;
}

/** 7.2 的报告结构。除「改动说明」「未完成部分」外全部由代码生成。 */
export function buildReport(input: BuildReportInput): BuiltReport {
  const { task, plan, decisions, facts, kind } = input;
  const lines: string[] = [];
  const meta = [
    `分支 ${task.branch ?? '（未创建）'}`,
    `基线 ${short(task.baseCommit) ?? '（无）'}`,
    task.testEnvUrl ? `测试环境 ${task.testEnvUrl}` : '测试环境 （无）',
    `状态 ${kind === 'partial' ? '部分完成' : '待合并'}`,
  ];
  lines.push(`# ${task.taskId} ${task.title}`);
  lines.push(meta.join(' · '));
  lines.push('');

  const pending = decisions.filter(
    (decision) => decision.status === 'pending_confirm' || decision.status === 'stopped',
  );
  lines.push(`## 需要你确认（${pending.length}）`);
  if (pending.length === 0) {
    lines.push('（无）');
  } else {
    lines.push('| # | 级别 | 事项 | 采用的做法 | 提交 | 不同意时 |');
    lines.push('|---|---|---|---|---|---|');
    for (const decision of pending) {
      const level = decision.ruleId ? `${decision.level} ${decision.ruleId}` : decision.level;
      lines.push(
        `| D-${decision.decisionId} | ${cell(level)} | ${cell(decision.question)} | ${cell(decision.chosen)} | ${cell(short(decision.commitRef) ?? '—')} | ${cell(decision.revertHint ?? '—')} |`,
      );
    }
  }
  lines.push('');

  lines.push('## 需求与依据');
  const confirmed = [...(plan?.confirmed ?? [])];
  for (const decision of decisions) {
    if (decision.level === 'L0' && decision.source === 'decision' && decision.status !== 'excluded') {
      confirmed.push({ item: decision.question, quote: decision.chosen });
    }
  }
  for (const question of input.questions) {
    if (question.status === 'answered' && question.answer) {
      confirmed.push({ item: question.text, quote: question.answer });
    }
  }
  if (confirmed.length === 0) {
    lines.push('（无）');
  } else {
    for (const item of confirmed) {
      lines.push(`- ${item.item} —— 对方原话：「${item.quote}」`);
    }
  }
  lines.push('');

  const assumptions = decisions.filter((decision) => decision.source === 'assumption');
  lines.push('## 我做的假设（对方未被询问，可在测试环境纠正）');
  if (assumptions.length === 0 && (plan?.assumptions?.length ?? 0) === 0) {
    lines.push('（无）');
  } else {
    for (const assumption of assumptions) {
      lines.push(`- ${assumption.question}：${assumption.chosen}（${assumption.level}）`);
    }
    for (const assumption of plan?.assumptions ?? []) {
      lines.push(`- ${assumption}`);
    }
  }
  lines.push('');

  lines.push('## 改动清单');
  lines.push(...renderDiffStat(facts.diffStat, facts.changedFiles, input.authority));
  lines.push('');

  lines.push('## 提交记录');
  if (facts.commits.length === 0) {
    lines.push('（无）');
  } else {
    lines.push('| 提交 | 说明 | 计划步骤 |');
    lines.push('|---|---|---|');
    for (const commit of facts.commits) {
      lines.push(`| ${short(commit.sha)} | ${cell(commit.subject)} | ${cell(commit.stepId ?? '—')} |`);
    }  }
  lines.push('');

  lines.push('## 检查与部署');
  if (facts.checks.length === 0) {
    lines.push('- 检查：无');
  } else {
    for (const check of facts.checks) {
      const suffix = check.detailPath ? `（输出：${check.detailPath}）` : '';
      lines.push(`- ${check.ok ? '通过' : '失败'}：${check.name}${suffix}`);
    }
  }
  if (facts.deploy) {
    lines.push(
      `- 部署：${facts.deploy.ok ? '成功' : '失败'}${facts.deploy.url ? `，${facts.deploy.url}` : ''}${facts.deploy.logPath ? `（日志：${facts.deploy.logPath}）` : ''}`,
    );
  }
  lines.push('');

  const modelSection = sanitizeSection(
    facts.modelSections?.changes ?? null,
    facts.changedFiles,
    facts.commits,
  );
  lines.push('## 改动说明');
  lines.push(modelSection.text ?? '（模型说明未通过代码校验，已省略）');
  lines.push('');

  if (kind === 'partial') {
    lines.push('## 未完成部分');
    lines.push(`- 剩余：${facts.partial?.remaining ?? '（未提供）'}`);
    if (facts.partial?.triedApproaches) lines.push(`- 试过的方法：${facts.partial.triedApproaches}`);
    if (facts.partial?.failurePath) lines.push(`- 失败输出：${facts.partial.failurePath}`);
    lines.push('');
  }

  lines.push('## 执行统计');
  const stats = facts.stats ?? {};
  if (Object.keys(stats).length === 0) {
    lines.push('（无）');
  } else {
    lines.push('| 项 | 值 |');
    lines.push('|---|---|');
    for (const [key, value] of Object.entries(stats)) {
      if (typeof value === 'object' && value !== null) continue;
      lines.push(`| ${cell(key)} | ${cell(String(value))} |`);
    }
  }
  lines.push('');

  lines.push('## 合并清单');
  lines.push('- [ ] 所有 L2 事项已确认或已接受默认做法');
  lines.push('- [ ] 没有 awaiting_owner、L3 stopped 事项，或已决定不纳入本次合并');
  lines.push('- [ ] 基线之后主分支的更新已合入，检查在最新 HEAD 上通过');
  lines.push('- [ ] 测试环境部署的就是报告中的 HEAD commit');
  lines.push('');

  return { markdown: `${lines.join('\n')}\n`, modelSectionDropped: modelSection.dropped };
}

export function sanitizeSection(
  text: string | null,
  changedFiles: readonly string[],
  commits: readonly CommitFact[],
): { text: string | null; dropped: boolean; reason: string | null } {
  if (!text || text.trim() === '') return { text: null, dropped: false, reason: null };
  const validation = validateModelSection(text, changedFiles, commits.map((commit) => commit.sha));
  if (validation.ok) return { text: text.trim(), dropped: false, reason: null };
  return { text: null, dropped: true, reason: validation.reason };
}

export const REPORT_START = '<!-- twin-report:start -->';
export const REPORT_END = '<!-- twin-report:end -->';

export function wrapReportBody(markdown: string): string {
  return `${REPORT_START}\n${markdown.trim()}\n${REPORT_END}`;
}

/** 只更新标记包围的区段，保留本人手动编辑的部分（12.2）。 */
export function upsertReportBody(existingBody: string, markdown: string): string {
  const wrapped = wrapReportBody(markdown);
  const start = existingBody.indexOf(REPORT_START);
  const end = existingBody.indexOf(REPORT_END);
  if (start >= 0 && end > start) {
    return `${existingBody.slice(0, start)}${wrapped}${existingBody.slice(end + REPORT_END.length)}`;
  }
  return existingBody.trim() === '' ? wrapped : `${existingBody.trim()}\n\n${wrapped}`;
}

function renderDiffStat(diffStat: string, changedFiles: readonly string[], authority: readonly AuthorityPath[]): string[] {
  const rows = diffStat
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.includes('|') && !/files? changed/.test(line));
  if (rows.length === 0 && changedFiles.length === 0) return ['（无文件改动）'];
  const lines: string[] = ['| 文件 | 改动 | 权限标记 |', '|---|---|---|'];
  for (const row of rows) {
    const [path = '', stat = ''] = row.split('|').map((part) => part.trim());
    if (path === '') continue;
    const hit = matchesAnyGlob(path, authority.map((entry) => entry.pattern));
    const authorityEntry = hit ? authority.find((entry) => entry.pattern === hit) : null;
    lines.push(`| ${cell(path)} | ${cell(stat)} | ${authorityEntry ? `${authorityEntry.level}（${authorityEntry.reason}）` : '—'} |`);
  }
  return lines;
}

function short(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.length > 12 ? value.slice(0, 12) : value;
}

function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\n/g, ' ').trim();
}
