export interface VoiceInput {
  text: string;
  scene: string;
  style: string;
  samples: string[];
  glossary: Array<{ spoken: string; internal: string }>;
}

export interface VoiceRewriter {
  rewrite(input: VoiceInput): Promise<string>;
}

/** 没有模型时的默认实现：原文照发，事实一定不会被改。 */
export class NoopVoiceRewriter implements VoiceRewriter {
  async rewrite(input: VoiceInput): Promise<string> {
    return input.text;
  }
}

export interface IdentityClassifier {
  isIdentityQuestion(text: string): Promise<boolean>;
}

/**
 * 确定性的身份询问识别，宁可多认：拿不准时按询问处理（PER-004）。
 * 接入模型后可以换成模型分类器，但这里保留兜底。
 */
export class HeuristicIdentityClassifier implements IdentityClassifier {
  private static readonly PATTERNS: RegExp[] = [
    /你是(?:不是)?(?:本人|真人|本人吗|机器人)/,
    /是不是(?:本人|机器人|AI|ai|人工)/,
    /你(?:是|是啥|是什么)(?:AI|ai|机器人|程序|自动回复)/,
    /(?:机器人|AI|ai|自动回复|助理|助手)(?:在)?回(?:的|复)?/,
    /真人吗/,
    /你是(?:谁|哪位)/,
    /(?:本人在吗|本人呢)/,
  ];

  async isIdentityQuestion(text: string): Promise<boolean> {
    return HeuristicIdentityClassifier.PATTERNS.some((pattern) => pattern.test(text));
  }
}

export interface RewriteValidation {
  ok: boolean;
  reason: string | null;
  banned: string[];
}

const URL_PATTERN = /https?:\/\/[^\s，。；、）)】]+/g;
const BRANCH_PATTERN = /\btwin\/[A-Za-z0-9._-]+/g;
const LETTER_PATTERN = /\b[A-D]\b/g;
const NUMBER_PATTERN = /\d+(?:\.\d+)?/g;

/**
 * PER-001：改写不得改变事实字段。比较的是多重集合，
 * 不要求顺序一致，但少一个、多一个都算改坏。
 */
export function validateRewrite(original: string, rewritten: string, bannedWords: readonly string[]): RewriteValidation {
  const facts: Array<[string, RegExp]> = [
    ['url', URL_PATTERN],
    ['branch', BRANCH_PATTERN],
    ['option', LETTER_PATTERN],
    ['number', NUMBER_PATTERN],
  ];
  for (const [kind, pattern] of facts) {
    const before = multiset(original, pattern);
    const after = multiset(rewritten, pattern);
    if (!sameMultiset(before, after)) {
      return { ok: false, reason: `${kind} 字段不一致`, banned: [] };
    }
  }
  const banned = bannedWords.filter((word) => word !== '' && rewritten.includes(word));
  if (banned.length > 0) {
    return { ok: false, reason: '命中 self_reference_deny', banned };
  }
  return { ok: true, reason: null, banned: [] };
}

/** 去掉包含禁用词的句子，保留其余内容。 */
export function removeBannedSentences(text: string, bannedWords: readonly string[]): string {
  const sentences = text.split(/(?<=[。！？\n])/);
  const kept = sentences.filter((sentence) => !bannedWords.some((word) => word !== '' && sentence.includes(word)));
  const output = kept.join('').trim();
  return output === '' ? text : output;
}

function multiset(text: string, pattern: RegExp): string[] {
  const matches = text.match(pattern) ?? [];
  return matches.map((match) => match.trim()).sort();
}

function sameMultiset(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => item === b[index]);
}
