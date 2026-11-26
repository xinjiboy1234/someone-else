/**
 * 极简 glob 匹配：** 跨目录，* 与 ? 不跨 /。用于 authority.paths 和
 * runner 的 read_deny / write_deny。规则里的 pattern 一律相对仓库根。
 */
export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let source = '^';
  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i]!;
    if (char === '*') {
      if (normalized[i + 1] === '*') {
        const after = normalized[i + 2];
        i++;
        if (after === '/') {
          i++;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  source += '$';
  return new RegExp(source);
}

export function matchesAnyGlob(path: string, patterns: readonly string[]): string | null {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const pattern of patterns) {
    if (globToRegExp(pattern).test(normalized)) return pattern;
  }
  return null;
}
