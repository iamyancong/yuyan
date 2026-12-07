import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findGlobalViolations, extractVueStyleBlocks, checkPaths } from './check-scoped-global.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test(':global(x) y 被拒绝（后代被 Vue 丢掉，曾导致抽屉黑屏）', () => {
  const v = findGlobalViolations(':global(.root--dark) .ai-integration { color: red; }');
  assert.equal(v.length, 1);
  assert.match(v[0].reason, /其它选择器/);
});

test(':global(x) & 被拒绝（嵌套写法）', () => {
  const v = findGlobalViolations(".x {\n  :global(html[data-theme='dark']) & { color: red; }\n}");
  assert.equal(v.length, 1);
  assert.equal(v[0].line, 2);
  assert.match(v[0].reason, /&/);
});

test('前缀拼接与伪类拼接同样被拒绝', () => {
  assert.equal(findGlobalViolations('.a :global(.b) { color: red; }').length, 1);
  assert.equal(findGlobalViolations(':global(.a):hover { color: red; }').length, 1);
  assert.equal(findGlobalViolations(':global(.a) > .b { color: red; }').length, 1);
});

test('整条选择器与整体写法允许：:global(a b)、逗号列表、嵌套单独写', () => {
  assert.equal(findGlobalViolations(':global(.a .b) { color: red; }').length, 0);
  assert.equal(findGlobalViolations(':global(.a:not(:hover)),\n:global(.b.c) { color: red; }').length, 0);
  assert.equal(findGlobalViolations('.x {\n  :global(.a) { color: red; }\n}').length, 0);
  assert.equal(findGlobalViolations('@media (max-width: 1px) {\n  :global(.a .b) { color: red; }\n}').length, 0);
});

test('注释里的示例写法不算违规', () => {
  assert.equal(findGlobalViolations('/* 不能写 :global(.a) .b */\n// 也不能写 :global(.a) &\n:global(.a .b) { color: red; }').length, 0);
});

test('.vue 只检查 <style> 块并给出文件内行号', () => {
  const sfc = '<template><div class="a">:global(.a) .b</div></template>\n<style scoped lang="less">\n.x { color: red; }\n:global(.a) .b { color: red; }\n</style>';
  const blocks = extractVueStyleBlocks(sfc);
  assert.equal(blocks.length, 1);
  const v = findGlobalViolations(blocks[0].content, { lineOffset: blocks[0].lineOffset });
  assert.equal(v.length, 1);
  assert.equal(v[0].line, 4);
});

test('当前 src 目录零违规', () => {
  const violations = checkPaths([path.join(root, 'src')]);
  assert.deepEqual(violations.map((v) => `${path.relative(root, v.file)}:${v.line} ${v.selector}`), []);
});
