import type { CandidateQuestion, QuestionFilterReason } from '../core/types.ts';
import type { ClarifyParams } from '../rules/types.ts';

export class QuestionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuestionError';
  }
}

export interface FilteredQuestion {
  question: CandidateQuestion;
  reason: QuestionFilterReason;
}

export interface FilterResult {
  /** 本轮真正发出去的问题，已按 costIfWrong 排序并受每轮上限约束。 */
  send: CandidateQuestion[];
  /** 代码过滤掉、但需要记进 questions 表供校准的候选问题。 */
  filtered: FilteredQuestion[];
  /** 低代价问题：不问，按推荐答案做，记为 L1 假设。 */
  assumptions: CandidateQuestion[];
  /** 已在代码/文档里找到答案：不问，按出处答案作为已确认要点。 */
  answerable: CandidateQuestion[];
  /** 预算耗尽、需要本人处理的高代价问题。 */
  stopped: CandidateQuestion[];
  /** 后续轮次里不属于「上一轮答复带出」的补问，直接丢弃、不记录。 */
  skippedStale: CandidateQuestion[];
}

export interface FilterOptions {
  round: number;
  params: ClarifyParams;
  /** 已经用掉的问题数（sent + answered），用于任务级预算。 */
  usedQuestions: number;
  maxQuestionsPerTask?: number;
}

/**
 * 5.3 的过滤顺序是硬性的：
 * 1. 没查过 → 退回模型，不发出、也不能转成假设；
 * 2. 有出处 → 不问；
 * 3. 实现细节或对方看不出区别 → 不问；
 * 4. 低代价 → 不问，转成 L1 假设；
 * 5. 剩下的按代价排序，取每轮上限。
 *
 * 第 2 轮起只允许上一轮答复带出的新疑问（CLR-013），补问的旧问题直接丢弃。
 */
export function filterCandidates(candidates: CandidateQuestion[], options: FilterOptions): FilterResult {
  const result: FilterResult = {
    send: [],
    filtered: [],
    assumptions: [],
    answerable: [],
    stopped: [],
    skippedStale: [],
  };
  const eligible: CandidateQuestion[] = [];

  for (const raw of candidates) {
    const question = normalizeCandidate(raw);
    if (options.params.firstRoundOnlyNew && options.round > 1 && question.fromLastReply !== true) {
      result.skippedStale.push(question);
      continue;
    }
    if (question.searched.length === 0) {
      throw new QuestionError(`候选问题「${question.text}」没有 searched，先查再问（CLR-001）`);
    }
    if (question.answerableFrom && question.answerableFrom.trim() !== '') {
      result.answerable.push(question);
      result.filtered.push({ question, reason: 'answerable' });
      continue;
    }
    if (question.kind === 'implementation' || !question.visibleToRequester) {
      result.filtered.push({ question, reason: 'implementation' });
      continue;
    }
    if (question.costIfWrong === 'low') {
      result.assumptions.push(question);
      result.filtered.push({ question, reason: 'low_cost' });
      continue;
    }
    eligible.push(question);
  }

  eligible.sort((a, b) => costRank(a.costIfWrong) - costRank(b.costIfWrong));
  const perRound = Math.max(0, options.params.maxQuestionsPerRound);
  const taskLimit = options.maxQuestionsPerTask ?? options.params.maxQuestionsPerTask;
  const remaining = Math.max(0, taskLimit - options.usedQuestions);
  const sendCount = Math.min(perRound, remaining, eligible.length);
  result.send = eligible.slice(0, sendCount);
  const unsent = eligible.slice(sendCount);
  if (remaining <= perRound) {
    // 任务级预算先耗尽：剩下高代价的问题不再问，交本人决定。
    result.stopped = unsent;
  } else {
    result.filtered.push(...unsent.map((question) => ({ question, reason: 'budget' as const })));
  }
  return result;
}

export function normalizeCandidate(raw: CandidateQuestion): CandidateQuestion {
  if (typeof raw.text !== 'string' || raw.text.trim() === '') throw new QuestionError('候选问题缺少 text');
  if (!Array.isArray(raw.options) || raw.options.length < 2 || raw.options.length > 4) {
    throw new QuestionError(`问题「${raw.text}」的 options 必须是 2～4 个`);
  }
  const options = raw.options.map((option) => String(option).trim());
  if (options.some((option) => option === '')) throw new QuestionError(`问题「${raw.text}」有空选项`);
  const recommended = String(raw.recommended).trim();
  if (!options.includes(recommended) && !/^[A-Da-d]$/.test(recommended)) {
    throw new QuestionError(`问题「${raw.text}」的推荐答案不在选项里`);
  }
  if (raw.kind !== 'requirement' && raw.kind !== 'implementation') {
    throw new QuestionError(`问题「${raw.text}」的 kind 不合法`);
  }
  if (raw.costIfWrong !== 'low' && raw.costIfWrong !== 'high') {
    throw new QuestionError(`问题「${raw.text}」的 costIfWrong 不合法`);
  }
  if (!Array.isArray(raw.searched)) throw new QuestionError(`问题「${raw.text}」缺少 searched`);
  return {
    ...raw,
    text: raw.text.trim(),
    options,
    recommended,
    searched: raw.searched.map(String),
    visibleToRequester: raw.visibleToRequester !== false,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
  };
}

export function recommendedLetter(question: CandidateQuestion): string {
  if (/^[A-Da-d]$/.test(question.recommended)) {
    const index = question.recommended.toUpperCase().charCodeAt(0) - 65;
    if (index < question.options.length) return String.fromCharCode(65 + index);
  }
  const index = question.options.findIndex((option) => option === question.recommended);
  if (index < 0) throw new QuestionError(`问题「${question.text}」的推荐答案无法对应到选项`);
  return String.fromCharCode(65 + index);
}

function costRank(cost: 'low' | 'high'): number {
  return cost === 'high' ? 0 : 1;
}
