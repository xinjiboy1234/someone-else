import type { CandidateQuestion } from '../core/types.ts';
import { recommendedLetter } from './filter.ts';

export interface FormatInput {
  restatement: string;
  questions: CandidateQuestion[];
  /** 被过滤掉的问题会按什么默认做法处理，写进结尾，减少对方疑虑。 */
  fallbackPlan?: string;
}

export interface FormattedQuestions {
  text: string;
  letters: string[];
}

/**
 * 5.5 的固定格式：先复述理解，再编号列问题，选项用字母，推荐写在括号里，
 * 结尾说明可以简写回答。只有一个问题时去掉编号。
 */
export function formatQuestionMessage(input: FormatInput): FormattedQuestions {
  const questions = input.questions;
  if (questions.length === 0) throw new Error('没有要发出的问题');
  const letters = questions.map((question) => recommendedLetter(question));
  const lines: string[] = [];
  const restatement = input.restatement.trim();
  if (restatement !== '') {
    lines.push(`我理解是：${restatement.replace(/^我理解是：/, '')}`);
  }
  lines.push(questions.length === 1 ? '有一点确认一下：' : `${countPhrase(questions.length)}确认一下：`);
  questions.forEach((question, index) => {
    const letter = letters[index]!;
    const options = question.options
      .map((option, optionIndex) => `${letterAt(optionIndex)} ${option}`)
      .join(' ');
    const reason = question.reason.trim() === '' ? '' : `，${question.reason.trim()}`;
    const prefix = questions.length === 1 ? '' : `${index + 1}. `;
    lines.push(`${prefix}${question.text} ${options}（建议 ${letter}${reason}）`);
  });
  const fallback = input.fallbackPlan?.trim() || '现在的做法';
  if (questions.length === 1) {
    lines.push(`回「${letters[0]}」这样就行，其他的我按${fallback}来做。`);
  } else {
    lines.push(`回「${letters.join('')}」这样就行，其他的我按${fallback}来做。`);
  }
  return { text: lines.join('\n'), letters };
}

export function letterAt(index: number): string {
  return String.fromCharCode(65 + index);
}

function countPhrase(count: number): string {
  if (count === 2) return '有两点';
  if (count === 3) return '有 3 点';
  if (count === 4) return '有 4 点';
  return `有 ${count} 点`;
}
