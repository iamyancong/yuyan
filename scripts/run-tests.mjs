#!/usr/bin/env node
/**
 * scripts/run-tests.mjs
 *
 * 统一自动发现并运行项目各维度单元测试（frontend / server / scripts / mcp / all），
 * 避免在 package.json 中手工罗列测试文件路径导致新增单测漏进 CI 门禁。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IGNORED_DIRS = new Set(['node_modules', 'dist', 'target', '.git', '.yuyan-deploy', 'coverage']);

/**
 * 递归扫描目录下匹配正则的测试文件，按 POSIX 相对路径字典序稳定排序。
 * @param {string} baseDir 搜索根目录（绝对路径）
 * @param {RegExp} pattern 文件名匹配正则
 * @param {string} [rootDir=ROOT_DIR] 仓库根目录，用于输出相对路径
 * @param {{ maxDepth?: number }} [options]
 * @returns {string[]} 排序后的相对路径列表
 */
export function discoverTestFiles(baseDir, pattern, rootDir = ROOT_DIR, { maxDepth = Infinity } = {}) {
  if (!fs.existsSync(baseDir)) return [];
  const results = [];

  const walk = (currentDir, depth) => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (depth >= maxDepth || IGNORED_DIRS.has(entry.name)) continue;
        walk(path.join(currentDir, entry.name), depth + 1);
      } else if (entry.isFile() && pattern.test(entry.name)) {
        const rel = path.relative(rootDir, path.join(currentDir, entry.name)).split(path.sep).join('/');
        results.push(rel);
      }
    }
  };

  walk(baseDir, 0);
  return results.sort();
}

/**
 * 各测试套件的定义配置。
 * - `scripts` 仅包含零外部依赖的顶层工程/发版脚本单测，可在 `pnpm install` 前于 preflight/prepare 阶段运行；
 * - `integration` 包含位于 `scripts/tests/` 下依赖 esbuild/vue 等 `node_modules` 的集成韧性测试。
 * @param {string} [rootDir=ROOT_DIR]
 */
export function getSuiteDefinitions(rootDir = ROOT_DIR) {
  return {
    scripts: {
      label: '零依赖打包与发版脚本单测 (scripts/*.test.js)',
      baseDir: path.join(rootDir, 'scripts'),
      pattern: /\.test\.(?:js|mjs)$/,
      maxDepth: 0,
      nodeArgs: ['--test'],
    },
    integration: {
      label: '脚本级集成与韧性测试 (scripts/tests)',
      baseDir: path.join(rootDir, 'scripts', 'tests'),
      pattern: /\.test\.(?:js|mjs)$/,
      nodeArgs: ['--test'],
    },
    frontend: {
      label: '前端策略与工具单测 (src)',
      baseDir: path.join(rootDir, 'src'),
      pattern: /\.test\.ts$/,
      nodeArgs: ['--experimental-strip-types', '--test'],
    },
    server: {
      label: '后端服务单测 (server)',
      baseDir: path.join(rootDir, 'server'),
      pattern: /\.test\.mjs$/,
      nodeArgs: ['--test'],
    },
    mcp: {
      label: 'MCP Sidecar 单测 (mcp)',
      baseDir: path.join(rootDir, 'mcp', 'tests'),
      pattern: /\.test\.mjs$/,
      nodeArgs: ['--test'],
    },
  };
}

/**
 * 执行指定套件测试。
 * @param {string} suiteName 套件名
 * @param {{ rootDir?: string; dryRun?: boolean }} [options]
 * @returns {{ suiteName: string; files: string[]; status: number }}
 */
export function runSuite(suiteName, { rootDir = ROOT_DIR, dryRun = false } = {}) {
  const suites = getSuiteDefinitions(rootDir);
  const suite = suites[suiteName];
  if (!suite) {
    throw new Error(`未知测试套件: ${suiteName}（可选: ${Object.keys(suites).join(', ')}, all）`);
  }

  const files = discoverTestFiles(suite.baseDir, suite.pattern, rootDir, {
    maxDepth: suite.maxDepth ?? Infinity,
  });
  if (files.length === 0) {
    throw new Error(`测试套件 [${suiteName}] 未发现任何测试文件，请检查目录: ${suite.baseDir}`);
  }

  console.log(`\n🧪 [${suiteName}] ${suite.label} — 共发现 ${files.length} 个测试文件`);
  if (dryRun) {
    return { suiteName, files, status: 0 };
  }

  const result = spawnSync(process.execPath, [...suite.nodeArgs, ...files], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  if (result.error) {
    throw result.error;
  }
  const status = result.status ?? 1;
  return { suiteName, files, status };
}

/** CLI 入口。 */
function main() {
  const rawArgs = process.argv.slice(2);
  const dryRun = rawArgs.includes('--dry-run');
  const requested = rawArgs.filter((arg) => !arg.startsWith('--'));
  const targets = requested.length === 0 || requested.includes('all')
    ? ['scripts', 'integration', 'frontend', 'server', 'mcp']
    : requested;

  for (const suiteName of targets) {
    const { status } = runSuite(suiteName, { dryRun });
    if (status !== 0) {
      process.exit(status);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`[run-tests] ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
