/**
 * TOON（Token-Oriented Object Notation）零依赖紧凑编码器。
 *
 * 用于雨燕 MCP 列表查询工具在 `format: "toon"` 下压缩高重复键名的 JSON 响应，
 * 在保持结构完整和人类可读的前提下降低约 45%~60% Context Token 消耗。
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isScalar(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

/** 格式化单个 TOON 标量或单元格值。 */
export function formatToonValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  const raw = String(value);
  if (raw === '') return '""';
  const needsQuote =
    /^[\s]|[\s]$/.test(raw) ||
    /[,\n\r:"\\[\]{}]/.test(raw) ||
    raw === 'true' ||
    raw === 'false' ||
    raw === 'null' ||
    /^-?\d+(?:\.\d+)?$/.test(raw);
  if (!needsQuote) return raw;
  return `"${raw
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')}"`;
}

function extractTabularColumns(list: unknown[]): string[] | null {
  if (list.length === 0) return null;
  const cols = new Set<string>();
  for (const item of list) {
    if (!isPlainObject(item)) return null;
    for (const [k, v] of Object.entries(item)) {
      if (!isScalar(v)) return null;
      cols.add(k);
    }
  }
  return cols.size > 0 ? Array.from(cols) : null;
}

function encodeNode(value: unknown, depth: number, key: string | null, lines: string[]): void {
  const indent = '  '.repeat(depth);

  if (isScalar(value)) {
    const encoded = formatToonValue(value);
    lines.push(key === null ? encoded : `${indent}${key}: ${encoded}`);
    return;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(key === null ? '[]' : `${indent}${key}[0]:`);
      return;
    }

    if (value.every(isScalar)) {
      const joined = value.map(formatToonValue).join(',');
      lines.push(key === null ? `[${value.length}]: ${joined}` : `${indent}${key}[${value.length}]: ${joined}`);
      return;
    }

    const cols = extractTabularColumns(value);
    if (cols) {
      const header =
        key === null ? `[${value.length}]{${cols.join(',')}}:` : `${indent}${key}[${value.length}]{${cols.join(',')}}:`;
      lines.push(header);
      const rowIndent = '  '.repeat(depth + 1);
      for (const row of value as Record<string, unknown>[]) {
        lines.push(`${rowIndent}${cols.map((col) => formatToonValue(row[col])).join(',')}`);
      }
      return;
    }

    lines.push(key === null ? `[${value.length}]:` : `${indent}${key}[${value.length}]:`);
    for (const item of value) {
      if (isScalar(item)) {
        lines.push(`${'  '.repeat(depth + 1)}- ${formatToonValue(item)}`);
      } else {
        lines.push(`${'  '.repeat(depth + 1)}-`);
        encodeNode(item, depth + 2, null, lines);
      }
    }
    return;
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) {
      lines.push(key === null ? '{}' : `${indent}${key}: {}`);
      return;
    }
    const nextDepth = key === null ? depth : depth + 1;
    if (key !== null) lines.push(`${indent}${key}:`);
    for (const [k, v] of entries) {
      encodeNode(v, nextDepth, k, lines);
    }
  }
}

/** 将 JSON 兼容结构编码为紧凑 TOON 文本。 */
export function encodeToon(value: unknown): string {
  const lines: string[] = [];
  encodeNode(value, 0, null, lines);
  return lines.join('\n');
}
