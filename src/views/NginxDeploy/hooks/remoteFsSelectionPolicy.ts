/**
 * 规范化 POSIX 路径。
 * @param raw 原始路径
 * @returns 统一斜杠的标准 POSIX 绝对路径
 */
export function normalizePosix(raw: string): string {
  const trimmed = String(raw || '').trim().replace(/\\/g, '/');
  if (!trimmed) return '/';
  const parts = trimmed.split('/').filter(Boolean);
  return `/${parts.join('/')}`;
}

/**
 * 判断目标路径是否为受限根或其合法子路径。
 * @param targetPath 目标路径
 * @param rootPath 允许根路径
 * @returns 是否在允许根范围内
 */
export function isSubPathOrEqual(targetPath: string, rootPath: string): boolean {
  const normTarget = normalizePosix(targetPath);
  const normRoot = normalizePosix(rootPath);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

/**
 * 判断目标路径是否落在任一允许根范围内。
 * @param targetPath 目标路径
 * @param roots 允许根列表
 * @returns 是否落在任一根范围内
 */
export function isPathWithinAnyRoot(targetPath: string, roots: Array<{ path: string }>): boolean {
  if (!roots || roots.length === 0) return true;
  return roots.some((r) => isSubPathOrEqual(targetPath, r.path));
}

/**
 * 从目录条目中获取被占用说明（如有）。
 * @param entryPath 条目路径
 * @param occupiedMap 占用字典
 * @returns 占用说明或 undefined
 */
export function getEntryOccupant(entryPath: string, occupiedMap?: Record<string, string>): string | undefined {
  if (!entryPath || !occupiedMap) return undefined;
  const norm = normalizePosix(entryPath);
  return occupiedMap[norm];
}
