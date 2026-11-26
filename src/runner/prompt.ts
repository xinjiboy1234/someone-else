import type { Plan, Task } from '../core/types.ts';
import type { ClarifyParams, RuleSet } from '../rules/types.ts';

export interface StagePromptInput {
  task: Task;
  phase: string;
  rules: RuleSet;
  params: ClarifyParams;
  round: number;
  lastReply?: string;
  feedback?: string;
  plan?: Plan | null;
  worktree: string;
}

/**
 * 阶段提示词只装配规则和任务事实，不读 persona/、owner.md，
 * 也不把执行日志或数据库内容放进来。口吻只在 sender 出站时处理。
 */
export function buildStagePrompt(input: StagePromptInput): string {
  const activeRules = [...input.rules.rules.values()]
    .filter((rule) => rule.status === 'active')
    .map((rule) => `- ${rule.id}（${rule.check.join('/')}）：${rule.title}`)
    .join('\n');
  const lines: string[] = [
    '你是本人的开发分身，替本人处理同事提的需求。',
    '',
    '## 硬规则（由代码执行，违反会被拦截）',
    activeRules,
    '',
    '## 任务',
    `- 任务号：${input.task.taskId}`,
    `- 标题：${input.task.title}`,
    `- 提需求的人：${input.task.requesterId}`,
    `- 当前阶段：${input.phase}`,
    `- 工作目录：${input.worktree}`,
    `- 已进行澄清轮数：${input.round}`,
    input.lastReply ? `- 对方本轮回复：${input.lastReply}` : '',
    input.plan ? `- 计划：${input.plan.summary}` : '',
    input.feedback ? `- 上一轮反馈：${input.feedback}` : '',
    '',
    '## 工具与隔离',
    '- 只能使用 read_file / write_file / list_dir / grep / run_command。',
    '- 不能读写 logs/、data/、persona/、rules/、owner.md、.env；没有容器时 beforeToolCall 同样拦截。',
    '- run_command 只允许测试、类型检查和只读 git；merge / push / commit 一律没有。',
    '- 提交由 gitops 做，你不需要也不能执行 git commit。',
    '- 不要声称已经合并、发布或部署生产。',
    '',
  ];

  if (input.phase === 'clarify') {
    lines.push(
      '## 本轮输出',
      '先自己查代码、文档和判例，再决定问什么。只输出一个 JSON 对象：',
      '- 需要澄清：{"kind":"clarification_needed","restatement":"一句话复述理解","questions":[{"text":"...","options":["...","..."],"recommended":"...","reason":"...","kind":"requirement","visibleToRequester":true,"costIfWrong":"high","searched":["查过的文件或命令"],"answerableFrom":null,"fromLastReply":false}]}',
      '- 不用澄清：{"kind":"clarification_complete"}',
      '',
      `每轮最多 ${input.params.maxQuestionsPerRound} 个问题；任务累计最多 ${input.params.maxQuestionsPerTask} 个。`,
      '低代价、对方看不出区别、能查到答案的问题不要发；代码会按 5.3 过滤。',
      '第 2 轮起只允许追问上一轮答复带出的新疑问（fromLastReply=true）。',
    );
  } else if (input.phase === 'plan') {
    lines.push(
      '## 本轮输出',
      '输出 JSON：{"kind":"plan_ready","plan":{"summary":"...","steps":[{"id":"S1","title":"...","detail":"..."}],"confirmed":[{"item":"...","quote":"对方原话"}],"assumptions":["..."]}}',
    );
  } else if (input.phase === 'develop') {
    lines.push(
      '## 本轮输出',
      '按计划改代码并运行检查。输出 JSON：',
      '{"kind":"development_finished","summary":"...","decisions":[{"level":"L2","rule_id":"RISK-020","question":"...","chosen":"...","revert_hint":"..."}],"assumptions":[{"question":"...","chosen":"..."}],"changes":"一两句说明改了什么、为什么"}',
      '新增运行时依赖、改对外接口属于 L2；不确定的按 L1 假设记下来，写进报告。',
    );
  } else if (input.phase === 'explain') {
    lines.push(
      '## 本轮输出',
      '只写改动说明，不要重复事实清单。输出 JSON：{"kind":"explain","section":"每个计划步骤一两句：做了什么、为什么这样做"}',
      '提到的文件必须真实出现在改动清单中，提到的提交必须存在，否则代码会删掉这段。',
    );
  } else {
    lines.push('## 本轮输出', '输出 JSON，kind 与阶段匹配。');
  }
  return lines.filter((line) => line !== '').join('\n');
}
