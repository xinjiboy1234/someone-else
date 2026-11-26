import type { CandidateQuestion } from '../core/types.ts';
import { recommendedLetter } from './filter.ts';

export interface ParsedAnswers {
  letters: string[];
  /** 每个问题按字母取到的选项原文。 */
  answers: string[];
  allRecommended: boolean;
  raw: string;
}

/**
 * 解析「AA」「1A 2B」「都按你说的」这类简写（CLR-009）。
 * 解析不出来就返回 null，交给模型理解，代码不猜。
 */
export function parseShorthand(text: string, questions: CandidateQuestion[]): ParsedAnswers | null {
  const raw = text.trim();
  if (raw === '') return null;
  const normalized = normalize(raw);
  if (/^(都行|都可以|都按你说的|都按你说的来|按你建议|按你的建议|你定|听你的|都按推荐|都听你的)$/.test(normalized)) {
    return build(questions.map((question) => recommendedLetter(question)), questions, true, raw);
  }

  const allSame = /^都(?:选|要|按)?([A-D])$/.exec(normalized);
  if (allSame) {
    return build(questions.map(() => allSame[1]!), questions, false, raw);
  }

  if (/^[A-D]+$/.test(normalized)) {
    const letters = normalized.split('');
    if (letters.length !== questions.length) return null;
    return build(letters, questions, false, raw);
  }

  const pairs: Array<{ number: number; letter: string }> = [];
  const pairPattern = /(?:^|[\s,，、;；])(?:第)?(\d{1,2})\s*[.、:：)）]?\s*([A-D])(?=$|[\s,，、;；])/g;
  let match: RegExpExecArray | null;
  while ((match = pairPattern.exec(normalized)) !== null) {
    pairs.push({ number: Number.parseInt(match[1]!, 10), letter: match[2]! });
  }
  if (pairs.length === questions.length) {
    pairs.sort((a, b) => a.number - b.number);
    const letters = pairs.map((pair) => pair.letter);
    const expected = questions.map((_question, index) => index + 1);
    if (pairs.every((pair, index) => pair.number === expected[index])) {
      return build(letters, questions, false, raw);
    }
  }

  const separated = normalized.match(/[A-D]/g);
  if (separated && separated.length === questions.length && /^[\sA-D,，、;；]+$/.test(normalized)) {
    return build(separated, questions, false, raw);
  }
  return null;
}

export function lettersToAnswers(letters: string[], questions: CandidateQuestion[]): string[] {
  return letters.map((letter, index) => {
    const question = questions[index];
    if (!question) throw new Error('答案数量多于问题数量');
    const optionIndex = letter.charCodeAt(0) - 65;
    const option = question.options[optionIndex];
    if (option === undefined) throw new Error(`问题「${question.text}」没有选项 ${letter}`);
    return option;
  });
}

function build(letters: string[], questions: CandidateQuestion[], allRecommended: boolean, raw: string): ParsedAnswers | null {
  if (letters.length !== questions.length) return null;
  if (letters.some((letter) => !/^[A-D]$/.test(letter))) return null;
  return {
    letters,
    answers: lettersToAnswers(letters, questions),
    allRecommended,
    raw,
  };
}

function normalize(text: string): string {
  return text
    .replace(/[Ａ-Ｄ]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/[ａ-ｄ]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/[！!。]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
