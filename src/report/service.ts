import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { sha256 } from '../util/misc.ts';
import type { Store } from '../core/store.ts';
import type { ReportRecord, Task } from '../core/types.ts';
import type { Journal } from '../journal/journal.ts';
import type { RuleSet } from '../rules/types.ts';
import { buildReport, sanitizeSection, upsertReportBody, type ReportFacts } from './build.ts';

export interface PrSync {
  updateTaskPrBody(task: Task, body: string): Promise<{ ok: boolean; detail: string; url?: string }>;
}

export interface ReportServiceDeps {
  store: Store;
  journal: Journal;
  rules: RuleSet;
  logsDir: string;
  prSync?: PrSync;
}

export interface GeneratedReport {
  record: ReportRecord;
  markdown: string;
  modelSectionDropped: boolean;
}

/**
 * 生成一份修改项报告：写 logs/<taskId>/report-v<N>.md，同时更新 report.md，
 * 记 reports 表，最后尝试同步到草稿合并请求的描述。
 * 报告不进任务分支，避免随合并进入生产代码。
 */
export class ReportService {
  private readonly deps: ReportServiceDeps;

  constructor(deps: ReportServiceDeps) {
    this.deps = deps;
  }

  async generate(taskId: string, kind: 'delivered' | 'partial', facts: ReportFacts): Promise<GeneratedReport> {
    const task = this.deps.store.requireTask(taskId);
    const previous = this.deps.store.listReports(taskId);
    const version = previous.length + 1;
    const plan = this.deps.store.latestPlan(taskId);
    const decisions = this.deps.store.listDecisions(taskId);
    const questions = this.deps.store.listQuestions(taskId);

    // 模型段落先校验；不合格删掉，只保留代码生成的部分。
    const checked = sanitizeSection(facts.modelSections?.changes ?? null, facts.changedFiles, facts.commits);
    if (checked.dropped) {
      this.deps.journal.append({
        taskId,
        kind: 'error',
        data: { module: 'report', message: checked.reason, section: 'changes' },
      });
    }
    const safeFacts: ReportFacts = {
      ...facts,
      modelSections: { ...facts.modelSections, changes: checked.text },
    };

    const built = buildReport({
      task,
      plan,
      decisions,
      questions,
      authority: this.deps.rules.authority,
      facts: safeFacts,
      kind,
      version,
      generatedAt: new Date().toISOString(),
    });

    const taskDir = join(this.deps.logsDir, taskId);
    mkdirSync(taskDir, { recursive: true });
    const versionPath = join(taskDir, `report-v${version}.md`);
    const latestPath = join(taskDir, 'report.md');
    writeFileSync(versionPath, built.markdown, 'utf8');
    copyFileSync(versionPath, latestPath);
    const digest = sha256(built.markdown);

    const record: Omit<ReportRecord, 'createdAt'> = {
      taskId,
      version,
      kind,
      baseCommit: task.baseCommit ?? '',
      headCommit: task.headCommit ?? '',
      path: relative(this.deps.logsDir, versionPath).replace(/\\/g, '/'),
      sha256: digest,
      prBodySynced: false,
    };
    this.deps.store.addReport(record);
    this.deps.store.updateTask(taskId, { reportVersion: version });
    this.deps.journal.append({
      taskId,
      kind: 'decision',
      data: { reportVersion: version, kind, path: record.path, sha256: digest },
    });

    if (this.deps.prSync && task.branch) {
      try {
        const result = await this.deps.prSync.updateTaskPrBody(task, built.markdown);
        this.deps.store.markReportSynced(taskId, version, result.ok);
        this.deps.journal.append({
          taskId,
          kind: 'git',
          data: { operation: 'update_pr_body', ok: result.ok, detail: result.detail, version },
        });
      } catch (error) {
        this.deps.store.markReportSynced(taskId, version, false);
        this.deps.journal.append({
          taskId,
          kind: 'error',
          data: {
            module: 'report',
            message: '同步合并请求描述失败',
            detail: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }

    const saved = this.deps.store.latestReport(taskId);
    if (!saved) throw new Error('报告写入后读取失败');
    return { record: saved, markdown: built.markdown, modelSectionDropped: built.modelSectionDropped };
  }

  /** 本人编辑过 PR 描述时，只替换标记内的区段（12.2）。 */
  static mergeBody(existing: string, markdown: string): string {
    return upsertReportBody(existing, markdown);
  }
}
