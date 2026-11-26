/**
 * 报告里由模型写的两段必须能被代码核对：提到的文件必须在改动清单里，
 * 提到的提交必须真的存在。核对不过就退回重写一次，仍不过就删掉这一段。
 */
export interface SectionValidation {
  ok: boolean;
  unknownFiles: string[];
  unknownCommits: string[];
  reason: string | null;
}

const FILE_PATTERN = /`([^`\n]+)`/g;
const COMMIT_PATTERN = /\b[0-9a-f]{7,40}\b/g;

export function validateModelSection(
  text: string,
  changedFiles: readonly string[],
  commits: readonly string[],
): SectionValidation {
  const allowedFiles = new Set(changedFiles.map(normalizePath));
  const unknownFiles: string[] = [];
  for (const match of text.matchAll(FILE_PATTERN)) {
    const candidate = match[1]!.trim();
    if (!looksLikePath(candidate)) continue;
    const normalized = normalizePath(candidate);
    if (!allowedFiles.has(normalized)) unknownFiles.push(candidate);
  }

  const knownCommits = commits.map((sha) => sha.toLowerCase());
  const unknownCommits: string[] = [];
  for (const match of text.matchAll(COMMIT_PATTERN)) {
    const candidate = match[0]!.toLowerCase();
    if (/^\d+$/.test(candidate)) continue; // 纯数字通常不是提交号
    if (!knownCommits.some((sha) => sha.startsWith(candidate))) unknownCommits.push(candidate);
  }

  if (unknownFiles.length > 0) {
    return {
      ok: false,
      unknownFiles,
      unknownCommits,
      reason: `提到了改动清单中不存在的文件：${unknownFiles.join('、')}`,
    };
  }
  if (unknownCommits.length > 0) {
    return {
      ok: false,
      unknownFiles,
      unknownCommits,
      reason: `提到了不存在的提交：${unknownCommits.join('、')}`,
    };
  }
  return { ok: true, unknownFiles: [], unknownCommits: [], reason: null };
}

function looksLikePath(text: string): boolean {
  return /[\\/]/.test(text) || /\.(?:ts|tsx|js|jsx|mjs|cjs|sql|md|ya?ml|json|css|html)$/i.test(text);
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '');
}
