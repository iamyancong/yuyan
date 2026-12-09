import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverTestFiles, getSuiteDefinitions, runSuite } from './run-tests.mjs';

test('discoverTestFiles 递归扫描嵌套目录并忽略 node_modules/dist', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyan-run-tests-'));
  try {
    fs.mkdirSync(path.join(root, 'src/a/tests'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src/b/tests'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src/node_modules/ignored'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/b/tests/z.test.ts'), '');
    fs.writeFileSync(path.join(root, 'src/a/tests/a.test.ts'), '');
    fs.writeFileSync(path.join(root, 'src/a/tests/helper.ts'), '');
    fs.writeFileSync(path.join(root, 'src/node_modules/ignored/skip.test.ts'), '');

    const files = discoverTestFiles(path.join(root, 'src'), /\.test\.ts$/, root);
    assert.deepEqual(files, ['src/a/tests/a.test.ts', 'src/b/tests/z.test.ts']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('默认仓库套件覆盖全部前端、服务端、零依赖脚本、集成韧性测试和 MCP 测试', () => {
  const suites = getSuiteDefinitions();
  const frontendFiles = runSuite('frontend', { dryRun: true }).files;
  const scriptFiles = runSuite('scripts', { dryRun: true }).files;
  const integrationFiles = runSuite('integration', { dryRun: true }).files;
  const serverFiles = runSuite('server', { dryRun: true }).files;
  const mcpFiles = runSuite('mcp', { dryRun: true }).files;

  assert.ok(frontendFiles.length >= 88, `前端测试数量异常: ${frontendFiles.length}`);
  assert.ok(frontendFiles.includes('src/utils/tests/centralUrlPolicy.test.ts'));
  assert.ok(frontendFiles.includes('src/utils/tests/centralReadRecovery.test.ts'));
  assert.ok(!scriptFiles.includes('scripts/tests/deploy-resilience.test.mjs'), '零依赖 scripts 套件不应包含依赖 esbuild 的集成测试');
  assert.ok(integrationFiles.includes('scripts/tests/deploy-resilience.test.mjs'));
  assert.ok(serverFiles.length >= 90, `服务端测试数量异常: ${serverFiles.length}`);
  assert.ok(mcpFiles.length >= 3, `MCP 测试数量异常: ${mcpFiles.length}`);
  assert.ok(suites.frontend.nodeArgs.includes('--experimental-strip-types'));
});
