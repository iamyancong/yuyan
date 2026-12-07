#!/usr/bin/env node
/**
 * 样式防复发检查：禁止 `:global(x) y`、`:global(x) &`（以及 `.a :global(x)`、`:global(x):hover` 等任何
 * 「:global() 与其它选择器片段拼在同一条选择器里」的写法）。
 *
 * 背景：Vue 3.5 的 scoped 编译只支持把 `:global(...)` 作为**整条选择器**使用，拼接写法会静默丢掉其余部分：
 *   `:global(.a) .b {}`            → `.a {}`      （后代被丢，规则落到祖先上）
 *   `.x { :global(.a) & {} }`      → `.x { .a {} }`（`&` 被丢）
 *   `:global(.a):hover {}`         → `.a {}`
 * 曾因此造成 AI 控制中心抽屉打开/关闭整屏黑屏（暗色规则被刷到抽屉根节点）。
 * 正确写法：`:global(.a .b) {}`，或嵌套在父规则里单独写 `:global(.a) {}`。
 *
 * 给 teleport 到 body 的弹层（Dropdown / Modal / Tooltip / Popover / Select 下拉等）写样式时，
 * 不要在 scoped 里用 `:global(.ant-dropdown) .item` 这种拼接（本检查会拒绝，且编译会丢后代）。
 * 正确做法：给组件加 `overlayClassName` / `popupClassName`，在**非 scoped** 样式里写 `.my-overlay .item`，
 * 或使用整条选择器 `:global(.my-overlay .item)`。
 *
 * 用法：node scripts/check-scoped-global.mjs [目录或文件…]（默认 src）；有违规时退出码 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STYLE_EXT = new Set(['.less', '.css', '.scss']);

/** 抹掉注释但保留换行，使行号不变。 */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length));
}

/** 取 `:global(` 起始位置对应的闭合括号下标，找不到返回 -1。 */
function findClosingParen(text, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 在一段样式源码中查找违规。
 * @param {string} source 样式源码（.less/.css 全文，或 .vue 里 <style> 块的内容）
 * @param {{ lineOffset?: number }} [options] 行号偏移（.vue 内的 style 块起始行）
 * @returns {{ line: number, selector: string, reason: string }[]}
 */
export function findGlobalViolations(source, options = {}) {
  const text = stripComments(source);
  const violations = [];
  const marker = ':global(';
  let from = 0;
  for (;;) {
    const start = text.indexOf(marker, from);
    if (start === -1) break;
    const close = findClosingParen(text, start + marker.length - 1);
    if (close === -1) break;
    from = close + 1;

    // 向前：到上一个 { } ; , 为止，只能是空白
    let b = start - 1;
    while (b >= 0 && !'{};,'.includes(text[b])) b -= 1;
    const before = text.slice(b + 1, start).trim();
    // 向后：到下一个 { } ; , 为止，只能是空白
    let a = close + 1;
    while (a < text.length && !'{};,'.includes(text[a])) a += 1;
    const after = text.slice(close + 1, a).trim();

    if (before || after) {
      const line = text.slice(0, start).split('\n').length + (options.lineOffset || 0);
      const selector = `${before} ${text.slice(start, close + 1)} ${after}`.replace(/\s+/g, ' ').trim();
      const reason = after
        ? (after.startsWith('&') ? ':global(x) 后接 &' : ':global(x) 后接其它选择器')
        : ':global(x) 前有其它选择器';
      violations.push({ line, selector, reason });
    }
  }
  return violations;
}

/** 从 .vue 中取出所有 <style> 块（含起始行号）。 */
export function extractVueStyleBlocks(source) {
  const blocks = [];
  const re = /<style\b[^>]*>([\s\S]*?)<\/style>/g;
  let m;
  while ((m = re.exec(source))) {
    const contentStart = m.index + m[0].indexOf('>') + 1;
    blocks.push({ content: m[1], lineOffset: source.slice(0, contentStart).split('\n').length - 1 });
  }
  return blocks;
}

/** 检查单个文件。 */
export function checkFile(file) {
  const ext = path.extname(file);
  const source = fs.readFileSync(file, 'utf8');
  if (ext === '.vue') {
    return extractVueStyleBlocks(source).flatMap((block) => findGlobalViolations(block.content, { lineOffset: block.lineOffset }));
  }
  if (STYLE_EXT.has(ext)) return findGlobalViolations(source);
  return [];
}

/** 递归收集待检查文件。 */
export function collectFiles(target) {
  const stat = fs.statSync(target);
  if (stat.isFile()) return [target];
  return fs.readdirSync(target, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) return [];
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) return collectFiles(full);
    const ext = path.extname(entry.name);
    return ext === '.vue' || STYLE_EXT.has(ext) ? [full] : [];
  });
}

/** 检查若干目录/文件，返回所有违规。 */
export function checkPaths(targets) {
  return targets.flatMap((target) => collectFiles(target).flatMap((file) => checkFile(file).map((v) => ({ file, ...v }))));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const targets = process.argv.slice(2).length ? process.argv.slice(2) : [path.join(root, 'src')];
  const violations = checkPaths(targets);
  if (violations.length) {
    console.error(`发现 ${violations.length} 处禁止的 :global() 写法（Vue 3.5 scoped 会丢掉其余选择器，曾导致抽屉黑屏）：`);
    for (const v of violations) console.error(`  ${path.relative(root, v.file)}:${v.line}  ${v.reason}  →  ${v.selector}`);
    console.error('请改为 `:global(.a .b) { … }`，或在父规则内单独写 `:global(.a) { … }`。');
    process.exit(1);
  }
  console.log('check-scoped-global: 0 处违规');
}
