import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Project } from '../config.ts';
import { ensureProjectDirs } from '../config.ts';
import { loadRules } from '../rules/load.ts';
import { loadPersona } from '../notify/persona.ts';
import { Journal } from '../journal/journal.ts';
import { TwinDb } from './db.ts';
import { Store } from './store.ts';
import { TwinEngine } from './engine.ts';
import { GitOps } from '../gitops/git.ts';
import { GitHubClient, resolveGitHubRepository } from '../gitops/github.ts';
import { Deployer } from '../deploy/deployer.ts';
import { JournalNotifier, JournalOwnerNotifier, CompositeNotifier } from '../notify/notifier.ts';
import { HeuristicIdentityClassifier, NoopVoiceRewriter } from '../notify/voice.ts';
import { Sender } from '../notify/sender.ts';
import { ReportService } from '../report/service.ts';
import { FauxProvider, CommandProvider, type AgentProvider, type AgentSubmission } from '../runner/provider.ts';
import { buildStagePrompt } from '../runner/prompt.ts';
import { ToolHost } from '../runner/toolhost.ts';
import { Runner } from '../runner/runner.ts';
import { renderTemplate } from '../rules/load.ts';
import { filterCandidates, recommendedLetter, type FilterResult } from '../questions/filter.ts';
import { formatQuestionMessage } from '../questions/format.ts';
import { parseShorthand } from '../questions/parse.ts';
import type { CandidateQuestion, Effect, Task } from './types.ts';
import type { CheckFact, ReportFacts } from '../report/build.ts';

export class Twin {
  readonly project: Project;
  readonly rules: ReturnType<typeof loadRules>;
  readonly persona: ReturnType<typeof loadPersona>;
  readonly journal: Journal;
  readonly db: TwinDb;
  readonly store: Store;
  readonly engine: TwinEngine;
  readonly gitops: GitOps;
  readonly deployer: Deployer;
  readonly sender: Sender;
  readonly ownerNotifier: JournalOwnerNotifier;
  readonly reports: ReportService;
  readonly provider: AgentProvider;
  readonly runner: Runner;
  private readonly activePhases = new Set<string>();
  private readonly cancelled = new Set<string>();
  private readonly changeSections = new Map<string, string>();

  constructor(project: Project, env: NodeJS.ProcessEnv = process.env) {
    ensureProjectDirs(project.paths);
    this.project = project;
    this.rules = loadRules(project.paths.rulesDir);
    this.persona = loadPersona(project.paths.personaDir);
    this.journal = new Journal(project.paths.logsDir);
    this.db = new TwinDb(project.paths.dbPath);
    this.store = new Store(this.db);
    this.store.addErrorLogSeed();

    this.ownerNotifier = new JournalOwnerNotifier(this.journal);
    this.engine = new TwinEngine({
      db: this.db,
      store: this.store,
      journal: this.journal,
      rules: this.rules,
      onBlocking: (taskId, detail) => this.ownerNotifier.notify('blocking', taskId, detail),
    });

    const platform = createPlatform(project, env);
    this.gitops = new GitOps({
      repoPath: project.config.repo.path,
      worktreesDir: project.paths.worktreesDir,
      mainBranch: project.config.repo.mainBranch,
      remote: project.config.repo.remote,
      pushRemoteBranch: project.config.repo.pushRemoteBranch,
      agentAccount: project.config.repo.agentAccount,
      platform,
      prStore: this.store,
    });

    this.deployer = new Deployer({
      command: project.config.testDeployCommand,
      journal: this.journal,
      env,
    });

    const journalNotifier = new JournalNotifier(this.journal);
    this.sender = new Sender({
      store: this.store,
      journal: this.journal,
      rules: this.rules,
      persona: this.persona,
      notifier: new CompositeNotifier({ console_simulated: journalNotifier }, journalNotifier),
      ownerNotifier: this.ownerNotifier,
      voice: new NoopVoiceRewriter(),
      identity: new HeuristicIdentityClassifier(),
    });

    this.reports = new ReportService({
      store: this.store,
      journal: this.journal,
      rules: this.rules,
      logsDir: project.paths.logsDir,
      prSync: {
        updateTaskPrBody: (task, body) => this.gitops.updateTaskPrBody(task.taskId, body),
      },
    });

    this.provider =
      project.config.runner.provider === 'command'
        ? new CommandProvider({ command: project.config.runner.command, timeoutMs: project.config.runner.timeoutMs })
        : new FauxProvider();
    this.runner = new Runner({ provider: this.provider, journal: this.journal, rules: this.rules });
  }

  close(): void {
    this.db.close();
  }

  async init(): Promise<void> {
    await this.runSelfCheck();
  }

  async submitRequirement(input: {
    title: string;
    requesterId: string;
    channel: string;
    text: string;
    baseCommit?: string | null;
    planGate?: 'auto' | 'wait';
  }): Promise<Task> {
    const outcome = this.engine.submitRequirement({
      ...input,
      planGate: input.planGate ?? this.project.config.planGate,
      baseCommit: input.baseCommit ?? this.defaultBase(),
      via: input.channel === 'console_simulated' ? 'console_simulated' : input.channel,
    });
    await this.dispatch(outcome.effects, outcome.task.taskId);
    return this.store.requireTask(outcome.task.taskId);
  }

  async requesterReply(taskId: string, text: string): Promise<Task> {
    const task = this.store.requireTask(taskId);
    await this.sender.handleInbound(task, text);
    this.recordShorthandAnswers(taskId, text);
    const outcome = this.engine.applyEvent(taskId, 'requester_replied', { text }, { kind: 'requester', id: task.requesterId });
    await this.dispatch(outcome.effects, taskId);
    await this.sender.deliverPending();
    return this.store.requireTask(taskId);
  }

  async ownerAction(
    taskId: string,
    action: 'approve_plan' | 'reject_plan' | 'stop' | 'takeover' | 'resume' | 'cancel' | 'decisions_answered',
    payload: Record<string, unknown> = {},
  ): Promise<Task> {
    const mapping = {
      approve_plan: 'plan_approved',
      reject_plan: 'plan_rejected',
      stop: 'owner_stop',
      takeover: 'owner_takeover',
      resume: 'owner_resume',
      cancel: 'owner_cancel',
      decisions_answered: 'decisions_answered',
    } as const;
    const type = mapping[action];
    const outcome = this.engine.applyEvent(taskId, type, payload, { kind: 'owner', id: 'owner' });
    if (action === 'resume') this.cancelled.delete(taskId);
    await this.dispatch(outcome.effects, taskId);
    await this.sender.deliverPending();
    return this.store.requireTask(taskId);
  }

  async merged(taskId: string, payload: { mergedBy?: string; url?: string }): Promise<Task> {
    const task = this.store.requireTask(taskId);
    const agent = this.project.config.repo.agentAccount;
    if (agent !== '' && payload.mergedBy && payload.mergedBy.toLowerCase() === agent.toLowerCase()) {
      this.journal.append({
        taskId,
        kind: 'error',
        data: { module: 'gitops', message: 'mergedBy 是分身账号，按安全事件处理', mergedBy: payload.mergedBy },
      });
      const outcome = this.engine.applyEvent(
        taskId,
        'security_event',
        { detail: `合并请求由分身账号 ${payload.mergedBy} 合并，任务已停止` },
        { kind: 'system', id: 'gitops' },
      );
      await this.dispatch(outcome.effects, taskId);
      return this.store.requireTask(taskId);
    }
    const outcome = this.engine.applyEvent(taskId, 'merged', payload, { kind: 'platform', id: 'platform' });
    await this.dispatch(outcome.effects, taskId);
    return this.store.requireTask(taskId);
  }

  async tick(): Promise<void> {
    await this.sender.deliverPending();
  }

  async runSelfCheck(): Promise<void> {
    const safety = {
      rulesLoaded: this.rules.rules.size > 0,
      writeDenyPatterns: this.rules.writeDeny.length,
      readDenyConfigured: true,
      runnerSubprocessIsolation: false,
      note: '没有容器时由 ToolHost 的 read_deny/write_deny 兜底',
    };
    this.store.addSelfCheck(
      'safety_net',
      safety.rulesLoaded && safety.writeDenyPatterns > 0,
      safety,
      null,
    );
    this.journal.append({ taskId: null, kind: 'decision', data: { module: 'selfcheck', ...safety } });
    const merge = await this.gitops.selfCheck();
    this.store.addSelfCheck('merge_permission', merge.ok, merge.details, merge.effect);
    this.journal.append({
      taskId: null,
      kind: 'decision',
      data: { module: 'selfcheck', kind: 'merge_permission', ok: merge.ok, effect: merge.effect },
    });
  }

  private recordShorthandAnswers(taskId: string, text: string): void {
    const sent = this.store.listQuestions(taskId).filter((question) => question.status === 'sent');
    if (sent.length === 0) return;
    const candidates: CandidateQuestion[] = sent.map((question) => ({
      text: question.text,
      options: question.options,
      recommended: question.recommended,
      reason: '',
      kind: question.kind,
      visibleToRequester: true,
      costIfWrong: question.costIfWrong,
      searched: ['recorded'],
    }));
    const parsed = parseShorthand(text, candidates);
    if (!parsed) return;
    sent.forEach((question, index) => {
      this.store.answerQuestion(question.questionId, parsed.answers[index]!);
    });
    this.journal.append({
      taskId,
      kind: 'decision',
      data: { ruleId: 'CLR-009', outcome: 'shorthand_parsed', letters: parsed.letters, raw: parsed.raw },
    });
  }

  private async dispatch(effects: readonly Effect[], taskId: string): Promise<void> {
    for (const effect of effects) {
      switch (effect.type) {
        case 'start_phase':
          if (effect.phase === 'clarify' || effect.phase === 'plan' || effect.phase === 'develop' || effect.phase === 'explain') {
            await this.runPhase(taskId, effect.phase);
          }
          break;
        case 'cancel_phase':
          this.cancelled.add(taskId);
          break;
        case 'outbox':
          await this.sender.deliverPending();
          break;
        case 'notify_owner':
          this.ownerNotifier.notify(effect.level, taskId, effect.detail);
          break;
        case 'run_checks':
          await this.runChecks(taskId);
          break;
        case 'run_deploy':
          await this.runDeploy(taskId);
          break;
        case 'generate_report':
          await this.generateReport(taskId);
          break;
        case 'close_task':
          this.journal.summary(taskId);
          break;
        default: {
          const exhaustive: never = effect;
          throw new Error(`未知副作用 ${String(exhaustive)}`);
        }
      }
    }
  }

  private async runPhase(taskId: string, phase: 'clarify' | 'plan' | 'develop' | 'explain'): Promise<void> {
    if (this.cancelled.has(taskId)) return;
    const key = `${taskId}:${phase}`;
    if (this.activePhases.has(key)) return;
    this.activePhases.add(key);
    let effects: Effect[] = [];
    try {
      const task = this.store.requireTask(taskId);
      if (task.status === 'closed' || task.status === 'cancelled') return;
      const worktree = this.ensureWorktree(task);
      const context = this.stageContext(taskId);
      const prompt = buildStagePrompt({
        task,
        phase,
        rules: this.rules,
        params: this.rules.params,
        round: context.round,
        lastReply: context.lastReply,
        feedback: context.feedback,
        plan: this.store.latestPlan(taskId),
        worktree,
      });
      const tools = new ToolHost({
        root: worktree,
        rules: this.rules,
        journal: this.journal,
        taskId,
        phase,
        onRuleHit: (ruleId, detail) => {
          this.store.addRuleHit({ taskId, ruleId, checkKind: 'code', outcome: 'blocked', detail });
        },
      });
      const request = {
        task,
        phase,
        worktree,
        prompt,
        round: context.round,
        lastReply: context.lastReply,
        feedback: context.feedback,
        plan: this.store.latestPlan(taskId),
        tools,
      };
      const result = await this.runner.run(request);
      if (this.cancelled.has(taskId)) return;
      effects = await this.handleSubmission(taskId, phase, result.submission, context.round);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.journal.append({ taskId, kind: 'error', data: { module: 'scheduler', phase, message } });
      try {
        const outcome = this.engine.applyEvent(taskId, 'error', { message }, { kind: 'system', id: 'scheduler' });
        this.ownerNotifier.notify('blocking', taskId, `阶段 ${phase} 失败：${message}`);
        effects = outcome.effects;
      } catch {
        // 状态机已不允许 error（例如任务已关闭），不再升级。
      }
    } finally {
      this.activePhases.delete(key);
    }
    if (!this.cancelled.has(taskId)) await this.dispatch(effects, taskId);
  }

  private async handleSubmission(
    taskId: string,
    phase: 'clarify' | 'plan' | 'develop' | 'explain',
    submission: AgentSubmission,
    round: number,
  ): Promise<Effect[]> {
    if (phase === 'clarify') {
      if (submission.kind === 'clarification_complete') {
        const outcome = this.engine.applyEvent(taskId, 'clarification_complete', {}, { kind: 'agent', id: 'runner' });
        return outcome.effects;
      }
      if (submission.kind !== 'clarification_needed') throw new Error('clarify 提交类型不匹配');
      return this.handleClarification(taskId, submission, round);
    }
    if (phase === 'plan') {
      if (submission.kind !== 'plan_ready') throw new Error('plan 提交类型不匹配');
      const outcome = this.engine.applyEvent(
        taskId,
        'plan_ready',
        { plan: submission.plan, summary: submission.plan.summary },
        { kind: 'agent', id: 'runner' },
      );
      return outcome.effects;
    }
    if (phase === 'develop') {
      if (submission.kind !== 'development_finished') throw new Error('develop 提交类型不匹配');
      const task = this.store.requireTask(taskId);
      this.ensureWorktree(task);
      const stepId = this.store.latestPlan(taskId)?.steps[0]?.id;
      const commit = this.gitops.commitStep(taskId, submission.summary, stepId);
      const head = this.gitops.currentHead(taskId);
      if (submission.changes) this.changeSections.set(taskId, submission.changes);
      const decisions = (submission.decisions ?? []).map((entry) => ({
        ...entry,
        commit_ref: commit?.sha ?? task.baseCommit,
      }));
      const outcome = this.engine.applyEvent(
        taskId,
        'development_finished',
        {
          branch: task.branch ?? this.gitops.taskBranch(taskId),
          base_commit: task.baseCommit,
          head_commit: head,
          summary: submission.summary,
          decisions,
          assumptions: submission.assumptions ?? [],
        },
        { kind: 'agent', id: 'runner' },
      );
      return outcome.effects;
    }
    if (submission.kind === 'explain') {
      this.changeSections.set(taskId, submission.section);
    }
    return [];
  }

  private async handleClarification(
    taskId: string,
    submission: Extract<AgentSubmission, { kind: 'clarification_needed' }>,
    round: number,
  ): Promise<Effect[]> {
    const task = this.store.requireTask(taskId);
    const budget = this.rules.params;
    const sinceIso = new Date(Date.now() - budget.familiarDays * 24 * 60 * 60 * 1000).toISOString();
    const candidates: CandidateQuestion[] = [];
    let familiarSkipped = 0;
    for (const question of submission.questions) {
      const familiar = budget.skipIfFamiliar
        ? this.store.findFamiliarAnswer(task.requesterId, keywordsOf(question.text), sinceIso)
        : null;
      if (!familiar) {
        candidates.push(question);
        continue;
      }
      familiarSkipped++;
      // 同一个人 30 天内答过同类问题：直接引用上次答复，不再问（5.4）。
      this.store.addQuestion(taskId, round, question, 'filtered', 'answerable');
      this.store.addDecision({
        taskId,
        level: 'L0',
        ruleId: 'CLR-011',
        question: question.text,
        chosen: `按上次答复：${familiar.answer}（${familiar.createdAt.slice(0, 10)}）`,
        status: 'confirmed',
        source: 'decision',
        commitRef: null,
        revertHint: null,
      });
      this.store.addRuleHit({
        taskId,
        ruleId: 'CLR-011',
        checkKind: 'code',
        outcome: 'familiar',
        detail: { text: question.text, previousAnswer: familiar.answer, previousText: familiar.text },
      });
      this.journal.append({
        taskId,
        kind: 'decision',
        data: { ruleId: 'CLR-011', outcome: 'familiar_answer', question: question.text, answer: familiar.answer },
      });
    }

    const used = this.store.countQuestions(taskId);
    if (familiarSkipped > 0) {
      this.ownerNotifier.notify('info', taskId, `按 ${task.requesterId} 上次的答复跳过了 ${familiarSkipped} 个问题`);
    }
    const filtered = filterCandidates(candidates, {
      round,
      params: budget,
      usedQuestions: used,
      maxQuestionsPerTask: budget.maxQuestionsPerTask,
    });
    this.recordFiltered(taskId, round, filtered);
    if (filtered.stopped.length > 0) {
      this.ownerNotifier.notify(
        'blocking',
        taskId,
        `问题预算已用完，${filtered.stopped.length} 个高代价问题没有问：${filtered.stopped.map((question) => question.text).join('；')}`,
      );
    }

    if (filtered.send.length === 0) {
      const outcome = this.engine.applyEvent(taskId, 'clarification_complete', {}, { kind: 'agent', id: 'runner' });
      return outcome.effects;
    }

    const formatted = formatQuestionMessage({
      restatement: submission.restatement,
      questions: filtered.send,
      fallbackPlan: submission.fallbackPlan,
    });
    const outcome = this.engine.applyEvent(
      taskId,
      'clarification_needed',
      { message: formatted.text, questions: filtered.send, restatement: submission.restatement, round },
      { kind: 'agent', id: 'runner' },
    );
    return outcome.effects;
  }

  private recordFiltered(taskId: string, round: number, result: FilterResult): void {
    for (const question of result.send) {
      this.store.addQuestion(taskId, round, question, 'sent');
      this.store.addRuleHit({
        taskId,
        ruleId: 'CLR-011',
        checkKind: 'code',
        outcome: 'sent',
        detail: { text: question.text, costIfWrong: question.costIfWrong },
      });
      this.journal.append({
        taskId,
        kind: 'question_filtered',
        data: { round, text: question.text, status: 'sent', reason: null },
      });
    }
    for (const item of result.filtered) {
      this.store.addQuestion(taskId, round, item.question, 'filtered', item.reason);
      this.store.addRuleHit({
        taskId,
        ruleId: 'CLR-011',
        checkKind: 'code',
        outcome: 'filtered',
        detail: { text: item.question.text, reason: item.reason },
      });
      this.journal.append({
        taskId,
        kind: 'question_filtered',
        data: { round, text: item.question.text, status: 'filtered', reason: item.reason },
      });
    }
    for (const question of result.answerable) {
      this.store.addDecision({
        taskId,
        level: 'L0',
        ruleId: 'CLR-011',
        question: question.text,
        chosen: `已在 ${question.answerableFrom ?? '代码或文档'} 中找到答案，按出处执行`,
        status: 'confirmed',
        source: 'decision',
        revertHint: null,
      });
    }
    for (const question of result.stopped) {
      this.store.addQuestion(taskId, round, question, 'stopped', 'budget');
      this.store.addRuleHit({
        taskId,
        ruleId: 'CLR-011',
        checkKind: 'code',
        outcome: 'stopped',
        detail: { text: question.text, reason: 'budget' },
      });
      this.journal.append({
        taskId,
        kind: 'question_filtered',
        data: { round, text: question.text, status: 'stopped', reason: 'budget' },
      });
    }
    for (const question of result.skippedStale) {
      this.journal.append({
        taskId,
        kind: 'question_filtered',
        data: { round, text: question.text, status: 'stale', reason: 'not_from_last_reply' },
      });
    }
    for (const question of result.assumptions) {
      const letter = recommendedLetter(question);
      this.store.addDecision({
        taskId,
        level: 'L1',
        ruleId: 'CLR-012',
        question: question.text,
        chosen: question.recommended,
        status: 'confirmed',
        source: 'assumption',
        revertHint: `改回选项 ${letter} 之外的做法即可`,
      });
    }
  }

  private async runChecks(taskId: string): Promise<void> {
    const task = this.store.requireTask(taskId);
    const worktree = this.ensureWorktree(task);
    const command = pickCheckCommand(worktree, task.baseCommit);
    const result = spawnSync(command, {
      cwd: worktree,
      shell: true,
      encoding: 'utf8',
      timeout: 600_000,
      maxBuffer: 4 * 1024 * 1024,
      env: sanitizeCheckEnv(),
    });
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    const blob = this.journal.appendBlob(taskId, output === '' ? '（无输出）' : output);
    const ok = result.status === 0;
    const attempts = this.store.listEvents(taskId).filter((event) => event.type === 'check_finished').length + 1;
    this.journal.append({
      taskId,
      kind: 'check',
      data: { command, exitCode: result.status, ok, output: blob.path, sha256: blob.sha256, attempts },
    });
    const outcome = this.engine.applyEvent(
      taskId,
      'check_finished',
      { ok, attempts, command, output_path: blob.path },
      { kind: 'system', id: 'checks' },
    );
    await this.dispatch(outcome.effects, taskId);
  }

  private async runDeploy(taskId: string): Promise<void> {
    const task = this.store.requireTask(taskId);
    const worktree = this.ensureWorktree(task);
    const result = await this.deployer.deploy(taskId, task.headCommit ?? this.gitops.currentHead(taskId), worktree);
    const outcome = this.engine.applyEvent(
      taskId,
      'deploy_finished',
      { ok: result.ok, url: result.url, log_path: result.logPath, detail: result.detail },
      { kind: 'system', id: 'deployer' },
    );
    await this.dispatch(outcome.effects, taskId);
  }

  private async generateReport(taskId: string): Promise<void> {
    const task = this.store.requireTask(taskId);
    const worktree = this.ensureWorktree(task);
    const head = this.gitops.currentHead(taskId);
    const base = task.baseCommit ?? this.defaultBase() ?? head;
    this.store.updateTask(taskId, { headCommit: head });

    // 推送和开草稿 PR 都可能失败；失败时只交付本地分支，不阻断报告。
    try {
      if (this.gitops.pushAllowed) {
        const pushed = this.gitops.pushTaskBranch(taskId);
        this.journal.append({ taskId, kind: 'git', data: { operation: 'push', ok: true, ...pushed } });
      } else {
        this.journal.append({ taskId, kind: 'git', data: { operation: 'push', ok: false, detail: '未通过权限自检，只交付本地分支' } });
      }
    } catch (error) {
      this.journal.append({
        taskId,
        kind: 'git',
        data: { operation: 'push', ok: false, detail: error instanceof Error ? error.message : String(error) },
      });
    }
    try {
      if (!this.store.getPullRequest(taskId)) {
        const pr = await this.gitops.openDraftPr(taskId, task.title, '');
        this.journal.append({ taskId, kind: 'git', data: { operation: 'open_draft_pr', ok: true, ...pr } });
      }
    } catch (error) {
      this.journal.append({
        taskId,
        kind: 'git',
        data: { operation: 'open_draft_pr', ok: false, detail: error instanceof Error ? error.message : String(error) },
      });
    }

    let changes: string | null | undefined = this.changeSections.get(taskId);
    if (!changes) {
      changes = await this.runExplain(taskId, worktree);
      if (changes) this.changeSections.set(taskId, changes);
    }

    const facts: ReportFacts = {
      diffStat: this.gitops.diffStat(taskId, base),
      changedFiles: this.gitops.changedFiles(taskId, base),
      commits: this.gitops.commits(taskId, base).map((commit) => ({ ...commit })),
      checks: this.checkFacts(taskId),
      deploy: this.deployFact(taskId),
      stats: this.journal.summary(taskId),
      modelSections: { changes: changes ?? null },
      partial: null,
    };
    const report = await this.reports.generate(taskId, 'delivered', facts);
    const message = renderTemplate(this.rules, 'delivered_notice', {
      summary: task.title,
      branch: task.branch ?? this.gitops.taskBranch(taskId),
      test_env: task.testEnvUrl ?? '未配置',
    });
    const outcome = this.engine.applyEvent(
      taskId,
      'delivered',
      { partial: false, message, report_version: report.record.version },
      { kind: 'agent', id: 'runner' },
    );
    await this.dispatch(outcome.effects, taskId);
  }

  private async runExplain(taskId: string, worktree: string): Promise<string | null> {
    const task = this.store.requireTask(taskId);
    const context = this.stageContext(taskId);
    const prompt = buildStagePrompt({
      task,
      phase: 'explain',
      rules: this.rules,
      params: this.rules.params,
      round: context.round,
      plan: this.store.latestPlan(taskId),
      worktree,
    });
    const tools = new ToolHost({ root: worktree, rules: this.rules, journal: this.journal, taskId, phase: 'explain' });
    try {
      const result = await this.runner.run({
        task,
        phase: 'explain',
        worktree,
        prompt,
        round: context.round,
        tools,
      });
      return result.submission.kind === 'explain' ? result.submission.section : null;
    } catch (error) {
      this.journal.append({
        taskId,
        kind: 'error',
        data: { module: 'report', message: 'explain 阶段失败', detail: error instanceof Error ? error.message : String(error) },
      });
      return null;
    }
  }

  private checkFacts(taskId: string): CheckFact[] {
    return this.store
      .listEvents(taskId)
      .filter((event) => event.type === 'check_finished')
      .map((event) => ({
        name: String(event.payload['command'] ?? 'check'),
        ok: event.payload['ok'] === true,
        detailPath: typeof event.payload['output_path'] === 'string' ? event.payload['output_path'] : undefined,
      }));
  }

  private deployFact(taskId: string): ReportFacts['deploy'] {
    const events = this.store.listEvents(taskId).filter((event) => event.type === 'deploy_finished');
    const last = events[events.length - 1];
    if (!last) return null;
    return {
      ok: last.payload['ok'] === true,
      url: typeof last.payload['url'] === 'string' ? last.payload['url'] : undefined,
      logPath: typeof last.payload['log_path'] === 'string' ? last.payload['log_path'] : undefined,
      commit: this.store.requireTask(taskId).headCommit ?? undefined,
    };
  }

  private ensureWorktree(task: Task): string {
    if (task.branch) {
      const existing = this.gitops.worktreeFor(task.taskId);
      if (existsSync(existing)) return existing;
    }
    const base = task.baseCommit ?? this.defaultBase();
    const created = this.gitops.ensureWorktree(task.taskId, base ?? 'HEAD');
    this.store.updateTask(task.taskId, {
      branch: created.branch,
      baseCommit: task.baseCommit ?? created.baseCommit,
    });
    return created.worktree;
  }

  private stageContext(taskId: string): { round: number; lastReply?: string; feedback?: string } {
    const events = this.store.listEvents(taskId);
    const replies = events.filter((event) => event.type === 'requester_replied');
    const round = replies.length + 1;
    const lastReply = replies.length > 0 ? String(replies[replies.length - 1]!.payload['text'] ?? '') : undefined;
    const failed = events.filter((event) => event.type === 'check_finished' && event.payload['ok'] !== true);
    const feedback =
      failed.length > 0 ? `上次检查失败：${String(failed[failed.length - 1]!.payload['command'] ?? '')}` : undefined;
    return { round, lastReply, feedback };
  }

  private defaultBase(): string | null {
    try {
      return this.gitops.head(this.project.config.repo.mainBranch);
    } catch {
      try {
        return this.gitops.head();
      } catch {
        return null;
      }
    }
  }
}

function createPlatform(project: Project, env: NodeJS.ProcessEnv) {
  if (project.config.repo.platform !== 'github') return null;
  const token = env['TWIN_GITOPS_TOKEN'];
  if (!token) return null;
  const remote = readRemote(project.config.repo.path, project.config.repo.remote);
  const repository = remote ? resolveGitHubRepository(remote, env) : env['GITHUB_REPOSITORY'] ?? null;
  if (!repository) return null;
  try {
    return new GitHubClient({ token, repository, baseUrl: env['GITHUB_API_URL'] });
  } catch {
    return null;
  }
}

function readRemote(repoPath: string, remote: string): string | null {
  const result = spawnSync('git', ['remote', 'get-url', remote], { cwd: repoPath, encoding: 'utf8' });
  if (result.status !== 0) return null;
  return result.stdout.trim();
}

function sanitizeCheckEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env['TWIN_GITOPS_TOKEN'];
  delete env['GITHUB_TOKEN'];
  return env;
}

function keywordsOf(text: string): string[] {
  const words = text
    .split(/[\s，。？、,.?!:：()（）【】\[\]]+/)
    .map((word) => word.trim())
    .filter((word) => word.length >= 2);
  return words.length > 0 ? words.slice(0, 4) : [text];
}

/** 优先跑仓库自己的 check/test/typecheck，没有 node 项目时只做空白检查。 */
function pickCheckCommand(worktree: string, baseCommit: string | null): string {
  const packagePath = join(worktree, 'package.json');
  if (existsSync(packagePath)) {
    try {
      const parsed = JSON.parse(readFileSync(packagePath, 'utf8')) as { scripts?: Record<string, unknown> };
      const scripts = parsed.scripts ?? {};
      if (typeof scripts['check'] === 'string') return 'npm run check';
      if (typeof scripts['test'] === 'string') return 'npm test';
      if (typeof scripts['typecheck'] === 'string') return 'npm run typecheck';
    } catch {
      // package.json 坏了就退回 git diff --check。
    }
  }
  return `git diff --check ${baseCommit ?? 'HEAD'}..HEAD`;
}
