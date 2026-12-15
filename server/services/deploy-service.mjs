/**
 * 独立服务器部署核心服务
 * @description 负责本地构建、远程发布、Nginx 配置文件管理和回滚
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { buildAuthUrl } from './git-service.mjs';
import {
  createRecord,
  fetchGitlabCommitMeta,
  getLatestSuccessfulRecord,
  getNginxInstance,
  getRecord,
  getServerWithCredential,
  getTarget,
  listTargets,
  listPhysicalServerTargets,
  pruneProjectRecords,
  pruneTargetBackupReferences,
  syncTargetBackupReferences,
  updateRecord,
  updateTargetBuildMemoryMb,
  updateTargetBuildPeakMb,
  updateTargetCleanupConfirmed,
  updateTargetStateRoot,
  getManagedNginxInstanceByServerId,
  getJdk,
  finalizeEffectiveRecord,
  markRecordReleaseState,
  RECORD_RELEASE_STATES,
} from './deploy-store.mjs';
import {
  DEPLOY_BACKUP_KEEP_PER_TARGET,
  DEPLOY_DATA_DIR,
  DEPLOY_RECORD_KEEP_PER_PROJECT,
} from '../config/constants.mjs';
import {
  backupPathBelongsToDeployRoot,
  DEFAULT_HASHED_ASSET_DIRS,
  LEGACY_BACKUP_DIR_NAME,
  LEGACY_MANIFEST_DIR_NAME,
  normalizePosixAbsPath,
  parseExternalBackupPath,
  resolveCandidateDeployStateLocations,
  resolveDeployRetentionPolicy,
  resolveDeployStateLocation,
  toInlineStateLayout,
} from './deploy-state-layout.mjs';
import {
  BACKUP_KIND_FILE_NAME,
  BACKUP_MANIFEST_FILE_NAME,
  BACKUP_META_FILE_NAME,
  BACKUP_NAMES_FILE_NAME,
  buildCasBackupDeployRootCommand,
  buildCasObjectPoolGcCommand,
  buildCasPreflightCheckRollbackCommand,
  buildCasRestoreDeployRootCommand,
  buildClearRetiredMarkerCommand,
  buildProbeStateRootCommand,
  buildPruneBackupsCommand,
  buildWriteTargetStateMetaCommand,
  CAS_BACKUP_KINDS,
  CAS_INDEX_FILE_NAME,
  DEFAULT_CAS_GC_GRACE_MINUTES,
  DEPLOY_CURRENT_MANIFEST_NAME,
  isCasBackupKind,
  isEntryOnlyBackupKind,
  parseCasBackupOutput,
  parseCasGcOutput,
  parseProbeStateRootOutput,
  parsePruneBackupsOutput,
} from './deploy-cas-backup.mjs';
import { withHiddenWindow } from '../utils/child-process.mjs';
import { resolveStderrLogLevel, splitProcessOutputLines, stripAnsi, TOOL_LOG_SOURCE } from '../utils/process-output.mjs';
import {
  normalizeDeployRootPath,
  classifyDeployRootRisk,
  manifestTopNames,
  computeCleanupPlan,
  computeCleanupScopeFingerprint,
  verifyPublishCleanupGate,
  isSharedDeployRoot,
  planRestore,
  isValidEntryName,
  filterManifestRelativeFiles,
  RESERVED_DEPLOY_ENTRIES,
  isReservedDeployEntry,
  assertCleanupSafetyCeiling,
  isPathNestedOrConflicting,
  resolveTopmostLockRoot,
} from './deploy-cleanup-policy.mjs';
import { acquireDeployRootLock, assertPhysicalBackendRootIsolation, buildDeployRootLockKey, formatDeployRootLockWait, withNginxConfigWriteLock } from './deploy-root-lock.mjs';
import {
  execSsh,
  resolveNginxConfigBackupKeep,
  shellQuote,
  uploadDirectory,
  uploadFile,
  withSsh,
  writeRemoteTextWithBackup,
} from './ssh-service.mjs';
import { createTransferMetrics } from './deploy-transfer-metrics.mjs';
import { emitReleaseEffective } from './deploy-release-hooks.mjs';
import {
  assertSafeBackupName,
  computeContentSha256,
  listRemoteBackups,
  NGINX_CONF_MAX_BYTES,
  readRemoteBackup,
  readRemoteTextSafe,
  resolveBackupLocation,
} from './nginx-conf-history.mjs';
import { getTestHooks, __setTestHooks, __resetTestHooks } from './test-hooks.mjs';
import { getRequestContext } from './request-context.mjs';
import { readNginxConfigSnapshot, upsertNginxConfigSnapshot } from './nginx-config-snapshot-service.mjs';

export { __setTestHooks, __resetTestHooks };
import { getSshFailureEventExtra, logOperationFailure } from './ssh-errors.mjs';
import { deployBackendTarget, restoreBackendRecord } from './backend-runtime-service.mjs';
import { resolveFrontendToolchain } from './frontend-toolchain-service.mjs';
import { touchWorkspaceUsed, withTargetWorkspaceLease } from './workspace-cleanup-service.mjs';
import {
  applyLowProcessPriority,
  buildIsolatedCommandEnv,
  createProcessTreeRssSampler,
  DEFAULT_MAVEN_BUILD_MEMORY_MB,
  executeBuildWithOomRetry,
  extractInlineCommandEnv,
  formatBuildWaitStage,
  resolveBuildHeapLimitMb,
  resolveBuildMemoryRequirementMb,
} from './build-isolation-service.mjs';

/** 发布任务停止错误 */
class DeployStoppedError extends Error {
  /**
   * 创建发布任务停止错误。
   * @param {string} message - 错误消息
   */
  constructor(message = '发布任务已停止') {
    super(message);
    this.name = 'DeployStoppedError';
    this.code = 'DEPLOY_STOPPED';
  }
}

/** 依赖缓存元信息文件名 */
const DEPENDENCY_CACHE_META_FILE = 'dependency-cache.json';

/** 依赖缓存锁文件名 */
const DEPENDENCY_LOCK_FILE_NAMES = new Set(['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lockb']);

/** 依赖指纹输入文件名 */
const DEPENDENCY_INPUT_FILE_NAMES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lockb',
  'pnpm-workspace.yaml',
  '.npmrc',
  '.yarnrc.yml',
]);

/** 依赖指纹扫描时跳过的目录 */
const DEPENDENCY_SCAN_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.cache',
  '.vite',
  '.yuyan-deploy',
]);

/** 依赖安装缓存保留目录 */
const GIT_CLEAN_NODE_MODULES_EXCLUDES = "-e node_modules -e node_modules/ -e '*/node_modules' -e '**/node_modules'";

/** 静态资源上传策略 */
const DEPLOY_UPLOAD_STRATEGIES = {
  cleanReplace: 'cleanReplace',
  overlayKeepAssets: 'overlayKeepAssets',
};

/** 发布产物清单目录名 */
const DEPLOY_MANIFEST_DIR_NAME = LEGACY_MANIFEST_DIR_NAME;

/** 默认带哈希静态资源目录名（向后兼容导出） */
export {
  DEFAULT_HASHED_ASSET_DIRS,
  BACKUP_KIND_FILE_NAME,
  BACKUP_NAMES_FILE_NAME,
  BACKUP_MANIFEST_FILE_NAME,
  BACKUP_META_FILE_NAME,
  CAS_INDEX_FILE_NAME,
  DEPLOY_CURRENT_MANIFEST_NAME,
  resolveDeployRetentionPolicy,
};

/** 部署备份类型 */
export const BACKUP_KINDS = CAS_BACKUP_KINDS;

/**
 * 解析部署目标的保留策略配置，强制保证清单保留份数 >= 备份保留份数。
 * 保持历史导出名向后兼容，同时透出三维策略字段（空间上限、TTL、带哈希目录）。
 * @param {Object} [target] - 部署目标对象
 * @returns {{
 *   backupKeepCount: number,
 *   manifestKeepCount: number,
 *   backupMaxSizeMb: number,
 *   backupTtlDays: number,
 *   hashedAssetDirs: string[],
 *   orphanAssetMinAgeDays: number,
 *   minKeepCount: number,
 * }} 保留策略配置
 */
export function resolveDeployRetentionCounts(target = {}) {
  return resolveDeployRetentionPolicy(target);
}

/**
 * 判断错误是否为发布任务停止。
 * @param {unknown} error - 错误对象
 * @returns {boolean} 是否停止错误
 */
function isDeployStoppedError(error) {
  return Boolean(error && (error.name === 'DeployStoppedError' || error.code === 'DEPLOY_STOPPED'));
}

/**
 * 根据取消信号创建停止错误。
 * @param {AbortSignal} signal - 取消信号
 * @returns {DeployStoppedError} 停止错误
 */
function createDeployStoppedError(signal) {
  const reason = signal?.reason;
  if (isDeployStoppedError(reason)) return reason;
  const message = reason instanceof Error ? reason.message : String(reason || '发布任务已停止');
  return new DeployStoppedError(message);
}

/**
 * 检查发布任务是否已被停止。
 * @param {AbortSignal} signal - 取消信号
 */
function throwIfDeployStopped(signal) {
  if (signal?.aborted) throw createDeployStoppedError(signal);
}

/**
 * 生成发布版本号
 * @returns {string} 发布版本号
 */
function createReleaseName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 生成 SHA-256 哈希。
 * @param {string|Buffer} value - 原始内容
 * @returns {string} 哈希值
 */
function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * 生成部署工作区路径。
 * @param {number|string} targetId - 部署目标 ID
 * @param {string} branch - 分支名
 * @returns {{workspaceRoot: string, repoDir: string, metaPath: string}} 工作区路径信息
 */
function resolveDeployWorkspace(targetId, branch) {
  const branchHash = sha256(String(branch || 'default')).slice(0, 16);
  const workspaceRoot = path.join(DEPLOY_DATA_DIR, 'cache', 'workspaces', String(targetId), branchHash);
  return {
    workspaceRoot,
    repoDir: path.join(workspaceRoot, 'repo'),
    metaPath: path.join(workspaceRoot, DEPENDENCY_CACHE_META_FILE),
  };
}

/**
 * 解析 npm registry 对应的认证配置 key。
 * @param {string} registry - npm 私服地址
 * @returns {string} npmrc 认证 key，格式为 //host/path/
 */
function resolveNpmAuthKey(registry) {
  try {
    const url = new URL(registry);
    const pathname = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
    return `//${url.host}${pathname}`;
  } catch {
    return '';
  }
}

/**
 * 根据容器环境变量生成临时 npm 配置。
 * @returns {string} npmrc 文件内容，空字符串表示未配置
 */
function createRuntimeNpmrcContent() {
  if (process.env.NPMRC_CONTENT) {
    return String(process.env.NPMRC_CONTENT).trim();
  }

  const registry = String(process.env.NPM_REGISTRY || '').trim();
  const token = String(process.env.NPM_AUTH_TOKEN || '').trim();
  if (!registry && !token) return '';

  const lines = [];
  if (registry) {
    lines.push(`registry=${registry}`);
  }
  lines.push(`always-auth=${process.env.NPM_ALWAYS_AUTH || 'true'}`);

  const authKey = resolveNpmAuthKey(registry);
  if (authKey && token) {
    lines.push(`${authKey}:_authToken=${token}`);
  }

  return lines.join('\n');
}

/** 发布安装依赖时 pnpm 默认同时下载连接数 */
const DEFAULT_PNPM_NETWORK_CONCURRENCY = 8;
/** 单个依赖请求默认超时时间（毫秒） */
const DEFAULT_PNPM_FETCH_TIMEOUT_MS = 120000;
/** 依赖下载失败后的默认重试次数 */
const DEFAULT_PNPM_FETCH_RETRIES = 4;
/** 依赖下载重试的最小等待时间（毫秒） */
const DEFAULT_PNPM_FETCH_RETRY_MINTIMEOUT_MS = 5000;

/**
 * 读取正整数环境变量，非法值回退到默认值。
 * @param {string} name - 环境变量名
 * @param {number} fallback - 默认值
 * @returns {number} 解析后的正整数
 */
function parsePositiveIntEnv(name, fallback) {
  const raw = String(process.env[name] ?? '').trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) return fallback;
  return value;
}

/**
 * 解析发布安装依赖时注入的 pnpm 网络参数。
 * 通过 npm_config_* 环境变量注入，优先级高于项目 .npmrc，不改动私服 registry 配置。
 * @returns {{networkConcurrency: number, fetchTimeoutMs: number, fetchRetries: number, fetchRetryMinTimeoutMs: number, env: Object}} 生效值及环境变量
 */
function resolvePnpmNetworkConfig() {
  const networkConcurrency = parsePositiveIntEnv(
    'YUYAN_PNPM_NETWORK_CONCURRENCY',
    DEFAULT_PNPM_NETWORK_CONCURRENCY
  );
  const fetchTimeoutMs = parsePositiveIntEnv('YUYAN_PNPM_FETCH_TIMEOUT_MS', DEFAULT_PNPM_FETCH_TIMEOUT_MS);
  const fetchRetries = parsePositiveIntEnv('YUYAN_PNPM_FETCH_RETRIES', DEFAULT_PNPM_FETCH_RETRIES);
  const fetchRetryMinTimeoutMs = DEFAULT_PNPM_FETCH_RETRY_MINTIMEOUT_MS;
  return {
    networkConcurrency,
    fetchTimeoutMs,
    fetchRetries,
    fetchRetryMinTimeoutMs,
    env: {
      npm_config_network_concurrency: String(networkConcurrency),
      npm_config_fetch_timeout: String(fetchTimeoutMs),
      npm_config_fetch_retries: String(fetchRetries),
      npm_config_fetch_retry_mintimeout: String(fetchRetryMinTimeoutMs),
    },
  };
}

/**
 * 为本次发布准备临时 npm 认证配置与 CI 环境优化参数。
 * @param {string} repoDir - 本次发布 clone 出来的仓库目录
 * @param {(level: string, message: string, stage?: string) => void} log - 日志函数
 * @returns {Promise<Object>} 需要注入命令执行环境的变量
 */
export async function prepareRuntimeNpmConfig(repoDir, log) {
  const pnpmNetwork = resolvePnpmNetworkConfig();
  const baseCiEnv = {
    CYPRESS_INSTALL_BINARY: '0',
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: 'true',
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    ELECTRON_SKIP_BINARY_DOWNLOAD: '1',
    npm_config_manage_package_manager_versions: 'false',
    ...pnpmNetwork.env,
  };
  log(
    'info',
    `已设置 pnpm 下载参数：network-concurrency=${pnpmNetwork.networkConcurrency}，fetch-timeout=${pnpmNetwork.fetchTimeoutMs}ms，fetch-retries=${pnpmNetwork.fetchRetries}，fetch-retry-mintimeout=${pnpmNetwork.fetchRetryMinTimeoutMs}ms`,
    'install'
  );
  const content = createRuntimeNpmrcContent();
  if (!content) return baseCiEnv;

  const npmrcPath = path.join(repoDir, '.yuyan.npmrc');
  await fs.writeFile(npmrcPath, `${content}\n`, { mode: 0o600 });
  log('info', '已注入运行时 npm 私服配置，用于本次依赖安装', 'install');
  return {
    ...baseCiEnv,
    NPM_CONFIG_USERCONFIG: npmrcPath,
  };
}

/**
 * 为老项目 prepare 脚本补齐 husky 占位文件。
 * @param {string} repoDir - 仓库目录
 * @param {(level: string, message: string, stage?: string) => void} log - 日志函数
 */
async function ensureLegacyHuskyPreparePlaceholder(repoDir, log) {
  const packageJsonPath = path.join(repoDir, 'package.json');
  const content = await fs.readFile(packageJsonPath, 'utf8').catch(() => '');
  if (!content) return;

  let packageJson = null;
  try {
    packageJson = JSON.parse(content);
  } catch {
    return;
  }

  const prepareScript = String(packageJson?.scripts?.prepare || '');
  if (!prepareScript.includes('husky')) return;

  const huskyDir = path.join(repoDir, '.husky');
  const entries = await fs.readdir(huskyDir).catch(() => []);
  const hasGlobMatchedEntry = entries.some((entry) => !entry.startsWith('.'));
  if (hasGlobMatchedEntry) return;

  await fs.mkdir(huskyDir, { recursive: true });
  await fs.writeFile(path.join(huskyDir, 'yuyan-deploy-placeholder'), '#!/bin/sh\n', { mode: 0o755 });
  log('warn', '检测到 prepare 脚本依赖 husky，但仓库缺少 .husky 钩子文件，已为本次发布补充临时占位文件', 'install');
}

/**
 * 标准化产物目录配置
 * @param {string} artifactDir - 用户配置的产物目录
 * @returns {string} 仓库内相对产物目录，空字符串表示自动识别
 */
function normalizeArtifactDir(artifactDir) {
  const configured = String(artifactDir || '').trim().replace(/\\/g, '/');
  if (!configured || configured === '.') return configured;
  return configured.replace(/^\/+/, '').replace(/\/+$/, '') || 'dist';
}

/**
 * 标准化远程部署目录。
 * @param {string} dirPath - 原始部署目录
 * @returns {string} 标准 POSIX 目录
 */
function normalizeDeployRoot(dirPath) {
  const normalized = path.posix.normalize(String(dirPath || '').trim().replace(/\\/g, '/'));
  return normalized === '/' ? '/' : normalized.replace(/\/+$/, '');
}

/**
 * 解析手动配置的保留子目录。
 * @param {string} value - 逗号分隔的目录名
 * @returns {string[]} 顶层目录名列表
 */
export function parsePreserveSubDirs(value) {
  const dirs = String(value || '')
    .split(/[,，]/)
    .map((item) => item.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .map((item) => item.split('/')[0])
    .filter((item) => isValidEntryName(item) && !['.yuyan-backups', DEPLOY_MANIFEST_DIR_NAME].includes(item));
  return [...new Set(dirs)];
}

/**
 * 标准化静态资源上传策略。
 * @param {string} value - 原始策略
 * @returns {'cleanReplace'|'overlayKeepAssets'} 上传策略
 */
export function normalizeUploadStrategy(value) {
  return value === DEPLOY_UPLOAD_STRATEGIES.cleanReplace ? DEPLOY_UPLOAD_STRATEGIES.cleanReplace : DEPLOY_UPLOAD_STRATEGIES.overlayKeepAssets;
}

/**
 * 获取静态资源上传策略展示文案。
 * @param {string} strategy - 上传策略
 * @returns {string} 展示文案
 */
function getUploadStrategyLabel(strategy) {
  return strategy === DEPLOY_UPLOAD_STRATEGIES.overlayKeepAssets ? '覆盖上传并保留旧资源' : '清空后替换';
}

/**
 * 获取 childRoot 相对 parentRoot 的顶层子目录。
 * @param {string} parentRoot - 父部署目录
 * @param {string} childRoot - 子部署目录
 * @returns {string} 顶层子目录名
 */
function getNestedDeploySubDir(parentRoot, childRoot) {
  let parent = '';
  let child = '';
  try {
    parent = normalizeDeployRootPath(parentRoot);
    child = normalizeDeployRootPath(childRoot);
  } catch {
    parent = normalizeDeployRoot(parentRoot);
    child = normalizeDeployRoot(childRoot);
  }
  const prefix = parent === '/' ? '/' : `${parent}/`;
  if (!child.startsWith(prefix) || child === parent) return '';
  return child.slice(prefix.length).split('/')[0] || '';
}

/**
 * 获取当前部署目标的受保护条目详情（包含来源）。
 * @param {Object} target - 当前部署目标
 * @param {Object} [options={}] - 配置项
 * @param {string} [options.currentRealRoot] - 当前目标的真实绝对路径（已解析软链接）
 * @param {Map<number, string>} [options.realRootsByTargetId] - 其他目标的真实路径映射
 * @returns {Promise<{
 *   manualEntries: string[],
 *   nestedEntries: string[],
 *   allProtected: string[],
 *   protectedList: Array<{ name: string, source: 'nested'|'manual' }>
 * }>} 受保护条目详情
 */
export async function resolveProtectedEntriesWithDetails(target, options = {}) {
  const manualEntries = parsePreserveSubDirs(target.preserveSubDirs);
  let targets = [];
  try {
    targets = await listPhysicalServerTargets({ serverId: target.serverId });
  } catch (error) {
    if (typeof options.log === 'function') {
      options.log('warn', `查询物理服务器部署目标失败，降级使用逻辑服务器目标：${error.message || error}`, 'upload');
    } else {
      console.warn(`[Deploy] 查询物理服务器部署目标失败，降级使用逻辑服务器目标：${error.message || error}`);
    }
    targets = await listTargets({ serverId: target.serverId });
  }

  const parentRoot = options.currentRealRoot || target.realDeployRoot || target.deployRoot;

  const nestedEntries = targets
    .filter((item) => Number(item.id) !== Number(target.id))
    .map((item) => {
      const childRoot = options.realRootsByTargetId?.get(item.id) || item.realDeployRoot || item.deployRoot;
      // 真实路径与配置路径双重判定，任一命中嵌套均视为受保护子应用
      return getNestedDeploySubDir(parentRoot, childRoot) || getNestedDeploySubDir(target.deployRoot, item.deployRoot);
    })
    .filter((item) => isValidEntryName(item) && !isReservedDeployEntry(item));

  const uniqueNested = [...new Set(nestedEntries)];
  const uniqueManual = [...new Set(manualEntries.filter((m) => !uniqueNested.includes(m)))];

  const protectedList = [
    ...uniqueNested.map((name) => ({ name, source: 'nested' })),
    ...uniqueManual.map((name) => ({ name, source: 'manual' })),
  ];

  const allProtected = [...new Set([...uniqueNested, ...uniqueManual])].sort();
  return {
    manualEntries: uniqueManual,
    nestedEntries: uniqueNested,
    allProtected,
    protectedList,
  };
}

/**
 * 获取当前部署目标需要保护的顶层子目录。
 * @param {Object} target - 当前部署目标
 * @param {Object} [options={}] - 配置项
 * @returns {Promise<string[]>} 保留子目录列表
 */
export async function resolveProtectedSubDirs(target, options = {}) {
  const details = await resolveProtectedEntriesWithDetails(target, options);
  return details.allProtected;
}

/**
 * 判断目录是否包含源码目录特征
 * @param {string[]} entries - 目录项名称
 * @returns {boolean} 是否源码目录
 */
function hasSourceDirMarkers(entries) {
  return ['package.json', 'src', 'vite.config.ts', 'vite.config.js', 'tsconfig.json'].some((name) => entries.includes(name));
}

/**
 * 判断目录是否像前端静态产物目录
 * @param {string} dirPath - 本地目录
 * @returns {Promise<boolean>} 是否静态产物目录
 */
async function isStaticArtifactDir(dirPath) {
  const stat = await fs.stat(dirPath).catch(() => null);
  if (!stat?.isDirectory()) return false;
  const entries = await fs.readdir(dirPath).catch(() => []);
  if (hasSourceDirMarkers(entries)) return false;
  const hasIndex = entries.includes('index.html');
  const hasStaticAssets = entries.some((name) => ['assets', 'static', 'js', 'css'].includes(name));
  return hasIndex && hasStaticAssets;
}

/**
 * 扫描仓库内的静态产物目录。
 * @param {string} repoDir - 仓库根目录
 * @returns {Promise<string[]>} 仓库相对产物目录列表
 */
async function discoverStaticArtifactDirs(repoDir) {
  const discovered = [];
  const walk = async (dirPath, depth) => {
    if (depth > 4 || discovered.length > 10) return;
    const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (['node_modules', '.git', '.yuyan-deploy'].includes(entry.name)) continue;
      const child = path.join(dirPath, entry.name);
      if (await isStaticArtifactDir(child)) {
        discovered.push(path.relative(repoDir, child) || '.');
        continue;
      }
      await walk(child, depth + 1);
    }
  };
  await walk(repoDir, 1);
  return [...new Set(discovered)];
}

/**
 * 自动识别构建产物目录
 * @param {string} repoDir - 仓库根目录
 * @param {string} artifactDir - 用户配置的产物目录
 * @returns {Promise<{artifactPath: string, artifactDir: string}>} 产物目录信息
 */
async function resolveArtifactPath(repoDir, artifactDir) {
  const configured = normalizeArtifactDir(artifactDir);
  const shouldAutoResolve = !configured || configured.toLowerCase() === 'auto';
  const candidates = [];
  if (shouldAutoResolve) {
    candidates.push('dist', 'packages/dist', 'build', 'packages/build');
  } else {
    candidates.push(configured);
  }

  for (const candidate of candidates) {
    const artifactPath = path.resolve(repoDir, candidate);
    if (await isStaticArtifactDir(artifactPath)) {
      return { artifactPath, artifactDir: candidate };
    }
  }

  if (!shouldAutoResolve) {
    const discovered = await discoverStaticArtifactDirs(repoDir);
    const suggestion = discovered.length
      ? `已自动发现合法产物目录：${discovered.join('、')}。建议将产物目录改为 ${discovered[0]}，或留空让系统自动识别。`
      : '本次构建后未自动发现合法静态产物目录。请确认构建命令已输出 index.html 和 assets/js/css/static。';
    throw new Error(`配置的产物目录 ${configured} 不存在或不是合法静态产物目录。${suggestion}`);
  }

  const discovered = await discoverStaticArtifactDirs(repoDir);

  if (discovered.length) {
    const artifactDir = discovered[0];
    return { artifactPath: path.resolve(repoDir, artifactDir), artifactDir };
  }

  throw new Error(`构建产物目录不存在或未找到 index.html/assets。已检查：${[...new Set(candidates)].join('、')}`);
}

/**
 * 生成 tar 打包排除参数。
 * @param {string[]} protectedSubDirs - 保留的顶层子目录
 * @param {string[]} deferredRootFileNames - 需要延后发布的根目录文件名
 * @returns {string} tar 排除参数
 */
export function buildLocalTarExcludeArgs(protectedSubDirs = [], deferredRootFileNames = []) {
  return [
    ...protectedSubDirs.flatMap((name) => [`./${name}`, `./${name}/*`]),
    ...deferredRootFileNames.map((name) => `./${name}`),
  ]
    .map((pattern) => `--exclude=${shellQuote(pattern)}`)
    .join(' ');
}

/**
 * 收集可上传产物文件相对路径。
 * @param {string} localDir - 本地产物目录
 * @param {string[]} protectedSubDirs - 需要跳过的顶层目录
 * @returns {Promise<string[]>} 相对文件路径列表
 */
async function collectUploadableArtifactFiles(localDir, protectedSubDirs = []) {
  const excluded = new Set((protectedSubDirs || []).map((name) => String(name || '').trim()).filter(Boolean));
  const files = [];

  /**
   * 递归统计目录文件。
   * @param {string} currentDir - 当前目录
   * @param {boolean} rootLevel - 是否产物根目录
   */
  const walk = async (currentDir, rootLevel) => {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (rootLevel && excluded.has(entry.name)) continue;
      const entryPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath, false);
        continue;
      }
      if (entry.isFile()) {
        files.push(path.relative(localDir, entryPath).replace(/\\/g, '/'));
      }
    }
  };

  await walk(localDir, true);
  return files.sort((a, b) => a.localeCompare(b));
}

/** 识别远端 tar 不支持扩展选项（如 --no-same-owner / --no-overwrite-dir）的错误匹配正则 */
const UNSUPPORTED_TAR_OPTION_RE = /no-same-owner|no-overwrite-dir|unrecognized option|unknown option|illegal option|invalid option/i;

/**
 * 扫描本地产物目录，收集与 uploadDirectory 完全一致的目录、归档文件与延后发布根文件集合。
 * 仅包含普通目录与普通文件（不含符号链接、socket 等），跳过顶层受保护目录。
 * @param {string} localDir - 本地产物目录
 * @param {Object} [options={}] - 扫描选项
 * @param {string[]} [options.excludeTopLevelNames=[]] - 跳过上传的顶层目录或文件名
 * @param {string[]} [options.deferRootFileNames=[]] - 延后发布的根目录文件名
 * @param {boolean} [options.rejectNewlineNames=true] - 是否在发现含换行/回车字符的路径时直接报错中止
 * @returns {Promise<{
 *   directories: string[],
 *   archiveFiles: string[],
 *   deferredFiles: string[],
 *   fileCount: number,
 *   totalBytes: number,
 * }>} 产物扫描结果
 */
export async function scanUploadableArtifact(localDir, options = {}) {
  const excludeTopLevelNames = new Set(
    (options.excludeTopLevelNames || []).map((name) => String(name || '').trim()).filter(Boolean)
  );
  const deferRootList = [...new Set(
    (options.deferRootFileNames || []).map((name) => String(name || '').trim()).filter(Boolean)
  )];
  const deferRootSet = new Set(deferRootList);
  const rejectNewlineNames = options.rejectNewlineNames !== false;

  const directories = [];
  const archiveFiles = [];
  const deferredFound = new Set();
  let totalBytes = 0;

  /**
   * 校验相对路径不含换行或回车符。
   * @param {string} name - 当前条目名
   * @param {string} relPath - 相对 POSIX 路径
   */
  const assertSafeEntryName = (name, relPath) => {
    if (rejectNewlineNames && /[\r\n]/.test(name)) {
      throw new Error(`产物文件名包含不支持的换行符或回车符，已中止打包上传：${JSON.stringify(relPath)}`);
    }
  };

  /**
   * 递归扫描产物目录（不跟随符号链接）。
   * @param {string} currentDir - 当前目录
   * @param {boolean} rootLevel - 是否产物根目录
   * @param {string[]} [parentParts=[]] - 原始父级路径段（保留真实文件名中的反斜杠等字符）
   */
  const walk = async (currentDir, rootLevel, parentParts = []) => {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (rootLevel && excludeTopLevelNames.has(entry.name)) continue;
      const entryPath = path.join(currentDir, entry.name);
      const entryParts = [...parentParts, entry.name];
      const relPath = entryParts.join('/');
      if (entry.isDirectory()) {
        assertSafeEntryName(entry.name, relPath);
        directories.push(relPath);
        await walk(entryPath, false, entryParts);
        continue;
      }
      if (!entry.isFile()) continue;
      assertSafeEntryName(entry.name, relPath);
      const stat = await fs.lstat(entryPath);
      if (!stat.isFile()) continue;
      totalBytes += stat.size;
      if (rootLevel && deferRootSet.has(entry.name)) {
        deferredFound.add(entry.name);
      } else {
        archiveFiles.push(relPath);
      }
    }
  };

  await walk(localDir, true);

  directories.sort((a, b) => a.localeCompare(b));
  archiveFiles.sort((a, b) => a.localeCompare(b));
  const deferredFiles = deferRootList.filter((name) => deferredFound.has(name));

  return {
    directories,
    archiveFiles,
    deferredFiles,
    fileCount: archiveFiles.length + deferredFiles.length,
    totalBytes,
  };
}

/**
 * 创建本地产物压缩包（sudo 兼容路径，保留原有 exclude 参数方式）。
 * @param {string} artifactPath - 本地产物目录
 * @param {string} archivePath - 压缩包路径
 * @param {string[]} protectedSubDirs - 需要跳过的顶层目录
 * @param {AbortSignal} signal - 停止信号
 * @param {string[]} deferredRootFileNames - 需要延后发布的根目录文件名
 * @returns {Promise<void>}
 */
async function createArtifactArchive(artifactPath, archivePath, protectedSubDirs = [], signal, deferredRootFileNames = []) {
  await fs.rm(archivePath, { force: true }).catch(() => {});
  const excludeArgs = buildLocalTarExcludeArgs(protectedSubDirs, deferredRootFileNames);
  await runLocalCommand(`tar -czf ${shellQuote(archivePath)} ${excludeArgs} -C ${shellQuote(artifactPath)} .`, {
    label: '本地打包发布产物',
    signal,
    env: { COPYFILE_DISABLE: '1' },
  });
}

/** 本地暂存打包命令行最大允许字符长度（超过则抛 ARCHIVE_ARGS_TOO_LARGE 触发逐文件回退） */
const ARCHIVE_COMMAND_MAX_LENGTH = 200000;

/**
 * 将待归档产物文件硬链接（跨文件系统或不支持硬链接时降级复制）至干净的本地暂存目录，
 * 避免依赖 tar 的 -T / --exclude / --null 等可选特性。
 * @param {string} artifactPath - 本地产物源目录
 * @param {string} stagingDir - 本地暂存目录（调用前会先清理再重建）
 * @param {string[]} archiveFiles - 待打包的相对文件路径列表（来自 scanUploadableArtifact）
 * @param {Object} [options={}] - 选项
 * @param {AbortSignal} [options.signal] - 停止信号
 * @param {(src: string, dest: string) => Promise<void>} [options.linkFile] - 硬链接实现（可注入用于测试，默认 fs.link）
 * @param {(level: string, message: string, stage?: string) => void} [options.log] - 日志函数
 * @returns {Promise<{ linked: number, copied: number, topLevelNames: string[] }>} 暂存统计与顶层条目名
 */
export async function stageArtifactForArchive(artifactPath, stagingDir, archiveFiles, options = {}) {
  const signal = options.signal;
  const linkFile = typeof options.linkFile === 'function' ? options.linkFile : fs.link;
  const log = options.log;

  throwIfDeployStopped(signal);

  const resolvedArtifactPath = path.resolve(artifactPath);
  const resolvedStagingDir = path.resolve(stagingDir);
  const artifactPrefix = resolvedArtifactPath.endsWith(path.sep)
    ? resolvedArtifactPath
    : `${resolvedArtifactPath}${path.sep}`;
  const stagingPrefix = resolvedStagingDir.endsWith(path.sep)
    ? resolvedStagingDir
    : `${resolvedStagingDir}${path.sep}`;

  if (resolvedArtifactPath === resolvedStagingDir || resolvedArtifactPath.startsWith(stagingPrefix)) {
    throw new Error(`暂存目录不能与产物目录重合或包含产物目录：${stagingDir}`);
  }

  await fs.rm(resolvedStagingDir, { recursive: true, force: true });
  await fs.mkdir(resolvedStagingDir, { recursive: true, mode: 0o755 });

  const verifiedSrcDirs = new Set();
  const createdDirKeys = new Set();
  const dirsToChmod = [];
  const topLevelSet = new Set();
  let linked = 0;
  let copied = 0;

  /**
   * 构造源文件缺失错误（ENOENT）。
   * @param {string} relPath - 相对文件路径
   * @param {unknown} cause - 原始错误
   * @returns {Error} 带中文说明与 ENOENT 错误码的错误对象
   */
  const createMissingSourceError = (relPath, cause) => {
    const err = new Error(`打包暂存失败，源文件不存在或已被删除：${relPath}`, { cause });
    err.code = 'ENOENT';
    return err;
  };

  for (const relPath of archiveFiles || []) {
    throwIfDeployStopped(signal);

    const normalizedRel = String(relPath ?? '').replace(/^\.\//, '');
    const segments = normalizedRel.split('/');
    if (!normalizedRel || segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('\0'))) {
      throw new Error(`打包暂存失败，包含非法相对路径：${JSON.stringify(relPath)}`);
    }

    const srcPath = path.resolve(resolvedArtifactPath, ...segments);
    const destPath = path.resolve(resolvedStagingDir, ...segments);
    if (!srcPath.startsWith(artifactPrefix) || !destPath.startsWith(stagingPrefix)) {
      throw new Error(`打包暂存失败，路径超出目录范围：${JSON.stringify(relPath)}`);
    }

    // 校验源路径各级父目录均为真实目录（防止目录软链绕过进入暂存区）
    if (segments.length > 1) {
      const parentSegments = segments.slice(0, -1);
      let curSrc = resolvedArtifactPath;
      let curKey = '';
      let parentValid = true;
      for (const seg of parentSegments) {
        curSrc = path.join(curSrc, seg);
        curKey = curKey ? `${curKey}/${seg}` : seg;
        if (verifiedSrcDirs.has(curKey)) continue;
        let dirStat;
        try {
          dirStat = await fs.lstat(curSrc);
        } catch (error) {
          if (error?.code === 'ENOENT') {
            throw createMissingSourceError(normalizedRel, error);
          }
          throw error;
        }
        if (!dirStat.isDirectory()) {
          parentValid = false;
          break;
        }
        verifiedSrcDirs.add(curKey);
      }
      if (!parentValid) continue;
    }

    let srcStat;
    try {
      srcStat = await fs.lstat(srcPath);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw createMissingSourceError(normalizedRel, error);
      }
      throw error;
    }
    if (!srcStat.isFile()) {
      // 防御性排除符号链接、目录、设备节点等非普通文件，保证暂存区绝不出现符号链接
      continue;
    }

    if (segments.length > 1) {
      const parentSegments = segments.slice(0, -1);
      const parentKey = parentSegments.join('/');
      if (!createdDirKeys.has(parentKey)) {
        await fs.mkdir(path.join(resolvedStagingDir, ...parentSegments), { recursive: true, mode: 0o755 });
        let curDest = resolvedStagingDir;
        let curKey = '';
        for (const seg of parentSegments) {
          curDest = path.join(curDest, seg);
          curKey = curKey ? `${curKey}/${seg}` : seg;
          if (!createdDirKeys.has(curKey)) {
            createdDirKeys.add(curKey);
            dirsToChmod.push(curDest);
          }
        }
      }
    }

    try {
      await linkFile(srcPath, destPath);
      linked += 1;
    } catch (linkError) {
      if (linkError?.code === 'ENOENT') {
        throw createMissingSourceError(normalizedRel, linkError);
      }
      try {
        await fs.copyFile(srcPath, destPath, fs.constants.COPYFILE_EXCL);
      } catch (copyError) {
        if (copyError?.code === 'ENOENT') {
          throw createMissingSourceError(normalizedRel, copyError);
        }
        throw copyError;
      }
      await fs.utimes(destPath, srcStat.atime, srcStat.mtime).catch(() => {});
      copied += 1;
    }

    topLevelSet.add(segments[0]);
  }

  // 显式将暂存根目录及全部子目录权限设为 0755，避免受进程 umask 影响导致归档目录带 0700 等受限权限
  await fs.chmod(resolvedStagingDir, 0o755);
  for (const dirPath of dirsToChmod) {
    throwIfDeployStopped(signal);
    await fs.chmod(dirPath, 0o755);
  }

  const topLevelNames = [...topLevelSet].sort((a, b) => a.localeCompare(b));
  if (copied > 0) {
    log?.('info', `暂存区无法硬链接（跨文件系统等），${copied} 个文件已复制`, 'upload');
  }

  return { linked, copied, topLevelNames };
}

/**
 * 生成基于暂存目录与顶层条目名的本地 tar 打包命令（仅使用全平台通用短选项 -czf 与 -C）。
 * 严禁打包 `.`（会包含根 `./` 目录条目，远端解压时可能篡改部署根目录权限）。
 * @param {string} stagingDir - 暂存目录路径
 * @param {string} archivePath - 压缩包输出路径
 * @param {string[]} topLevelNames - 暂存根下的顶层条目名列表
 * @returns {string} tar 打包命令
 */
export function buildCreateArtifactArchiveFromStagingCommand(stagingDir, archivePath, topLevelNames) {
  if (!Array.isArray(topLevelNames) || topLevelNames.length === 0) {
    throw new Error('暂存目录顶层条目为空，无法生成本地打包命令');
  }

  const entryArgs = topLevelNames.map((rawName) => {
    const name = String(rawName ?? '');
    if (!name || name === '.' || name === '..' || name.includes('/') || /[\0\r\n]/.test(name)) {
      throw new Error(`打包顶层条目名非法：${JSON.stringify(rawName)}`);
    }
    return shellQuote(`./${name}`);
  });

  const command = `tar -czf ${shellQuote(archivePath)} -C ${shellQuote(stagingDir)} ${entryArgs.join(' ')}`;
  if (command.length > ARCHIVE_COMMAND_MAX_LENGTH) {
    const error = new Error(
      `本地打包命令长度（${command.length} 字符）超过上限 ${ARCHIVE_COMMAND_MAX_LENGTH}，将回退逐文件上传`
    );
    error.code = 'ARCHIVE_ARGS_TOO_LARGE';
    throw error;
  }
  return command;
}

/**
 * 在远端部署目录下创建根目录及全部相对子目录（用于空产物或仅含延后根文件场景，不触发打包与文件上传）。
 * @param {Object} conn - SSH 连接
 * @param {string} remoteDir - 远程部署根目录
 * @param {string[]} [directories=[]] - 相对目录列表
 * @param {{ useSudo?: boolean, signal?: AbortSignal }} [options={}] - 选项
 * @returns {Promise<void>}
 */
async function createRemoteDirectories(conn, remoteDir, directories = [], options = {}) {
  const { useSudo = false, signal } = options;
  if (!directories.length) {
    await execSsh(conn, buildRemoteShellCommand('mkdir -p -- "$1"', [remoteDir], useSudo), {
      label: '创建远程部署目录',
      signal,
    });
    return;
  }

  const batchSize = 200;
  for (let offset = 0; offset < directories.length; offset += batchSize) {
    const batch = directories.slice(offset, offset + batchSize).map((dir) => `./${dir}`);
    const script = [
      'set -eu',
      'root="$1"',
      'shift',
      'mkdir -p -- "$root"',
      'cd -- "$root"',
      'mkdir -p -- "$@"',
    ].join('\n');
    await execSsh(conn, buildRemoteShellCommand(script, [remoteDir, ...batch], useSudo), {
      label: '创建远程产物目录结构',
      signal,
    });
  }
}

/**
 * 构建非 sudo 远程解压、建目录、设权限与自动清理临时文件的 POSIX Shell 脚本。
 * tar 扩展选项降级在脚本内部完成，确保 trap 在退出清理前就能直接重试，无需二次 SSH。
 * @returns {string} POSIX Shell 脚本
 */
function buildNonSudoRemoteExtractScript() {
  return [
    'set -eu',
    'root="$1"',
    'archive="$2"',
    'dir_list="$3"',
    'file_list="$4"',
    'cleanup() {',
    '  [ -n "$archive" ] && rm -f -- "$archive" 2>/dev/null || true',
    '  [ -n "$dir_list" ] && rm -f -- "$dir_list" 2>/dev/null || true',
    '  [ -n "$file_list" ] && rm -f -- "$file_list" 2>/dev/null || true',
    '}',
    'trap cleanup EXIT HUP INT TERM',
    'mkdir -p -- "$root"',
    'if [ -n "$dir_list" ] && [ -s "$dir_list" ]; then',
    '  (cd -- "$root" && xargs -0 mkdir -p -- < "$dir_list")',
    'fi',
    'if [ -n "$archive" ]; then',
    '  if ! tar_err=$(tar --no-same-owner --no-overwrite-dir -m -xzf "$archive" -C "$root" 2>&1); then',
    '    lower_err=$(printf \'%s\' "$tar_err" | tr \'A-Z\' \'a-z\')',
    '    case "$lower_err" in',
    '      *no-same-owner*|*no-overwrite-dir*|*unrecognized\\ option*|*unknown\\ option*|*illegal\\ option*|*invalid\\ option*|*busybox*)',
    '        printf \'%s\\n\' "__YUYAN_TAR_FALLBACK__:$tar_err" >&2',
    '        if ! tar_err2=$(tar -m -xzf "$archive" -C "$root" 2>&1); then',
    '          lower_err2=$(printf \'%s\' "$tar_err2" | tr \'A-Z\' \'a-z\')',
    '          case "$lower_err2" in',
    '            *unrecognized\\ option*|*unknown\\ option*|*illegal\\ option*|*invalid\\ option*|*busybox*)',
    '              printf \'%s\\n\' "__YUYAN_TAR_FALLBACK_PLAIN__:$tar_err2" >&2',
    '              tar -xzf "$archive" -C "$root"',
    '              ;;',
    '            *)',
    '              printf \'%s\\n\' "$tar_err2" >&2',
    '              exit 1',
    '              ;;',
    '          esac',
    '        fi',
    '        ;;',
    '      *)',
    '        printf \'%s\\n\' "$tar_err" >&2',
    '        exit 1',
    '        ;;',
    '    esac',
    '  fi',
    'fi',
    'if [ -n "$file_list" ] && [ -s "$file_list" ]; then',
    '  (cd -- "$root" && xargs -0 chmod =rw -- < "$file_list")',
    'fi',
  ].join('\n');
}

/**
 * 解压远程产物压缩包（支持 sudo 与非 sudo 两种模式）。
 * @param {Object} conn - SSH 连接
 * @param {string} remoteArchivePath - 远程压缩包路径
 * @param {string} remoteDir - 远程部署目录
 * @param {Object} [options={}] - 解压选项
 * @param {boolean} [options.useSudo=false] - 是否使用 sudo 解压
 * @param {string} [options.remoteDirListPath=''] - 远程 NUL 分隔目录清单路径（非 sudo 使用）
 * @param {string} [options.remoteFileListPath=''] - 远程 NUL 分隔文件清单路径（非 sudo 使用）
 * @param {AbortSignal} [options.signal] - 停止信号
 * @param {(level: string, message: string, stage?: string) => void} [options.log] - 日志函数
 * @returns {Promise<void>}
 */
export async function extractRemoteArchive(conn, remoteArchivePath, remoteDir, options = {}) {
  const {
    useSudo = false,
    remoteDirListPath = '',
    remoteFileListPath = '',
    signal,
    log,
  } = options;

  if (useSudo) {
    const primary = await execSsh(conn, `sudo -n tar --no-same-owner -xzf ${shellQuote(remoteArchivePath)} -C ${shellQuote(remoteDir)}`, {
      allowFailure: true,
      label: '远端解压发布产物',
      signal,
    });
    if (primary.code === 0) return;

    const primaryOutput = `${primary.stderr || ''}${primary.stdout || ''}`;
    if (UNSUPPORTED_TAR_OPTION_RE.test(primaryOutput)) {
      log?.('warn', '远端 tar 不支持 --no-same-owner，已降级选项重试解压', 'upload');
      const fallback = await execSsh(conn, `sudo -n tar -xzf ${shellQuote(remoteArchivePath)} -C ${shellQuote(remoteDir)}`, {
        allowFailure: true,
        label: '远端解压发布产物',
        signal,
      });
      if (fallback.code === 0) return;
      throw new Error(`远端解压发布产物执行失败，退出码 ${fallback.code}\n${fallback.stderr || fallback.stdout}`);
    }

    throw new Error(`远端解压发布产物执行失败，退出码 ${primary.code}\n${primary.stderr || primary.stdout}`);
  }

  const primaryCmd = buildRemoteShellCommand(
    buildNonSudoRemoteExtractScript(),
    [remoteDir, remoteArchivePath, remoteDirListPath, remoteFileListPath],
    false
  );
  const primary = await execSsh(conn, primaryCmd, {
    allowFailure: true,
    label: '解压发布产物',
    signal,
  });
  const primaryOutput = `${primary.stderr || ''}${primary.stdout || ''}`;

  if (primary.code === 0) {
    if (primaryOutput.includes('__YUYAN_TAR_FALLBACK__')) {
      log?.('warn', '远端 tar 不支持 --no-same-owner / --no-overwrite-dir 等扩展选项，已自动降级参数完成解压', 'upload');
    }
    return;
  }

  throw new Error(`解压发布产物执行失败，退出码 ${primary.code}\n${primary.stderr || primary.stdout}`);
}

/**
 * 通过「本地打包 → 单文件上传 → 远端解压」方式上传前端产物（支持 sudo 与非 sudo 模式）。
 * @param {Object} conn - SSH 连接
 * @param {string} artifactPath - 本地产物目录
 * @param {string} remoteDir - 远程部署目录
 * @param {Object} [options={}] - 上传选项
 * @param {boolean} [options.useSudo=false] - 是否使用 sudo tar 与 sudo cp
 * @param {string} [options.archivePath] - 本地压缩包临时路径（缺省时自动生成在系统临时目录）
 * @param {string} [options.releaseName] - 发布版本名
 * @param {string[]} [options.protectedSubDirs=[]] - 需要跳过的顶层目录
 * @param {AbortSignal} [options.signal] - 停止信号
 * @param {(level: string, message: string, stage?: string) => void} [options.log] - 日志函数
 * @param {string[]} [options.deferRootFileNames=[]] - 需要延后发布的根目录文件名
 * @returns {Promise<{ fileCount: number, totalBytes: number, archiveBytes: number }>} 上传统计结果
 */
export async function uploadDirectoryAsArchive(conn, artifactPath, remoteDir, options = {}) {
  const useSudo = Boolean(options.useSudo);
  const protectedSubDirs = options.protectedSubDirs || [];
  const deferRootFileNames = options.deferRootFileNames || [];
  const releaseName = options.releaseName || createReleaseName();
  const token = crypto.randomBytes(6).toString('hex');
  const archivePath = options.archivePath || path.join(os.tmpdir(), `yuyan-deploy-${releaseName}-${token}.tar.gz`);
  const localDirListPath = `${archivePath}.dirs.nul`;
  const localFileListPath = `${archivePath}.files.nul`;
  const localStagingDir = `${archivePath}.stage`;
  const remoteTmpPrefix = `/tmp/yuyan-deploy-${releaseName}-${token}`;
  const remoteArchivePath = `${remoteTmpPrefix}.tar.gz`;
  const remoteDirListPath = `${remoteTmpPrefix}-dirs.nul`;
  const remoteFileListPath = `${remoteTmpPrefix}-files.nul`;
  const remoteTmpPaths = [];
  const localTmpPaths = [archivePath, localDirListPath, localFileListPath];
  const localTmpDirs = [localStagingDir];

  if (options.signal?.aborted) {
    throw createDeployStoppedError(options.signal);
  }

  const scan = await scanUploadableArtifact(artifactPath, {
    excludeTopLevelNames: protectedSubDirs,
    deferRootFileNames,
    rejectNewlineNames: !useSudo,
  });

  if (options.signal?.aborted) {
    throw createDeployStoppedError(options.signal);
  }

  // 空产物或仅含延后根文件：跳过打包与压缩包上传，仅创建目录并照常发布 deferRoot 文件
  if (scan.archiveFiles.length === 0) {
    try {
      await createRemoteDirectories(conn, remoteDir, scan.directories, {
        useSudo,
        signal: options.signal,
      });
      for (const fileName of scan.deferredFiles) {
        const localEntryPath = path.join(artifactPath, fileName);
        if (useSudo) {
          const remoteTempPath = `${remoteTmpPrefix}-entry-${path.basename(fileName)}`;
          remoteTmpPaths.push(remoteTempPath);
          await uploadFile(conn, localEntryPath, remoteTempPath, {
            signal: options.signal,
            ensureDir: false,
            label: `上传入口临时文件 ${fileName}`,
          });
          await execSsh(conn, `sudo -n cp ${shellQuote(remoteTempPath)} ${shellQuote(path.posix.join(remoteDir, fileName))}`, {
            label: `发布入口文件 ${fileName}`,
            signal: options.signal,
          });
        } else {
          await uploadFile(conn, localEntryPath, path.posix.join(remoteDir, fileName), {
            signal: options.signal,
            ensureDir: false,
            label: `发布入口文件 ${fileName}`,
          });
        }
        options.log?.('info', `已最后发布入口文件：${fileName}`, 'upload');
      }
      return {
        fileCount: scan.fileCount,
        totalBytes: scan.totalBytes,
        archiveBytes: 0,
      };
    } finally {
      if (remoteTmpPaths.length) {
        await execSsh(conn, `rm -f -- ${remoteTmpPaths.map((filePath) => shellQuote(filePath)).join(' ')}`, {
          allowFailure: true,
          label: '清理远程临时部署文件',
        }).catch(() => {});
      }
    }
  }

  let archiveBytes = 0;

  try {
    if (useSudo) {
      try {
        await createArtifactArchive(artifactPath, archivePath, protectedSubDirs, options.signal, deferRootFileNames);
      } catch (error) {
        if (isUploadNonFallbackError(error, options.signal)) throw error;
        const msg = String(error?.message || error || '');
        if (msg.includes('本地打包')) throw error;
        throw new Error(`本地打包发布产物失败：${msg}`, { cause: error });
      }
      archiveBytes = (await fs.stat(archivePath).catch(() => null))?.size || 0;
      options.log?.('info', `已打包发布产物：${scan.fileCount} 个文件`, 'upload');

      remoteTmpPaths.push(remoteArchivePath);
      await uploadFile(conn, archivePath, remoteArchivePath, {
        signal: options.signal,
        ensureDir: false,
        label: '上传产物压缩包',
      });
      options.log?.('info', `产物包已上传到临时目录：${remoteArchivePath}`, 'upload');

      try {
        await extractRemoteArchive(conn, remoteArchivePath, remoteDir, {
          useSudo: true,
          signal: options.signal,
          log: options.log,
        });
      } catch (error) {
        if (isUploadNonFallbackError(error, options.signal)) throw error;
        const msg = String(error?.message || error || '');
        if (msg.includes('远端解压')) throw error;
        throw new Error(`远端解压发布产物失败：${msg}`, { cause: error });
      }

      for (const fileName of deferRootFileNames) {
        const localEntryPath = path.join(artifactPath, fileName);
        const entryStat = await fs.stat(localEntryPath).catch(() => null);
        if (!entryStat?.isFile()) continue;
        const remoteTempPath = `${remoteTmpPrefix}-entry-${path.basename(fileName)}`;
        remoteTmpPaths.push(remoteTempPath);
        await uploadFile(conn, localEntryPath, remoteTempPath, {
          signal: options.signal,
          ensureDir: false,
          label: `上传入口临时文件 ${fileName}`,
        });
        await execSsh(conn, `sudo -n cp ${shellQuote(remoteTempPath)} ${shellQuote(path.posix.join(remoteDir, fileName))}`, {
          label: `发布入口文件 ${fileName}`,
          signal: options.signal,
        });
        options.log?.('info', `已最后发布入口文件：${fileName}`, 'upload');
      }
    } else {
      // 远端 chmod 使用的 NUL 分隔文件清单（xargs -0）保持不变
      const fileListPayload = `${scan.archiveFiles.map((file) => `./${file}`).join('\0')}\0`;
      await fs.writeFile(localFileListPath, fileListPayload);

      let activeRemoteDirListPath = '';
      if (scan.directories.length > 0) {
        const dirListPayload = `${scan.directories.map((dir) => `./${dir}`).join('\0')}\0`;
        await fs.writeFile(localDirListPath, dirListPayload);
        activeRemoteDirListPath = remoteDirListPath;
      }

      const staged = await stageArtifactForArchive(artifactPath, localStagingDir, scan.archiveFiles, {
        signal: options.signal,
        log: options.log,
      });
      await fs.rm(archivePath, { force: true }).catch(() => {});
      const tarCommand = buildCreateArtifactArchiveFromStagingCommand(
        localStagingDir,
        archivePath,
        staged.topLevelNames
      );
      await runLocalCommand(tarCommand, {
        label: '本地打包发布产物',
        signal: options.signal,
        env: { COPYFILE_DISABLE: '1' },
      });
      archiveBytes = (await fs.stat(archivePath).catch(() => null))?.size || 0;
      options.log?.('info', `已打包发布产物：${scan.fileCount} 个文件`, 'upload');

      remoteTmpPaths.push(remoteArchivePath);
      await uploadFile(conn, archivePath, remoteArchivePath, {
        signal: options.signal,
        ensureDir: false,
        label: '上传产物压缩包',
      });
      options.log?.('info', `产物包已上传到临时目录：${remoteArchivePath}`, 'upload');

      remoteTmpPaths.push(remoteFileListPath);
      await uploadFile(conn, localFileListPath, remoteFileListPath, {
        signal: options.signal,
        ensureDir: false,
        label: '上传产物文件清单',
      });

      if (activeRemoteDirListPath) {
        remoteTmpPaths.push(activeRemoteDirListPath);
        await uploadFile(conn, localDirListPath, activeRemoteDirListPath, {
          signal: options.signal,
          ensureDir: false,
          label: '上传产物目录清单',
        });
      }

      await extractRemoteArchive(conn, remoteArchivePath, remoteDir, {
        useSudo: false,
        remoteDirListPath: activeRemoteDirListPath,
        remoteFileListPath,
        signal: options.signal,
        log: options.log,
      });

      for (const fileName of scan.deferredFiles) {
        const localEntryPath = path.join(artifactPath, fileName);
        await uploadFile(conn, localEntryPath, path.posix.join(remoteDir, fileName), {
          signal: options.signal,
          ensureDir: false,
          label: `发布入口文件 ${fileName}`,
        });
        options.log?.('info', `已最后发布入口文件：${fileName}`, 'upload');
      }
    }

    return {
      fileCount: scan.fileCount,
      totalBytes: scan.totalBytes,
      archiveBytes,
    };
  } finally {
    await Promise.all([
      ...localTmpPaths.map((filePath) => fs.rm(filePath, { force: true }).catch(() => {})),
      ...localTmpDirs.map((dirPath) => fs.rm(dirPath, { recursive: true, force: true }).catch(() => {})),
    ]);
    if (remoteTmpPaths.length) {
      await execSsh(conn, `rm -f -- ${remoteTmpPaths.map((filePath) => shellQuote(filePath)).join(' ')}`, {
        allowFailure: true,
        label: '清理远程临时部署文件',
      }).catch(() => {});
    }
  }
}

/**
 * 判断上传阶段异常是否属于停止、取消或租约丢失（必须原样抛出，不得触发逐文件回退）。
 * @param {unknown} error - 捕获到的异常
 * @param {AbortSignal} [signal] - 发布停止信号
 * @returns {boolean} 是否禁止回退
 */
function isUploadNonFallbackError(error, signal) {
  if (signal?.aborted) return true;
  if (isDeployStoppedError(error)) return true;
  const code = error?.code;
  return error?.name === 'AbortError'
    || code === 'ERR_CANCELED'
    || code === 'deploy_lease_lost'
    || code === 'DEPLOY_STOPPED';
}

/**
 * 格式化打包上传失败后的回退原因摘要（保留首段含 tar stderr，并截断至合理长度）。
 * @param {unknown} error - 打包上传异常
 * @param {number} [maxLength=600] - 最大长度
 * @returns {string} 精简原因文本
 */
function formatArchiveFallbackReason(error, maxLength = 600) {
  const raw = stripAnsi(String(error?.message || error || '未知错误'))
    .replace(/\r\n/g, '\n')
    .trim();
  if (!raw) return '未知错误';
  return raw.length > maxLength ? `${raw.slice(0, maxLength).trimEnd()}…` : raw;
}

/**
 * 通过 SFTP 逐文件上传前端产物（远端缺少 tar 或打包上传失败时的统一回退实现）。
 * 保持排除受保护顶层目录、延后发布入口文件（如 index.html）的原有语义。
 * @param {Object} conn - SSH 连接
 * @param {string} artifactPath - 本地产物目录
 * @param {string} remoteDir - 远程部署目录
 * @param {Object} [options={}] - 上传选项
 * @param {string[]} [options.protectedSubDirs=[]] - 受保护的顶层目录
 * @param {string[]} [options.deferRootFileNames=['index.html']] - 延后发布的根目录文件名
 * @param {AbortSignal} [options.signal] - 停止信号
 * @param {(level: string, message: string, stage?: string) => void} [options.log] - 日志回调
 * @returns {Promise<{ fileCount: number, totalBytes: number, archiveBytes: number, mode: 'sftpFallback' }>} 上传结果
 */
async function uploadFrontendArtifactViaSftpFallback(conn, artifactPath, remoteDir, options = {}) {
  const {
    protectedSubDirs = [],
    deferRootFileNames = ['index.html'],
    signal,
    log,
  } = options;
  let uploaded = 0;
  let totalBytes = 0;
  await uploadDirectory(
    conn,
    artifactPath,
    remoteDir,
    ({ remotePath, size }) => {
      uploaded += 1;
      if (Number.isFinite(size) && size >= 0) totalBytes += size;
      if (uploaded <= 5 || uploaded % 30 === 0) {
        log?.('info', `已上传：${remotePath}`, 'upload');
      }
    },
    {
      excludeTopLevelNames: protectedSubDirs,
      deferRootFileNames,
      signal,
    }
  );
  return {
    fileCount: uploaded,
    totalBytes,
    archiveBytes: 0,
    mode: 'sftpFallback',
  };
}

/**
 * 探测远端服务器是否可执行 tar（非取消/租约异常时不抛错）。
 * @param {Object} conn - SSH 连接
 * @param {{ useSudo?: boolean, signal?: AbortSignal }} [options={}] - 探测选项
 * @returns {Promise<{ available: boolean, output: string }>} 探测结果
 */
export async function probeRemoteTarAvailable(conn, options = {}) {
  const { useSudo = false, signal } = options;
  const cmd = useSudo
    ? 'command -v tar >/dev/null 2>&1 && sudo -n tar --help >/dev/null 2>&1'
    : 'command -v tar >/dev/null 2>&1';
  try {
    const result = await execSsh(conn, cmd, {
      allowFailure: true,
      label: '校验远程 tar',
      signal,
    });
    const output = `${result.stderr || ''}${result.stdout || ''}`.trim();
    return { available: result.code === 0, output };
  } catch (error) {
    if (isUploadNonFallbackError(error, signal)) {
      throw error;
    }
    return { available: false, output: error?.message || String(error) };
  }
}

/**
 * 统一调度前端产物上传：sudoTar 走 sudo 打包上传；sftp（用户可写）优先走非 sudo 打包上传，
 * 远端无 tar 或打包上传环节发生非停止/取消/租约异常时自动回退逐文件上传。
 * @param {Object} conn - SSH 连接
 * @param {string} artifactPath - 本地产物目录
 * @param {string} remoteDir - 远程部署目录
 * @param {Object} [options={}] - 上传选项
 * @param {'sftp'|'sudoTar'} [options.uploadMode='sftp'] - 部署目录访问模式
 * @param {string} [options.archivePath] - 本地压缩包临时路径
 * @param {string} [options.releaseName] - 发布版本名
 * @param {string[]} [options.protectedSubDirs=[]] - 受保护的顶层目录
 * @param {string[]} [options.deferRootFileNames=['index.html']] - 延后发布的根目录文件名
 * @param {AbortSignal} [options.signal] - 停止信号
 * @param {(level: string, message: string, stage?: string) => void} [options.log] - 日志回调
 * @returns {Promise<{ fileCount: number, totalBytes: number, archiveBytes: number, mode: 'sudoTar'|'archive'|'sftpFallback' }>} 上传结果
 */
export async function uploadFrontendArtifact(conn, artifactPath, remoteDir, options = {}) {
  const {
    uploadMode = 'sftp',
    archivePath,
    releaseName,
    protectedSubDirs = [],
    deferRootFileNames = ['index.html'],
    signal,
    log,
  } = options;

  if (uploadMode === 'sudoTar') {
    const result = await uploadDirectoryAsArchive(conn, artifactPath, remoteDir, {
      useSudo: true,
      archivePath,
      releaseName,
      protectedSubDirs,
      deferRootFileNames,
      signal,
      log,
    });
    return { ...result, mode: 'sudoTar' };
  }

  const tarProbe = await probeRemoteTarAvailable(conn, { useSudo: false, signal });
  if (tarProbe.available) {
    try {
      const result = await uploadDirectoryAsArchive(conn, artifactPath, remoteDir, {
        useSudo: false,
        archivePath,
        releaseName,
        protectedSubDirs,
        deferRootFileNames,
        signal,
        log,
      });
      return { ...result, mode: 'archive' };
    } catch (archiveError) {
      if (isUploadNonFallbackError(archiveError, signal)) {
        throw archiveError;
      }
      log?.('warn', `打包上传失败，已回退逐文件上传：${formatArchiveFallbackReason(archiveError)}`, 'upload');
      return uploadFrontendArtifactViaSftpFallback(conn, artifactPath, remoteDir, {
        protectedSubDirs,
        deferRootFileNames,
        signal,
        log,
      });
    }
  }

  log?.('warn', '远端缺少 tar，回退逐文件上传', 'upload');
  return uploadFrontendArtifactViaSftpFallback(conn, artifactPath, remoteDir, {
    protectedSubDirs,
    deferRootFileNames,
    signal,
    log,
  });
}

/**
 * 创建本次发布产物清单文件。
 * 强制过滤掉顶层为受保护子目录或系统保留目录的文件，确保不会记录雨燕未发布项。
 * @param {string} workspaceRoot - 发布工作区
 * @param {string} releaseName - 发布版本号
 * @param {string[]} relativeFiles - 本次上传文件相对路径
 * @param {string[]} [protectedSubDirs=[]] - 受保护的顶层子目录
 * @returns {Promise<string>} 本地清单路径
 */
export async function createArtifactManifestFile(workspaceRoot, releaseName, relativeFiles, protectedSubDirs = []) {
  const manifestPath = path.join(workspaceRoot, `artifact-manifest-${releaseName}.txt`);
  const safeFiles = filterManifestRelativeFiles(relativeFiles, protectedSubDirs);
  const content = safeFiles.length ? `${safeFiles.join('\n')}\n` : '';
  await fs.writeFile(manifestPath, content, 'utf8');
  return manifestPath;
}

/**
 * 上传发布产物清单到部署状态目录（优先外置仓 manifests/，降级内嵌 .yuyan-manifests/）。
 * @param {Object} conn - SSH 连接
 * @param {string} manifestPath - 本地清单路径
 * @param {Object} target - 部署目标
 * @param {string} releaseName - 发布版本号
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Object} [options={}] - 扩展选项
 * @param {string} [options.manifestDir=''] - 指定远程清单目录
 * @returns {Promise<string>} 远程清单路径
 */
async function uploadArtifactManifest(conn, manifestPath, target, releaseName, useSudo = false, options = {}) {
  const manifestDir = options.manifestDir || path.posix.join(target.deployRoot, DEPLOY_MANIFEST_DIR_NAME);
  const remoteManifestPath = path.posix.join(manifestDir, `${releaseName}.txt`);
  const currentManifestPath = path.posix.join(manifestDir, DEPLOY_CURRENT_MANIFEST_NAME);
  if (!useSudo) {
    await execSsh(conn, buildRemoteMkdirCommand(manifestDir, false), {
      allowFailure: true,
      label: '确保产物清单目录存在',
    }).catch(() => {});
    await uploadFile(conn, manifestPath, remoteManifestPath);
    await execSsh(conn, `cp -f ${shellQuote(remoteManifestPath)} ${shellQuote(currentManifestPath)}`, {
      allowFailure: true,
      label: '更新当前产物清单指针',
    }).catch(() => {});
    return remoteManifestPath;
  }

  const remoteTempPath = `/tmp/yuyan-deploy-manifest-${releaseName}-${Math.random().toString(16).slice(2)}.txt`;
  await uploadFile(conn, manifestPath, remoteTempPath);
  try {
    await execSsh(
      conn,
      [
        buildRemoteMkdirCommand(manifestDir, true),
        `sudo -n cp ${shellQuote(remoteTempPath)} ${shellQuote(remoteManifestPath)}`,
        `sudo -n chmod 644 ${shellQuote(remoteManifestPath)}`,
        `sudo -n cp ${shellQuote(remoteManifestPath)} ${shellQuote(currentManifestPath)}`,
        `sudo -n chmod 644 ${shellQuote(currentManifestPath)}`,
      ].join(' && '),
      { label: '写入发布产物清单' }
    );
    return remoteManifestPath;
  } finally {
    await execSsh(conn, `rm -f ${shellQuote(remoteTempPath)}`, {
      allowFailure: true,
      label: '清理远程临时产物清单',
    }).catch(() => {});
  }
}

/**
 * 构建按发布清单与现存备份快照清理旧静态资源的远程 shell 命令。
 * 保护白名单包含：最近 keepCount 份清单、当前运行清单 current.txt、以及外置仓与历史内嵌目录中所有现存备份下的 .manifest.txt。
 * 彻底解决「备份存上一版清单、清单比备份早一个版本」以及「外置仓过渡期新旧备份并存」导致的误删 chunk 问题。
 * @param {string} deployRoot - 部署根目录
 * @param {number} keepCount - 清单保留数量
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Object} [options={}] - 外置状态仓目录选项
 * @param {string} [options.manifestDir=''] - 主清单目录（默认 deployRoot/.yuyan-manifests）
 * @param {string} [options.backupRoot=''] - 主备份目录（默认 deployRoot/.yuyan-backups）
 * @param {string} [options.legacyManifestDir=''] - 历史内嵌清单目录
 * @param {string} [options.legacyBackupRoot=''] - 历史内嵌备份目录
 * @returns {string} 远程命令
 */
export function buildPruneRemoteArtifactManifestsCommand(deployRoot, keepCount, useSudo = false, options = {}) {
  const manifestDir = options.manifestDir || path.posix.join(deployRoot, DEPLOY_MANIFEST_DIR_NAME);
  const backupRoot = options.backupRoot || path.posix.join(deployRoot, LEGACY_BACKUP_DIR_NAME);
  const legacyManifestDir = options.legacyManifestDir || path.posix.join(deployRoot, DEPLOY_MANIFEST_DIR_NAME);
  const legacyBackupRoot = options.legacyBackupRoot || path.posix.join(deployRoot, LEGACY_BACKUP_DIR_NAME);
  const script = [
    'set -eu',
    'root="$1"',
    'keep="$2"',
    'manifest_dir="$3"',
    'backup_root="$4"',
    'legacy_manifest_dir="$5"',
    'legacy_backup_root="$6"',
    'if [ ! -d "$manifest_dir" ]; then echo "deleted_files=0 deleted_manifests=0"; exit 0; fi',
    'tmp_all=$(mktemp)',
    'tmp_recent_raw=$(mktemp)',
    'tmp_recent=$(mktemp)',
    'tmp_stale_files=$(mktemp)',
    'tmp_stale_manifests=$(mktemp)',
    'tmp_delete=$(mktemp)',
    'cleanup() { rm -f "$tmp_all" "$tmp_recent_raw" "$tmp_recent" "$tmp_stale_files" "$tmp_stale_manifests" "$tmp_delete"; }',
    'trap cleanup EXIT',
    `find "$manifest_dir" -maxdepth 1 -type f -name "*.txt" ! -name "${DEPLOY_CURRENT_MANIFEST_NAME}" | sort > "$tmp_all"`,
    'total=$(wc -l < "$tmp_all" | tr -d " ")',
    'if [ "$total" -le "$keep" ]; then echo "deleted_files=0 deleted_manifests=0"; exit 0; fi',
    'stale_count=$((total - keep))',
    'tail -n "$keep" "$tmp_all" | while IFS= read -r manifest; do [ -f "$manifest" ] && cat "$manifest"; done >> "$tmp_recent_raw"',
    `if [ -f "$manifest_dir/${DEPLOY_CURRENT_MANIFEST_NAME}" ]; then`,
    `  cat "$manifest_dir/${DEPLOY_CURRENT_MANIFEST_NAME}" >> "$tmp_recent_raw"`,
    'fi',
    'if [ -n "$legacy_manifest_dir" ] && [ "$legacy_manifest_dir" != "$manifest_dir" ] && [ -f "$legacy_manifest_dir/' + DEPLOY_CURRENT_MANIFEST_NAME + '" ]; then',
    `  cat "$legacy_manifest_dir/${DEPLOY_CURRENT_MANIFEST_NAME}" >> "$tmp_recent_raw"`,
    'fi',
    'if [ -n "$backup_root" ] && [ -d "$backup_root" ]; then',
    `  find "$backup_root" -mindepth 2 -maxdepth 2 -type f -name "${BACKUP_MANIFEST_FILE_NAME}" 2>/dev/null | while IFS= read -r b_manifest; do`,
    '    [ -f "$b_manifest" ] && cat "$b_manifest"',
    '  done >> "$tmp_recent_raw"',
    'fi',
    'if [ -n "$legacy_backup_root" ] && [ "$legacy_backup_root" != "$backup_root" ] && [ -d "$legacy_backup_root" ]; then',
    `  find "$legacy_backup_root" -mindepth 2 -maxdepth 2 -type f -name "${BACKUP_MANIFEST_FILE_NAME}" 2>/dev/null | while IFS= read -r b_manifest; do`,
    '    [ -f "$b_manifest" ] && cat "$b_manifest"',
    '  done >> "$tmp_recent_raw"',
    'fi',
    'sed "/^$/d" "$tmp_recent_raw" | sort -u > "$tmp_recent"',
    'head -n "$stale_count" "$tmp_all" > "$tmp_stale_manifests"',
    'while IFS= read -r manifest; do [ -f "$manifest" ] && cat "$manifest"; done < "$tmp_stale_manifests" | sed "/^$/d" | sort -u > "$tmp_stale_files"',
    'if [ -s "$tmp_recent" ]; then grep -Fvx -f "$tmp_recent" "$tmp_stale_files" > "$tmp_delete" || true; else cp "$tmp_stale_files" "$tmp_delete"; fi',
    'deleted_files=0',
    'while IFS= read -r rel; do',
    '  case "$rel" in ""|/*|*../*|../*|.*|*/.*) continue ;; esac',
    '  if [ -f "$root/$rel" ]; then rm -f "$root/$rel" && deleted_files=$((deleted_files + 1)); fi',
    'done < "$tmp_delete"',
    'deleted_manifests=0',
    'while IFS= read -r manifest; do rm -f "$manifest" && deleted_manifests=$((deleted_manifests + 1)); done < "$tmp_stale_manifests"',
    'echo "deleted_files=$deleted_files deleted_manifests=$deleted_manifests"',
  ].join('\n');
  return buildRemoteShellCommand(
    script,
    [deployRoot, String(keepCount), manifestDir, backupRoot, legacyManifestDir, legacyBackupRoot],
    useSudo
  );
}

/**
 * 按最近发布清单及现存备份引用清理旧静态资源。
 * @param {Object} conn - SSH 连接
 * @param {Object} target - 部署目标
 * @param {(level: string, message: string, stage?: string) => void} log - 日志函数
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Object} [options={}] - 外置状态仓布局选项
 * @returns {Promise<boolean>} 是否清理成功
 */
async function pruneRemoteArtifactManifests(conn, target, log, useSudo = false, options = {}) {
  const { manifestKeepCount: keepCount } = resolveDeployRetentionCounts(target);
  const layout = options.stateLayout || null;
  const command = buildPruneRemoteArtifactManifestsCommand(target.deployRoot, keepCount, useSudo, {
    manifestDir: layout?.manifestDir || '',
    backupRoot: layout?.backupRoot || '',
    legacyManifestDir: layout?.legacyManifestDir || '',
    legacyBackupRoot: layout?.legacyBackupRoot || '',
  });
  const result = await execSsh(conn, command, {
    allowFailure: true,
    label: `保留最近 ${keepCount} 次发布及现存备份静态资源`,
  });
  if (result.code !== 0) {
    log('warn', `旧静态资源清理失败：${result.stderr || result.stdout || `退出码 ${result.code}`}`, 'cleanup');
    return false;
  }
  const output = String(result.stdout || '').trim();
  log('info', `已执行静态资源保留策略：最近 ${keepCount} 次发布及现存备份引用；${output || 'deleted_files=0 deleted_manifests=0'}`, 'cleanup');
  return true;
}

/**
 * 过滤命令执行失败时 stderr 中的打包期无关告警噪音（如 Rollup "use client" 忽略提示、分包体积提示等），保留核心错误上下文。
 * @param {string} rawOutput - 原始错误或标准输出
 * @returns {string} 精简后的错误输出
 */
function summarizeCommandFailureOutput(rawOutput) {
  const raw = stripAnsi(rawOutput);
  if (!raw.includes('\n')) return raw;
  const lines = raw.split(/\r?\n/);
  const filtered = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (trimmed.includes('Module level directives cause errors when bundled') && trimmed.includes('was ignored')) {
      return false;
    }
    if (trimmed.startsWith('<script') && trimmed.includes("can't be bundled")) return false;
    if (trimmed.startsWith('(!) Some chunks are larger than')) return false;
    if (
      trimmed.startsWith('- Using dynamic import()') ||
      trimmed.startsWith('- Use build.rollupOptions') ||
      trimmed.startsWith('- Adjust chunk size')
    ) {
      return false;
    }
    return true;
  });
  return filtered.length > 0 ? filtered.join('\n') : raw;
}

/**
 * 生成本地命令失败的错误信息（前端构建诊断按此格式解析失败命令与退出码，#58）。
 * 被信号杀死时 code 为 null，补上信号名（如 SIGKILL），便于区分系统 OOM killer 与 Node 堆溢出。
 * @param {string} label - 命令标签（如「构建产物」「构建产物 2/2」）
 * @param {number|null} code - 退出码
 * @param {string|null} [signalName] - 终止信号
 * @param {string} [rawOutput] - 失败输出（stderr 优先）
 * @returns {string} 错误信息
 */
export function formatLocalCommandFailureMessage(label, code, signalName, rawOutput = '') {
  const signalSuffix = code === null && signalName ? `（信号 ${signalName}）` : '';
  return `${label} 执行失败，退出码 ${code}${signalSuffix}\n${summarizeCommandFailureOutput(rawOutput)}`;
}

/**
 * 执行本地命令
 * @param {string} command - 命令
 * @param {Object} options - 选项
 * @returns {Promise<{stdout: string, stderr: string}>} 执行结果
 */
export function runLocalCommand(command, options = {}) {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(createDeployStoppedError(options.signal));
      return;
    }

    const { cleanedCommand } = extractInlineCommandEnv(command);
    const executableCommand = cleanedCommand || command;

    const child = spawn(executableCommand, withHiddenWindow({
      cwd: options.cwd,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildIsolatedCommandEnv(options.env || {}, {
        command,
        maxOldSpaceMb: options.maxOldSpaceMb,
      }),
      detached: process.platform !== 'win32',
    }));
    applyLowProcessPriority(child.pid);
    const rssSampler = options.onPeakRssMb
      ? createProcessTreeRssSampler(child.pid, {
          onPeak: (peakMb) => options.onPeakRssMb?.(peakMb),
        })
      : null;

    let stdout = '';
    let stderr = '';
    let stopped = false;
    let killTimer = null;
    let lastOutputSampleAt = 0;

    const triggerOutputRssSample = () => {
      if (!rssSampler) return;
      const nowMs = Date.now();
      if (nowMs - lastOutputSampleAt >= 500) {
        lastOutputSampleAt = nowMs;
        void rssSampler.sampleOnce();
      }
    };

    const cleanupAbortListener = () => {
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener?.('abort', handleAbort);
    };

    const killChildTree = (signalName) => {
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') {
          child.kill(signalName);
          return;
        }
        process.kill(-child.pid, signalName);
      } catch {
        child.kill(signalName);
      }
    };

    const handleAbort = () => {
      stopped = true;
      options.onLog?.('warn', '已收到停止指令，正在终止当前命令');
      killChildTree('SIGTERM');
      killTimer = setTimeout(() => killChildTree('SIGKILL'), 3000);
    };

    options.signal?.addEventListener?.('abort', handleAbort, { once: true });

    child.stdout?.on('data', (chunk) => {
      triggerOutputRssSample();
      const text = chunk.toString();
      stdout += text;
      for (const line of splitProcessOutputLines(text)) options.onLog?.('info', line, TOOL_LOG_SOURCE);
    });

    child.stderr?.on('data', (chunk) => {
      triggerOutputRssSample();
      const text = chunk.toString();
      stderr += text;
      // stderr 不等于告警：vite / pnpm / git 会把正常进度写入 stderr，按内容判定级别
      for (const line of splitProcessOutputLines(text)) options.onLog?.(resolveStderrLogLevel(line), line, TOOL_LOG_SOURCE);
    });

    child.on('error', async (error) => {
      cleanupAbortListener();
      await rssSampler?.stop();
      reject(stopped || options.signal?.aborted ? createDeployStoppedError(options.signal) : error);
    });
    child.on('close', async (code, signalName) => {
      cleanupAbortListener();
      await rssSampler?.stop();
      if (stopped || options.signal?.aborted) {
        reject(createDeployStoppedError(options.signal));
        return;
      }
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      reject(new Error(formatLocalCommandFailureMessage(options.label || command, code, signalName, stderr || stdout)));
    });
  });
}

/**
 * 拆分多行命令文本。
 * @param {string} commandText - 命令文本
 * @returns {string[]} 命令列表
 */
function splitCommandList(commandText) {
  return String(commandText || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * 按顺序执行多行本地命令。
 * @param {string} commandText - 多行命令文本
 * @param {Object} options - 执行选项
 * @returns {Promise<{stdout: string, stderr: string}>} 合并后的执行结果
 */
async function runLocalCommandList(commandText, options = {}) {
  const commands = splitCommandList(commandText);
  if (!commands.length) throw new Error(`${options.label || '命令'}不能为空`);
  if (commands.length === 1) return runLocalCommand(commands[0], options);

  const outputs = [];
  for (let index = 0; index < commands.length; index += 1) {
    const command = commands[index];
    const label = `${options.label || '命令'} ${index + 1}/${commands.length}`;
    options.onLog?.('info', `执行${label}：${command}`);
    outputs.push(
      await runLocalCommand(command, {
        ...options,
        label,
      })
    );
  }
  return {
    stdout: outputs.map((item) => item.stdout).join('\n'),
    stderr: outputs.map((item) => item.stderr).join('\n'),
  };
}

/**
 * 判断目录是否为可复用 Git 工作区。
 * @param {string} repoDir - 仓库目录
 * @returns {Promise<boolean>} 是否 Git 工作区
 */
async function isGitWorkspace(repoDir) {
  const stat = await fs.stat(path.join(repoDir, '.git')).catch(() => null);
  return Boolean(stat?.isDirectory());
}

/**
 * 将持久发布工作区恢复到目标分支最新提交，同时保留 node_modules。
 * @param {Object} options - 工作区参数
 * @param {Object} options.target - 部署目标
 * @param {string} options.branch - 发布分支
 * @param {string} options.cloneUrl - 带认证的仓库地址
 * @param {string} options.repoDir - 本地仓库目录
 * @param {AbortSignal} options.signal - 停止信号
 * @param {(level: string, message: string, stage?: string) => void} options.log - 日志函数
 */
async function syncDeployWorkspace({ target, branch, cloneUrl, repoDir, checkoutCommitSha = '', signal, log }) {
  const targetSha = String(checkoutCommitSha || '').trim();
  const hasWorkspace = await isGitWorkspace(repoDir);
  if (!hasWorkspace) {
    await fs.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    await fs.mkdir(path.dirname(repoDir), { recursive: true });
    log('info', '未找到可复用发布工作区，正在首次克隆仓库', 'clone');
    await runLocalCommand(`git clone --depth 1 --branch ${shellQuote(branch)} ${shellQuote(cloneUrl)} ${shellQuote(repoDir)}`, {
      label: 'git clone',
      onLog: (level, message, source) => log(level, message, 'clone', source),
      signal,
    });
    if (targetSha) {
      await checkoutExactCommitInWorkspace({ target, branch, cloneUrl, repoDir, targetSha, signal, log });
      return;
    }
    await runLocalCommand(`git remote set-url origin ${shellQuote(target.repositoryUrl)}`, {
      cwd: repoDir,
      label: '重置仓库远程地址',
      signal,
    }).catch(() => {});
    return;
  }

  log('info', targetSha ? `复用发布工作区，正在锁定精确提交 ${targetSha.slice(0, 8)}` : '复用发布工作区，正在同步目标分支最新代码', 'clone');
  if (targetSha) {
    await checkoutExactCommitInWorkspace({ target, branch, cloneUrl, repoDir, targetSha, signal, log });
    return;
  }
  try {
    await runLocalCommand(`git remote set-url origin ${shellQuote(cloneUrl)}`, { cwd: repoDir, label: '设置仓库远程地址', signal });
    await runLocalCommand(`git fetch --depth 1 origin ${shellQuote(branch)}`, {
      cwd: repoDir,
      label: 'git fetch',
      onLog: (level, message, source) => log(level, message, 'clone', source),
      signal,
    });
    await runLocalCommand('git reset --hard', { cwd: repoDir, label: '重置工作区', signal });
    await runLocalCommand(`git clean -fdx ${GIT_CLEAN_NODE_MODULES_EXCLUDES}`, { cwd: repoDir, label: '清理构建残留', signal });
    await runLocalCommand(`git checkout -B ${shellQuote(branch)} FETCH_HEAD`, { cwd: repoDir, label: '切换发布分支', signal });
    await runLocalCommand('git reset --hard FETCH_HEAD', { cwd: repoDir, label: '重置到最新提交', signal });
    await runLocalCommand(`git clean -fdx ${GIT_CLEAN_NODE_MODULES_EXCLUDES}`, { cwd: repoDir, label: '清理构建残留', signal });
  } finally {
    await runLocalCommand(`git remote set-url origin ${shellQuote(target.repositoryUrl)}`, {
      cwd: repoDir,
      label: '还原仓库远程地址',
      signal,
    }).catch(() => {});
  }
}

/**
 * 在发布工作区中拉取并检出精确 Commit SHA（用于编排「同 Commit 重新构建」模式）。
 * @param {Object} options - 检出参数
 */
async function checkoutExactCommitInWorkspace({ target, branch, cloneUrl, repoDir, targetSha, signal, log }) {
  try {
    await runLocalCommand(`git remote set-url origin ${shellQuote(cloneUrl)}`, { cwd: repoDir, label: '设置仓库远程地址', signal });
    const hasCommitLocally = await runLocalCommand(`git cat-file -e ${shellQuote(`${targetSha}^{commit}`)}`, {
      cwd: repoDir,
      label: '检查本地提交',
      signal,
    }).then(() => true).catch(() => false);
    if (!hasCommitLocally) {
      // 优先按 SHA 浅拉；若 Git 服务不支持按 SHA fetch，则拉取分支历史再定位
      try {
        await runLocalCommand(`git fetch --depth 1 origin ${shellQuote(targetSha)}`, {
          cwd: repoDir,
          label: '拉取指定 Commit',
          onLog: (level, message, source) => log(level, message, 'clone', source),
          signal,
        });
      } catch {
        log('info', `远程仓库不支持按 Commit 浅拉，正在拉取分支 ${branch} 历史以定位 ${targetSha.slice(0, 8)}`, 'clone');
        await runLocalCommand(`git fetch origin ${shellQuote(branch)}`, {
          cwd: repoDir,
          label: '拉取分支历史',
          onLog: (level, message, source) => log(level, message, 'clone', source),
          signal,
        });
      }
    }
    await runLocalCommand('git reset --hard', { cwd: repoDir, label: '重置工作区', signal });
    await runLocalCommand(`git clean -fdx ${GIT_CLEAN_NODE_MODULES_EXCLUDES}`, { cwd: repoDir, label: '清理构建残留', signal });
    await runLocalCommand(`git checkout --detach ${shellQuote(targetSha)}`, { cwd: repoDir, label: '检出精确 Commit', signal });
    await runLocalCommand(`git reset --hard ${shellQuote(targetSha)}`, { cwd: repoDir, label: '对齐精确 Commit', signal });
    await runLocalCommand(`git clean -fdx ${GIT_CLEAN_NODE_MODULES_EXCLUDES}`, { cwd: repoDir, label: '清理构建残留', signal });
  } finally {
    await runLocalCommand(`git remote set-url origin ${shellQuote(target.repositoryUrl)}`, {
      cwd: repoDir,
      label: '还原仓库远程地址',
      signal,
    }).catch(() => {});
  }
}

/**
 * 标准化安装命令展示与指纹输入。
 * @param {string} command - 安装命令
 * @returns {string} 标准化命令
 */
function normalizeInstallCommand(command) {
  return String(command || '').trim().replace(/\s+/g, ' ');
}

/**
 * 判断安装命令是否包含 shell 串联或自定义副作用。
 * @param {string} command - 安装命令
 * @returns {boolean} 是否包含控制符
 */
function hasShellControlOperator(command) {
  return /[\n;&|]/.test(String(command || ''));
}

/**
 * 从安装命令中推断包管理器。
 * @param {string} command - 安装命令
 * @returns {string} 包管理器名称
 */
function inferPackageManager(command) {
  const tokens = normalizeInstallCommand(command).split(/\s+/).filter(Boolean);
  const manager = tokens[0] === 'corepack' ? tokens[1] : tokens[0];
  return ['pnpm', 'npm', 'yarn', 'bun'].includes(manager) ? manager : '';
}

/**
 * 判断安装命令是否为可安全跳过的标准依赖安装命令。
 * 支持 yarn、yarn [flags...]、yarn install [flags...]（flags 可在 action 前后）等规范写法。
 * @param {string} command - 安装命令
 * @returns {boolean} 是否标准安装命令
 */
export function isStandardInstallCommand(command) {
  if (splitCommandList(command).length !== 1) return false;
  const normalized = normalizeInstallCommand(command);
  if (!normalized || hasShellControlOperator(normalized)) return false;
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const managerIndex = tokens[0] === 'corepack' ? 1 : 0;
  const manager = tokens[managerIndex];
  if (!['pnpm', 'npm', 'yarn', 'bun'].includes(manager)) return false;

  const args = tokens.slice(managerIndex + 1);
  const subcommands = args.filter((token) => !token.startsWith('-'));

  if (manager === 'yarn') {
    return subcommands.length === 0 || (subcommands.length === 1 && subcommands[0] === 'install');
  }
  if (manager === 'npm') {
    return subcommands.length === 1 && ['install', 'i', 'ci'].includes(subcommands[0]);
  }
  if (manager === 'pnpm') {
    return subcommands.length === 0 || (subcommands.length === 1 && ['install', 'i'].includes(subcommands[0]));
  }
  if (manager === 'bun') {
    return subcommands.length === 0 || (subcommands.length === 1 && ['install', 'i'].includes(subcommands[0]));
  }
  return false;
}

/**
 * 获取包管理器版本。
 * @param {string} command - 安装命令
 * @param {string} cwd - 执行目录
 * @param {AbortSignal} signal - 停止信号
 * @param {Record<string, string>} [env={}] - 子进程环境变量（含多版本工具链 PATH）
 * @returns {Promise<{packageManager: string, packageManagerVersion: string}>} 包管理器信息
 */
async function resolvePackageManagerInfo(command, cwd, signal, env = {}) {
  if (splitCommandList(command).length !== 1) return { packageManager: '', packageManagerVersion: 'unknown' };
  const packageManager = inferPackageManager(command);
  if (!packageManager) return { packageManager: '', packageManagerVersion: 'unknown' };
  const tokens = normalizeInstallCommand(command).split(/\s+/).filter(Boolean);
  const versionCommand = tokens[0] === 'corepack' ? `corepack ${packageManager} --version` : `${packageManager} --version`;
  const result = await runLocalCommand(versionCommand, {
    cwd,
    env,
    label: `获取 ${packageManager} 版本`,
    signal,
  }).catch(() => null);
  return {
    packageManager,
    packageManagerVersion: result?.stdout?.trim()?.split(/\s+/)[0] || 'unknown',
  };
}

/**
 * 收集依赖指纹输入文件。
 * @param {string} repoDir - 仓库目录
 * @returns {Promise<string[]>} 绝对文件路径列表
 */
async function collectDependencyInputFiles(repoDir) {
  const files = [];
  const walk = async (dirPath, inPatchesDir = false) => {
    const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const childPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (DEPENDENCY_SCAN_SKIP_DIRS.has(entry.name)) continue;
        await walk(childPath, inPatchesDir || entry.name === 'patches');
        continue;
      }
      if (!entry.isFile()) continue;
      if (inPatchesDir || DEPENDENCY_INPUT_FILE_NAMES.has(entry.name)) {
        files.push(childPath);
      }
    }
  };
  await walk(repoDir);
  return files.sort((a, b) => a.localeCompare(b));
}

/**
 * 生成依赖缓存指纹。
 * @param {Object} options - 指纹参数
 * @param {string} options.repoDir - 仓库目录
 * @param {string} options.installCommand - 安装命令
 * @param {Record<string, string>} [options.env] - 子进程环境变量（含工具链 PATH）
 * @param {AbortSignal} options.signal - 停止信号
 * @returns {Promise<Object>} 依赖指纹信息
 */
async function createDependencyCacheFingerprint({ repoDir, installCommand, env, signal }) {
  const files = await collectDependencyInputFiles(repoDir);
  const runtimeNpmConfigHash = sha256(createRuntimeNpmrcContent());
  const packageManagerInfo = await resolvePackageManagerInfo(installCommand, repoDir, signal, env);
  const header = {
    installCommand: normalizeInstallCommand(installCommand),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    runtimeNpmConfigHash,
    ...packageManagerInfo,
  };
  const hash = crypto.createHash('sha256');
  hash.update(JSON.stringify(header));
  for (const filePath of files) {
    const relativePath = path.relative(repoDir, filePath).replace(/\\/g, '/');
    const content = await fs.readFile(filePath);
    hash.update('\0');
    hash.update(relativePath);
    hash.update('\0');
    hash.update(content);
  }
  return {
    ...header,
    dependencyCacheKey: hash.digest('hex'),
    hasLockfile: files.some((filePath) => DEPENDENCY_LOCK_FILE_NAMES.has(path.basename(filePath))),
    inputFileCount: files.length,
  };
}

/**
 * 判断 node_modules 是否可作为依赖缓存。
 * @param {string} repoDir - 仓库目录
 * @returns {Promise<boolean>} 是否存在可用依赖目录
 */
async function hasUsableNodeModules(repoDir) {
  const nodeModulesPath = path.join(repoDir, 'node_modules');
  const stat = await fs.stat(nodeModulesPath).catch(() => null);
  if (!stat?.isDirectory()) return false;
  const entries = await fs.readdir(nodeModulesPath).catch(() => []);
  return entries.length > 0;
}

/**
 * 读取依赖缓存元信息。
 * @param {string} metaPath - 元信息路径
 * @returns {Promise<Object|null>} 元信息
 */
async function readDependencyCacheMeta(metaPath) {
  const content = await fs.readFile(metaPath, 'utf8').catch(() => '');
  if (!content) return null;
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/**
 * 写入依赖缓存元信息。
 * @param {string} metaPath - 元信息路径
 * @param {Object} meta - 元信息
 */
async function writeDependencyCacheMeta(metaPath, meta) {
  await fs.mkdir(path.dirname(metaPath), { recursive: true });
  await fs.writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
}

/**
 * 清理仓库中的 node_modules 依赖目录。
 * @param {string} repoDir - 仓库目录
 */
async function removeDependencyInstallArtifacts(repoDir) {
  const walk = async (dirPath) => {
    const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const childPath = path.join(dirPath, entry.name);
      if (entry.name === '.git') continue;
      if (entry.name === 'node_modules') {
        await fs.rm(childPath, { recursive: true, force: true });
        continue;
      }
      await walk(childPath);
    }
  };
  await walk(repoDir);
}

/**
 * 执行依赖安装命令，在检测到 Yarn 全局缓存损坏时自动清理并重试。
 * @param {Object} options - 安装参数
 * @param {string} options.command - 安装命令
 * @param {string} options.cwd - 执行目录
 * @param {Object} options.env - 环境变量
 * @param {AbortSignal} [options.signal] - 停止信号
 * @param {(level: string, message: string, stage?: string) => void} options.log - 日志函数
 */
export async function executeDependencyInstallWithHealing({ command, cwd, env, signal, log }) {
  try {
    await runLocalCommandList(command, {
      cwd,
      env,
      label: '安装依赖',
      onLog: (level, message, source) => log(level, message, 'install', source),
      signal,
    });
  } catch (error) {
    const combinedOutput = `${error?.stdout || ''}\n${error?.stderr || ''}\n${error?.message || ''}`;
    const isYarnMetadataCorrupted =
      combinedOutput.includes('Unexpected end of JSON input') &&
      (combinedOutput.includes('.yarn-metadata.json') || combinedOutput.includes('.cache/yarn'));

    if (isYarnMetadataCorrupted && !signal?.aborted) {
      log('warn', '检测到 Yarn 全局缓存损坏（.yarn-metadata.json 出现 Unexpected end of JSON input），正在自动清理全局缓存并重新安装...', 'install');
      await runLocalCommand('yarn cache clean', {
        cwd,
        env,
        label: '清理损坏的 Yarn 全局缓存',
        signal,
      }).catch((cleanErr) => {
        log('warn', `执行 yarn cache clean 遇到异常: ${cleanErr.message}，将直接重试依赖安装`, 'install');
      });

      log('info', '正在进行依赖安装重试（第 2 次）...', 'install');
      await runLocalCommandList(command, {
        cwd,
        env,
        label: '安装依赖（重试）',
        onLog: (level, message, source) => log(level, message, 'install', source),
        signal,
      });
      log('success', '依赖安装重试成功，Yarn 缓存损坏已自动自愈', 'install');
      return;
    }

    throw error;
  }
}

/**
 * 生成依赖安装执行计划。
 * @param {Object} options - 计划参数
 * @param {string} options.repoDir - 仓库目录
 * @param {string} options.metaPath - 缓存元信息路径
 * @param {Object} options.target - 部署目标
 * @param {string} options.branch - 分支
 * @param {string} options.commitSha - Commit SHA
 * @param {boolean} options.forceInstallDependencies - 是否强制重新安装
 * @param {Record<string, string>} [options.env] - 子进程环境变量（含多版本工具链 PATH）
 * @param {AbortSignal} options.signal - 停止信号
 * @returns {Promise<Object>} 依赖安装计划
 */
async function resolveDependencyInstallPlan({ repoDir, metaPath, target, branch, commitSha, forceInstallDependencies, env, signal }) {
  const fingerprint = await createDependencyCacheFingerprint({ repoDir, installCommand: target.installCommand, env, signal });
  const cacheMeta = await readDependencyCacheMeta(metaPath);
  const nodeModulesReady = await hasUsableNodeModules(repoDir);
  const standardInstallCommand = isStandardInstallCommand(target.installCommand);
  const cacheable = standardInstallCommand && fingerprint.hasLockfile;
  const reasons = [];

  if (forceInstallDependencies) reasons.push('已选择本次重新安装依赖');
  if (!standardInstallCommand) reasons.push('安装命令包含自定义逻辑');
  if (!fingerprint.hasLockfile) reasons.push('未检测到依赖锁文件');
  if (!nodeModulesReady) reasons.push('依赖目录不存在');
  if (!cacheMeta?.dependencyCacheKey) {
    reasons.push('未找到依赖缓存记录');
  } else if (cacheMeta.dependencyCacheKey !== fingerprint.dependencyCacheKey) {
    reasons.push('依赖指纹已变化');
  }

  return {
    ...fingerprint,
    branch,
    commitSha,
    cacheMeta,
    cacheable,
    nodeModulesReady,
    standardInstallCommand,
    shouldInstall: reasons.length > 0,
    reasons: [...new Set(reasons)],
  };
}

/**
 * 获取可 clone 的仓库地址
 * @param {string} repositoryUrl - 仓库 URL
 * @param {string} token - GitLab token
 * @returns {string} 认证后的仓库 URL
 */
function resolveCloneUrl(repositoryUrl, token) {
  if (!token || !/^https?:\/\//i.test(repositoryUrl)) return repositoryUrl;
  return buildAuthUrl(repositoryUrl, token);
}

/**
 * 从仓库地址提取 GitLab 服务地址。
 * @param {string} repositoryUrl - 仓库 URL
 * @returns {string} GitLab 服务地址
 */
function resolveGitlabHost(repositoryUrl) {
  try {
    const url = new URL(repositoryUrl);
    return `${url.protocol}//${url.host}`;
  } catch {
    return '';
  }
}

/**
 * 读取目标及服务器，并根据路径自动推导最合适的有效 Nginx 实例
 * @param {number} targetId - 部署目标 ID
 * @returns {Promise<{target: Object, server: Object, nginxInstance: Object}>} 目标、服务器和有效 Nginx 实例
 */
export async function getTargetContext(targetId) {
  const target = await getTarget(targetId);
  if (!target) throw new Error('部署目标不存在');
  const server = await getServerWithCredential(target.serverId);
  if (!server) throw new Error('部署服务器不存在');
  let nginxInstance = target.nginxInstanceId ? await getNginxInstance(target.nginxInstanceId) : null;
  if (!nginxInstance && target.projectType !== 'backend') throw new Error('部署目标未绑定 Nginx 实例，请编辑部署目标后重试');
  if (!nginxInstance) return { target, server, nginxInstance: null };

  // 如果绑定的不是托管实例，但配置文件的路径位于托管路径下（例如以 /opt/yuyan 开头），
  // 则自动路由到同一服务器下的托管实例以兼容并确保配置热重载能够正确生效。
  if (nginxInstance.instanceType !== 'managed') {
    const managedInstance = await getManagedNginxInstanceByServerId(target.serverId);
    if (managedInstance) {
      const baseRoot = managedInstance.baseRoot || '/opt/yuyan';
      const confPath = String(target.nginxConfPath || '').trim();
      if (confPath.startsWith(baseRoot) || confPath.startsWith('/opt/yuyan')) {
        nginxInstance = managedInstance;
      }
    }
  }

  return { target, server, nginxInstance };
}

/**
 * 解析可编辑的 Nginx 配置文件路径。
 * @param {Object} target - 部署目标
 * @param {Object} nginxInstance - Nginx 实例
 * @returns {string} 配置文件路径
 */
function resolveEditableNginxConfPath(target, nginxInstance) {
  const rawPath = String(target.nginxConfPath || '').trim();
  if (rawPath) return rawPath;
  if (nginxInstance?.instanceType === 'managed') return `${nginxInstance.nginxRoot || '/opt/yuyan/nginx'}/conf/nginx.conf`;
  return '';
}

/**
 * 生成服务器上的 Nginx 操作命令
 * @param {Object} server - 服务器配置
 * @param {Object} nginxInstance - Nginx 实例配置
 * @param {'test'|'reload'} type - 命令类型
 * @returns {string} 可直接执行的远程命令
 */
export function buildNginxCommand(server, nginxInstance, type) {
  if (nginxInstance?.instanceType === 'managed') {
    const sudo = resolveEffectiveDeploySudo(server, nginxInstance) ? 'sudo -n ' : '';
    const scriptPath = nginxInstance.scriptPath || '/opt/yuyan/nginx/yuyan-nginx.sh';
    return `${sudo}${shellQuote(scriptPath)} ${type}`;
  }
  const command =
    type === 'reload'
      ? (nginxInstance ? nginxInstance.nginxReloadCommand || 'nginx -s reload' : server.nginxReloadCommand || 'nginx -s reload')
      : (nginxInstance ? nginxInstance.nginxTestCommand || 'nginx -t' : server.nginxTestCommand || 'nginx -t');
  const sudo = (nginxInstance ? nginxInstance.useSudo : server.useSudo) ? 'sudo -n ' : '';
  const workDir = String(nginxInstance ? (nginxInstance.nginxWorkDir || '') : (server.nginxWorkDir || '')).trim();
  const cdPrefix = workDir ? `cd ${shellQuote(workDir)} && ` : '';
  return `${cdPrefix}${sudo}${command}`;
}

/**
 * 获取 Nginx 命令展示文本
 * @param {Object} server - 服务器配置
 * @param {Object} nginxInstance - Nginx 实例配置
 * @param {'test'|'reload'} type - 命令类型
 * @returns {string} 命令展示文本
 */
export function getNginxCommandLabel(server, nginxInstance, type) {
  if (nginxInstance?.instanceType === 'managed') {
    const scriptPath = nginxInstance.scriptPath || '/opt/yuyan/nginx/yuyan-nginx.sh';
    return `${scriptPath} ${type}`;
  }
  const command =
    type === 'reload'
      ? (nginxInstance ? nginxInstance.nginxReloadCommand || 'nginx -s reload' : server.nginxReloadCommand || 'nginx -s reload')
      : (nginxInstance ? nginxInstance.nginxTestCommand || 'nginx -t' : server.nginxTestCommand || 'nginx -t');
  const workDir = String(nginxInstance ? (nginxInstance.nginxWorkDir || '') : (server.nginxWorkDir || '')).trim();
  return workDir ? `cd ${workDir} && ${command}` : command;
}

/**
 * 解析发布目录操作是否使用 sudo。
 * @param {Object} server - 服务器配置
 * @param {Object} nginxInstance - Nginx 实例配置
 * @returns {boolean} 是否使用 sudo
 */
export function resolveEffectiveDeploySudo(server, nginxInstance) {
  return Boolean(nginxInstance?.useSudo || server?.useSudo);
}

/**
 * 生成 sudo 命令前缀。
 * @param {boolean} useSudo - 是否使用 sudo
 * @returns {string} sudo 前缀
 */
function buildSudoPrefix(useSudo) {
  return useSudo ? 'sudo -n ' : '';
}

/**
 * 校验当前账号是否可免密 sudo。
 * @param {Object} conn - SSH 连接
 * @param {Object} server - 服务器配置
 * @param {boolean} useSudo - 是否需要 sudo
 * @returns {Promise<void>}
 */
async function assertPasswordlessSudo(conn, server, useSudo) {
  if (!useSudo) return;
  const result = await execSsh(conn, 'sudo -n true', {
    allowFailure: true,
    label: '校验免密 sudo',
  });
  if (result.code === 0) return;
  const output = `${result.stderr || ''}${result.stdout || ''}`.trim();
  throw new Error(
    `当前账号 ${server.username || ''} 无法执行免密 sudo。发布 root-owned 部署目录需要 sudo -n true 通过，请配置 sudoers 免密权限，或执行 sudo chown -R ${server.username || '<ssh用户>'}:${server.username || '<ssh用户>'} <部署目录> 后让 SSH 用户直接写入。${output ? `\n${output}` : ''}`
  );
}

/**
 * 构建远程 mkdir 命令。
 * @param {string|string[]} dirPaths - 目录路径
 * @param {boolean} useSudo - 是否使用 sudo
 * @returns {string} mkdir 命令
 */
function buildRemoteMkdirCommand(dirPaths, useSudo) {
  const paths = (Array.isArray(dirPaths) ? dirPaths : [dirPaths]).map((dirPath) => shellQuote(dirPath)).join(' ');
  return `${buildSudoPrefix(useSudo)}mkdir -p ${paths}`;
}

/**
 * 构建远程 sh -c 命令。
 * @param {string} script - Shell 脚本
 * @param {string[]} args - 脚本参数
 * @param {boolean} useSudo - 是否使用 sudo
 * @returns {string} 远程命令
 */
function buildRemoteShellCommand(script, args = [], useSudo = false) {
  const argv = args.map((arg) => shellQuote(arg)).join(' ');
  return `${buildSudoPrefix(useSudo)}sh -c ${shellQuote(script)} sh${argv ? ` ${argv}` : ''}`;
}

/**
 * 确认远程 tar 可用于 sudo 上传。
 * @param {Object} conn - SSH 连接
 * @returns {Promise<void>}
 */
async function assertRemoteTarAvailable(conn) {
  const { available, output } = await probeRemoteTarAvailable(conn, { useSudo: true });
  if (available) return;
  throw new Error(`远程服务器未安装 tar，或 sudo 环境无法执行 tar，不能使用 sudo 上传产物。${output ? `\n${output}` : ''}`);
}

/**
 * 校验部署目录是否可由当前策略操作。
 * @param {Object} conn - SSH 连接
 * @param {Object} server - 服务器配置
 * @param {Object} target - 部署目标
 * @param {boolean} useSudo - 是否使用 sudo
 * @returns {Promise<boolean>} SSH 登录用户是否可直接写入
 */
async function ensureDeployRootOperable(conn, server, target, useSudo) {
  await assertPasswordlessSudo(conn, server, useSudo);

  const mkdirResult = await execSsh(conn, buildRemoteMkdirCommand(target.deployRoot, useSudo), {
    allowFailure: true,
    label: '创建部署目录',
  });
  if (mkdirResult.code !== 0) {
    const output = `${mkdirResult.stderr || ''}${mkdirResult.stdout || ''}`.trim();
    throw new Error(
      `创建部署目录失败：${target.deployRoot}。请确认当前 SSH 用户 ${server.username || ''} 对该路径有写权限，或启用 sudo 并确保 sudo -n true 通过。${output ? `\n${output}` : ''}`
    );
  }

  const writableResult = await execSsh(conn, `[ -d ${shellQuote(target.deployRoot)} ] && [ -w ${shellQuote(target.deployRoot)} ]`, {
    allowFailure: true,
    label: '检测部署目录写权限',
  });
  if (writableResult.code === 0) {
    return true;
  }

  if (!useSudo) {
    throw new Error(
      `部署目录 ${target.deployRoot} 当前 SSH 用户 ${server.username || ''} 不可写。请在服务器执行 sudo chown -R ${server.username || '<ssh用户>'}:${server.username || '<ssh用户>'} ${target.deployRoot}，或在绑定的 Nginx 实例/服务器启用 sudo 并确保 sudo -n true 通过。`
    );
  }

  return false;
}

/**
 * 发布前校验部署目录访问方式。
 * @param {Object} conn - SSH 连接
 * @param {Object} server - 服务器配置
 * @param {Object} target - 部署目标
 * @param {boolean} useSudo - 是否使用 sudo
 * @param {(level: string, message: string, stage?: string) => void} log - 日志函数
 * @returns {Promise<{useSudo: boolean, uploadMode: 'sftp'|'sudoTar', userWritable: boolean}>} 访问策略
 */
async function resolveDeployRootAccess(conn, server, target, useSudo, log) {
  const userWritable = await ensureDeployRootOperable(conn, server, target, useSudo);
  if (userWritable) {
    return { useSudo, uploadMode: 'sftp', userWritable: true };
  }

  await assertRemoteTarAvailable(conn);
  log('info', `部署目录 ${target.deployRoot} 当前 SSH 用户不可写，将使用 sudo tar 上传产物`, 'validate');
  return { useSudo, uploadMode: 'sudoTar', userWritable: false };
}

/**
 * 清理远程路径
 * @param {Object} conn - SSH 连接
 * @param {Object} server - 服务器
 * @param {string} remotePath - 远程路径
 * @param {string} label - 操作标签
 * @param {boolean} useSudo - 是否使用 sudo
 */
async function removeRemotePath(conn, server, remotePath, label, useSudo = server.useSudo) {
  if (!remotePath) return;
  const sudo = buildSudoPrefix(useSudo);
  await execSsh(conn, `${sudo}rm -rf ${shellQuote(remotePath)}`, {
    allowFailure: true,
    label,
  });
}

/**
 * 解析 Nginx 实例与部署目标的关联目录路径列表（用于风险判定）。
 * @param {Object|null} nginxInstance - Nginx 实例
 * @param {Object|null} target - 部署目标
 * @returns {string[]} 关键路径列表
 */
export function resolveNginxPaths(nginxInstance, target) {
  let nginxRoot = '';
  const criticalDirs = [];
  if (nginxInstance) {
    const rawRoot = nginxInstance.nginxRoot || nginxInstance.runtimeNginxRoot || '';
    if (rawRoot) {
      try {
        nginxRoot = normalizeDeployRootPath(rawRoot);
        criticalDirs.push(path.posix.join(nginxRoot, 'conf'));
        criticalDirs.push(path.posix.join(nginxRoot, 'logs'));
        criticalDirs.push(path.posix.join(nginxRoot, 'sbin'));
      } catch {}
    }
    const sitesDir = nginxInstance.sitesDir || nginxInstance.runtimeSitesDir || '';
    if (sitesDir) {
      try {
        criticalDirs.push(normalizeDeployRootPath(sitesDir));
      } catch {}
    }
  }
  if (target?.nginxConfPath) {
    try {
      const confDir = path.posix.dirname(normalizeDeployRootPath(target.nginxConfPath));
      if (confDir && confDir !== '/') criticalDirs.push(confDir);
    } catch {}
  }
  return {
    nginxRoot,
    criticalDirs: [...new Set(criticalDirs.filter(Boolean))],
  };
}

/**
 * 校验部署目标存量配置的安全性。
 * @param {Object} target - 部署目标
 * @param {Object} [options={}] - 配置选项
 */
export async function assertDeployTargetSafety(target, options = {}) {
  if (target?.projectType === 'backend') return;
  const { mode = 'deploy', isCleanReplace = false, log = () => {}, nginxInstance = null } = options;

  let normalizedDeployRoot = '';
  try {
    normalizedDeployRoot = normalizeDeployRootPath(target.deployRoot);
  } catch (err) {
    throw new Error(`当前部署目标的部署根目录不合法（${err.message}）。这是旧配置，系统不会自动修改，请到部署目标里改成独立目录后再发布`);
  }

  const nginxPaths = resolveNginxPaths(nginxInstance, target);
  const risk = classifyDeployRootRisk(normalizedDeployRoot, { nginxPaths });
  if (risk.level === 'block') {
    throw new Error(`当前部署根目录存在高危风险（${risk.reason}）。这是旧配置，系统不会自动修改，请到部署目标里改成独立目录后再发布`);
  }

  const allTargets = await listTargets({ serverId: target.serverId });
  const conflict = allTargets.find((t) => {
    if (Number(t.id) === Number(target.id)) return false;
    if (t.projectType === 'backend') return false;
    try {
      return normalizeDeployRootPath(t.deployRoot) === normalizedDeployRoot;
    } catch {
      return false;
    }
  });

  if (conflict) {
    if (isCleanReplace || mode === 'rollback' || mode === 'undoRollback') {
      const actionText = mode === 'rollback' ? '回滚' : (mode === 'undoRollback' ? '撤销回滚' : '清空后替换发布');
      throw new Error(`同服务器已存在部署根目录相同的其他前端目标「${conflict.projectName}」（#${conflict.id}）。为避免相互影响，${actionText}已中止。这是旧配置，系统不会自动修改，请到部署目标里改成独立目录后再发布`);
    } else {
      log('warn', `同服务器已存在部署根目录相同的其他前端目标「${conflict.projectName}」（#${conflict.id}），请注意不同项目间的静态文件冲突`, 'validate');
    }
  }
}

/**
 * 探测远程部署根目录的真实路径、顶层项与当前发布清单。
 * 仅使用 POSIX sh 和基本命令，必须在 GNU 和 busybox 下都工作。
 * @param {Object} conn - SSH 连接
 * @param {string} deployRoot - 目标部署目录
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Object} [options={}] - 配置选项
 * @param {boolean} [options.ensureDir=true] - 是否确保目录存在（清理预览为只读，传 false）
 * @param {(level: string, message: string) => void} [options.log] - 日志函数
 * @returns {Promise<{ exists: boolean, realRoot: string, existingNames: string[], manifestText: string }>} 探测结果
 */
/**
 * 生成探测远程部署根目录的远程 Shell 命令。
 * 支持优先读取平级外置仓清单，若不存在则自动回退读取历史内嵌 .yuyan-manifests。
 * @param {string} deployRoot - 目标部署目录
 * @param {boolean} [ensureDir=true] - 是否确保目录存在
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Object} [options={}] - 扩展选项
 * @param {string} [options.externalManifestDir=''] - 候选外置清单目录
 * @returns {string} 远程命令
 */
export function buildDetectDeployRootCommand(deployRoot, ensureDir = true, useSudo = false, options = {}) {
  const externalManifestDirs = [
    ...new Set([
      String(options.externalManifestDir || '').trim(),
      ...(Array.isArray(options.externalManifestDirs)
        ? options.externalManifestDirs.map((d) => String(d || '').trim())
        : []),
    ].filter(Boolean)),
  ];
  const script = [
    'set -eu',
    'root="$1"',
    'ensure_dir="$2"',
    'shift 2',
    'if [ "$ensure_dir" = "0" ] && [ ! -d "$root" ] && [ ! -L "$root" ]; then',
    '  echo "===EXISTS===0"',
    '  exit 0',
    'fi',
    'echo "===EXISTS===1"',
    'cd -P "$root" && real_root=$(pwd -P)',
    'echo "===REAL_ROOT==="',
    'printf \'%s\\n\' "$real_root"',
    'printf \'===ENTRIES===\\n\'',
    'for f in "$real_root"/* "$real_root"/.*; do',
    '  name="${f##*/}"',
    '  case "$name" in ""|"."|".."|"*"|".*") continue ;; esac',
    '  [ -e "$f" ] || [ -L "$f" ] || continue',
    '  printf \'%s\\0\' "$name"',
    'done',
    'printf \'\\n===END_ENTRIES===\\n\'',
    'echo "===MANIFEST==="',
    'current_manifest=""',
    'pick_manifest() {',
    '  mdir="$1"',
    '  [ -n "$mdir" ] || return 0',
    `  if [ -f "$mdir/${DEPLOY_CURRENT_MANIFEST_NAME}" ]; then`,
    `    current_manifest="$mdir/${DEPLOY_CURRENT_MANIFEST_NAME}"`,
    '  elif [ -d "$mdir" ]; then',
    `    latest=$(ls -1 "$mdir"/*.txt 2>/dev/null | grep -v "/${DEPLOY_CURRENT_MANIFEST_NAME}$" | sort | tail -n 1 || true)`,
    '    if [ -n "$latest" ] && [ -f "$latest" ]; then current_manifest="$latest"; fi',
    '  fi',
    '}',
    'for ext_manifest_dir in "$@"; do',
    '  if [ -z "$current_manifest" ] && [ -n "$ext_manifest_dir" ]; then pick_manifest "$ext_manifest_dir"; fi',
    'done',
    `if [ -z "$current_manifest" ]; then pick_manifest "$real_root/${DEPLOY_MANIFEST_DIR_NAME}"; fi`,
    'if [ -n "$current_manifest" ] && [ -f "$current_manifest" ]; then',
    '  cat "$current_manifest"',
    'fi',
  ].join('\n');

  return buildRemoteShellCommand(script, [deployRoot, ensureDir ? '1' : '0', ...externalManifestDirs], useSudo);
}

/**
 * 解析探测远程部署根目录的输出。
 * @param {string} raw - 原始标准输出
 * @param {string} deployRoot - 目标部署目录
 * @param {Object} [options={}] - 配置选项
 * @returns {{ exists: boolean, realRoot: string, existingNames: string[], manifestText: string }} 探测结果
 */
export function parseDetectDeployRootOutput(raw, deployRoot, options = {}) {
  const { log = null } = options;
  if (!raw || raw.includes('===EXISTS===0')) {
    return {
      exists: false,
      realRoot: deployRoot,
      existingNames: [],
      manifestText: '',
    };
  }

  const realRootMarker = '===REAL_ROOT===\n';
  const entriesStartMarker = '===ENTRIES===\n';
  const entriesEndMarker = '\n===END_ENTRIES===\n';
  const manifestMarker = '===MANIFEST===\n';

  const realRootIdx = raw.indexOf(realRootMarker);
  const entriesStartIdx = raw.indexOf(entriesStartMarker);
  const entriesEndIdx = raw.indexOf(entriesEndMarker);
  const manifestIdx = raw.indexOf(manifestMarker);

  let realRoot = '';
  const existingNames = [];
  let manifestText = '';

  if (realRootIdx !== -1 && entriesStartIdx !== -1) {
    realRoot = raw.slice(realRootIdx + realRootMarker.length, entriesStartIdx).trim();
  }

  let discardedCount = 0;
  if (entriesStartIdx !== -1 && entriesEndIdx !== -1) {
    const entriesBlock = raw.slice(entriesStartIdx + entriesStartMarker.length, entriesEndIdx);
    const parts = entriesBlock.split('\0');
    if (parts.length > 0 && parts[parts.length - 1] === '') {
      parts.pop();
    }
    for (const name of parts) {
      if (isValidEntryName(name)) {
        existingNames.push(name);
      } else {
        discardedCount += 1;
      }
    }
  }

  if (discardedCount > 0 && log) {
    log('warn', `探测部署根目录时忽略了 ${discardedCount} 个非法条目名称`);
  }

  if (manifestIdx !== -1) {
    manifestText = raw.slice(manifestIdx + manifestMarker.length).trim();
  }

  return {
    exists: true,
    realRoot: realRoot || deployRoot,
    existingNames: [...new Set(existingNames)].sort(),
    manifestText,
  };
}

/**
 * 探测远程部署根目录的真实路径、顶层项与当前发布清单。
 * 仅使用 POSIX sh 和基本命令，必须在 GNU 和 busybox 下都工作。
 * @param {Object} conn - SSH 连接
 * @param {string} deployRoot - 目标部署目录
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Object} [options={}] - 配置选项
 * @param {boolean} [options.ensureDir=true] - 是否确保目录存在（清理预览为只读，传 false）
 * @param {(level: string, message: string) => void} [options.log] - 日志函数
 * @returns {Promise<{ exists: boolean, realRoot: string, existingNames: string[], manifestText: string }>} 探测结果
 */
export async function detectDeployRoot(conn, deployRoot, useSudo = false, options = {}) {
  const {
    ensureDir = true,
    log = null,
    nginxInstance = null,
    externalManifestDir = '',
    otherTargetRoots = [],
    pinnedStateRoot = '',
  } = options;

  if (ensureDir) {
    await execSsh(conn, buildRemoteMkdirCommand(deployRoot, useSudo), {
      label: '确保部署根目录存在',
    });
  }

  const checkedExtManifestDirs = [];
  if (externalManifestDir) {
    checkedExtManifestDirs.push(externalManifestDir);
  } else {
    const { allExternal } = resolveCandidateDeployStateLocations({
      realRoot: deployRoot,
      nginxInstance,
      otherTargetRoots,
      pinnedStateRoot,
    });
    for (const lay of allExternal) {
      if (lay.manifestDir && !checkedExtManifestDirs.includes(lay.manifestDir)) {
        checkedExtManifestDirs.push(lay.manifestDir);
      }
    }
  }

  const cmd = buildDetectDeployRootCommand(deployRoot, ensureDir, useSudo, {
    externalManifestDirs: checkedExtManifestDirs,
  });
  const result = await execSsh(conn, cmd, {
    label: '探测部署根目录与清单',
  });
  if (result.code !== 0) {
    throw new Error(`探测部署根目录失败：${result.stderr || result.stdout || `退出码 ${result.code}`}`);
  }

  const parsed = parseDetectDeployRootOutput(String(result.stdout || ''), deployRoot, { log });

  // 若部署根目录是软链（realRoot !== deployRoot），补充探测基于 realRoot 计算的外置候选清单，且优先于可能过期的内嵌清单（#63）
  const resolvedDiffers = Boolean(
    parsed.exists &&
    parsed.realRoot &&
    normalizePosixAbsPath(parsed.realRoot) !== normalizePosixAbsPath(deployRoot)
  );
  if (parsed.exists && (resolvedDiffers || !parsed.manifestText)) {
    const alreadyChecked = new Set(checkedExtManifestDirs);
    const extraDirs = new Set();
    if (parsed.realRoot) {
      const { allExternal } = resolveCandidateDeployStateLocations({
        realRoot: parsed.realRoot,
        nginxInstance,
        otherTargetRoots,
        pinnedStateRoot,
      });
      for (const lay of allExternal) {
        if (lay.manifestDir && !alreadyChecked.has(lay.manifestDir)) {
          extraDirs.add(lay.manifestDir);
        }
      }
    }
    for (const mdir of extraDirs) {
      const readManifestScript = [
        'mdir="$1"',
        `if [ -f "$mdir/${DEPLOY_CURRENT_MANIFEST_NAME}" ]; then`,
        `  cat "$mdir/${DEPLOY_CURRENT_MANIFEST_NAME}"`,
        'elif [ -d "$mdir" ]; then',
        `  latest=$(ls -1 "$mdir"/*.txt 2>/dev/null | grep -v "/${DEPLOY_CURRENT_MANIFEST_NAME}$" | sort | tail -n 1 || true)`,
        '  if [ -n "$latest" ] && [ -f "$latest" ]; then cat "$latest"; fi',
        'fi',
      ].join('\n');
      const fallbackRes = await execSsh(conn, buildRemoteShellCommand(readManifestScript, [mdir], useSudo), {
        allowFailure: true,
        label: '读取外置仓发布清单',
      }).catch(() => ({ code: 1, stdout: '' }));
      if (fallbackRes.code === 0 && String(fallbackRes.stdout || '').trim()) {
        parsed.manifestText = String(fallbackRes.stdout || '').trim();
        break;
      }
    }
  }

  return parsed;
}

/**
 * 探测并解析当前部署目标生效的状态仓布局（优先目标持久化 stateRoot → 粘性旧仓 → 新仓；
 * 确认外置仓可写后自动将 stateRoot 固化写入数据库目标记录，彻底根治增删父目标导致漂移，#63）。
 */
export async function resolveActiveDeployStateLayout(
  conn,
  {
    realRoot,
    nginxInstance = null,
    realBaseRoot: providedRealBaseRoot = '',
    realHtmlRoot: providedRealHtmlRoot = '',
    useSudo = false,
    log = null,
    otherTargetRoots = [],
    target = null,
    pinnedStateRoot = '',
    persistStateRoot = true,
    readOnly = false,
  } = {}
) {
  let realBaseRoot = providedRealBaseRoot || '';
  let realHtmlRoot = providedRealHtmlRoot || '';
  if (nginxInstance && (!realBaseRoot || !realHtmlRoot)) {
    const toResolve = [];
    if (nginxInstance.baseRoot && !realBaseRoot) toResolve.push(nginxInstance.baseRoot);
    if (nginxInstance.htmlRoot && !realHtmlRoot) toResolve.push(nginxInstance.htmlRoot);
    if (toResolve.length > 0) {
      const resolved = await batchDetectRealRoots(conn, toResolve, useSudo).catch(() => toResolve);
      let idx = 0;
      if (nginxInstance.baseRoot && !realBaseRoot) {
        realBaseRoot = resolved[idx] || nginxInstance.baseRoot;
        idx += 1;
      }
      if (nginxInstance.htmlRoot && !realHtmlRoot) {
        realHtmlRoot = resolved[idx] || nginxInstance.htmlRoot;
      }
    }
  }

  const effectivePinned = String(pinnedStateRoot || target?.stateRoot || '').trim();
  const layoutParams = {
    realRoot,
    nginxInstance,
    realBaseRoot,
    realHtmlRoot,
    otherTargetRoots,
  };
  const { primary, legacyCandidates, allExternal } = resolveCandidateDeployStateLocations({
    ...layoutParams,
    pinnedStateRoot: effectivePinned,
  });

  // 迁移后的目标只沿用含当前真实目录 slug 的仓，避免在旧目录的固定仓里创建新目标。
  const hasPinnedLayout = primary.source === 'pinned-target-state';
  let candidate = hasPinnedLayout ? resolveDeployStateLocation(layoutParams) : primary;
  if (hasPinnedLayout || legacyCandidates.length > 0) {
    const stickyScript = [
      'for ldir in "$@"; do',
      '  if [ -d "$ldir" ]; then printf "USE_EXISTING\\t%s\\n" "$ldir"; exit 0; fi',
      'done',
      'exit 0',
    ].join('\n');
    const stickyRes = await execSsh(
      conn,
      buildRemoteShellCommand(
        stickyScript,
        allExternal.map((layout) => layout.targetStateDir),
        useSudo
      ),
      { allowFailure: true, label: '检测历史外置状态仓归属' }
    ).catch((error) => ({ code: 1, stderr: error.message }));
    if (stickyRes.code !== 0 && hasPinnedLayout) {
      throw new Error(`无法确认固定状态仓归属：${stickyRes.stderr || `退出码 ${stickyRes.code}`}`);
    }
    const matchedDir = stickyRes.code === 0 && String(stickyRes.stdout || '').match(/^USE_EXISTING\t(.+)$/m)?.[1];
    candidate = allExternal.find((layout) => layout.targetStateDir === matchedDir) || candidate;
  }
  if (candidate.mode !== 'external' || readOnly) {
    return {
      layout: candidate,
      casSupported: false,
      sameFs: true,
      hashTool: 'none',
      allExternalCandidates: allExternal,
    };
  }

  const probeResult = await execSsh(conn, buildProbeStateRootCommand(candidate, useSudo), {
    allowFailure: true,
    label: '探测外置状态仓可写性',
  }).catch((err) => ({ code: 1, stdout: '', stderr: err?.message || String(err) }));

  if (probeResult.code !== 0) {
    log?.('warn', `外置状态仓探测失败，已自动降级使用目录内嵌备份：${probeResult.stderr || `退出码 ${probeResult.code}`}`, 'upload');
    return {
      layout: toInlineStateLayout(candidate, 'probe-failed'),
      casSupported: false,
      sameFs: true,
      hashTool: 'none',
      allExternalCandidates: allExternal,
    };
  }

  const parsed = parseProbeStateRootOutput(probeResult.stdout);
  if (!parsed.writable) {
    log?.('warn', `外置状态仓 ${candidate.stateRoot} 不可写（${parsed.reason}），已自动降级使用目录内嵌备份`, 'upload');
    return {
      layout: toInlineStateLayout(candidate, parsed.reason),
      casSupported: false,
      sameFs: true,
      hashTool: parsed.hashTool,
      allExternalCandidates: allExternal,
    };
  }

  if (!parsed.casSupported) {
    log?.('warn', `外置状态仓已启用（${candidate.stateRoot}），但目标机缺少 sha256 工具，本次备份将回退普通复制模式`, 'upload');
  }

  // 首次建仓或发现粘性旧仓后，立即固化写入 deploy_targets.state_root，后续增删父目标均绝不漂移（#63）
  const targetId = Number(target?.id || 0);
  if (persistStateRoot && targetId > 0 && candidate.stateRoot && candidate.stateRoot !== effectivePinned) {
    await updateTargetStateRoot(targetId, candidate.stateRoot).catch(() => {});
    if (target && typeof target === 'object') {
      target.stateRoot = candidate.stateRoot;
    }
  }

  return {
    layout: candidate,
    casSupported: parsed.casSupported,
    sameFs: parsed.sameFs,
    hashTool: parsed.hashTool,
    allExternalCandidates: allExternal,
  };
}

/**
 * 远程批量解析路径真实规范路径（穿透软链接，支持尚不存在的子路径）。
 * 每行输出带序号前缀（如 <i>\t<path>），JS 端按序号解析，缺失或失败回退为原路径。
 * @param {Object} conn - SSH 连接
 * @param {string[]} paths - 待解析路径列表
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @returns {Promise<string[]>} 解析后的真实路径列表（与输入顺序严格对应）
 */
export async function batchDetectRealRoots(conn, paths = [], useSudo = false, options = {}) {
  if (!paths || !paths.length) return [];
  const script = [
    'idx=0',
    'for p in "$@"; do',
    '  out=""',
    '  if [ -d "$p" ]; then',
    '    out=$(cd -P "$p" 2>/dev/null && pwd -P) || out="$p"',
    '  else',
    '    dir="$(dirname "$p")"',
    '    base="$(basename "$p")"',
    '    if [ -d "$dir" ]; then',
    '      real_dir=$(cd -P "$dir" 2>/dev/null && pwd -P) || true',
    '      if [ -n "$real_dir" ]; then',
    '        if [ "$real_dir" = "/" ]; then',
    '          out="/$base"',
    '        else',
    '          out="$real_dir/$base"',
    '        fi',
    '      else',
    '        out="$p"',
    '      fi',
    '    else',
    '      out="$p"',
    '    fi',
    '  fi',
    '  if [ -z "$out" ]; then',
    '    out="$p"',
    '  fi',
    '  printf "%d\\t%s\\n" "$idx" "$out"',
    '  idx=$((idx + 1))',
    'done',
  ].join('\n');
  const result = await execSsh(conn, buildRemoteShellCommand(script, paths, useSudo), {
    allowFailure: true,
    signal: options?.signal,
    label: '批量探测路径真实映射',
  });
  if (result.code !== 0) {
    return [...paths];
  }
  const resultMap = new Map();
  const rawLines = (result.stdout || '').split(/\r?\n/);
  for (const line of rawLines) {
    if (!line) continue;
    const tabIndex = line.indexOf('\t');
    if (tabIndex !== -1) {
      const idx = Number(line.slice(0, tabIndex));
      const val = line.slice(tabIndex + 1).trim();
      if (!Number.isNaN(idx) && val) {
        resultMap.set(idx, val);
      }
    }
  }
  return paths.map((original, i) => resultMap.get(i) || original);
}

/**
 * 统一计算同物理服务器上任意目录对应的最外层部署锁根（发布、回滚、存储治理、孤儿清理共用，#63）。
 * @description
 * 1. 查询同物理机（host:port）全部团队的前端部署目标（`listPhysicalServerTargets`）；
 * 2. 经 `batchDetectRealRoots` 穿透软链接，统一使用真实规范路径参与祖先关系比对；
 * 3. 严格仅从「当前真实目录 ∪ 同物理机已纳管目标真实目录」中选取最外层锁根，不再混入非目标 htmlRoot，
 *    确保发布、回滚、存储治理对同一目录计算出 100% 一致的 lockRoot，同时保留无嵌套兄弟应用的并发发布能力。
 * @param {Object} conn - SSH 连接
 * @param {Object} params - 参数
 * @param {string} params.currentRoot - 当前待加锁目录（可为配置路径或已穿透真实路径）
 * @param {number} params.serverId - 服务器 ID
 * @param {number} [params.currentTargetId=0] - 当前目标 ID（可选，用于排除自身并输出 otherRealRootsMap）
 * @param {boolean} [params.useSudo=false] - 是否 sudo
 * @param {boolean} [params.alreadyResolved=false] - currentRoot 是否已穿透软链
 * @param {Array<Object>|null} [params.preloadedHostTargets=null] - 预加载的物理机目标列表（批量场景复用）
 * @param {Map<number, string>|null} [params.preloadedRealRootsMap=null] - 预加载的 targetId -> realRoot 映射
 * @param {Function|null} [params.log=null] - 日志函数
 * @param {string} [params.logStage='upload'] - 日志阶段
 * @param {AbortSignal} [params.signal] - 中止信号
 * @returns {Promise<{
 *   realRoot: string,
 *   lockRoot: string,
 *   candidateRoots: string[],
 *   allHostTargets: Array<Object>,
 *   otherRealRootsMap: Map<number, string>
 * }>}
 */
export async function resolveServerLockRoot(conn, params = {}) {
  const {
    currentRoot,
    serverId,
    currentTargetId = 0,
    useSudo = false,
    alreadyResolved = false,
    preloadedHostTargets = null,
    preloadedRealRootsMap = null,
    log = null,
    logStage = 'upload',
    signal,
  } = params;

  let allHostTargets = Array.isArray(preloadedHostTargets) ? preloadedHostTargets : [];
  if (!Array.isArray(preloadedHostTargets) && serverId) {
    try {
      allHostTargets = await listPhysicalServerTargets({ serverId });
    } catch (err) {
      log?.('warn', `查询物理服务器同宿主目标失败，降级使用逻辑服务器目标：${err.message || err}`, logStage);
      allHostTargets = await listTargets({ serverId }).catch(() => []);
    }
  }

  const otherTargets = allHostTargets.filter(
    (t) => t?.deployRoot && Number(t.id) !== Number(currentTargetId) && t.projectType !== 'backend'
  );
  const otherRealRootsMap = new Map();
  let realCurrentRoot = currentRoot;

  if (preloadedRealRootsMap instanceof Map && alreadyResolved) {
    otherTargets.forEach((t) => {
      otherRealRootsMap.set(t.id, preloadedRealRootsMap.get(t.id) || t.deployRoot);
    });
  } else {
    const toDetect = [];
    if (!alreadyResolved && currentRoot) toDetect.push(currentRoot);
    const otherStartIdx = toDetect.length;
    otherTargets.forEach((t) => toDetect.push(t.deployRoot));

    if (toDetect.length > 0) {
      try {
        const detected = await batchDetectRealRoots(conn, toDetect, useSudo, { signal });
        if (!alreadyResolved && currentRoot) {
          realCurrentRoot = detected[0] || currentRoot;
        }
        otherTargets.forEach((t, i) => {
          const rPath = detected[otherStartIdx + i] || t.deployRoot;
          otherRealRootsMap.set(t.id, rPath);
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        log?.('warn', `批量探测其他目标真实路径失败：${err.message || err}`, logStage);
        otherTargets.forEach((t) => {
          otherRealRootsMap.set(t.id, t.deployRoot);
        });
      }
    }
  }

  const candidateRoots = [realCurrentRoot, ...otherRealRootsMap.values()].filter(Boolean);
  const lockRoot = resolveTopmostLockRoot(realCurrentRoot, candidateRoots);
  return {
    realRoot: realCurrentRoot,
    lockRoot,
    candidateRoots,
    allHostTargets,
    otherRealRootsMap,
  };
}

/**
 * 清理部署根目录下过期的暂存与垃圾箱目录（超过 60 分钟）。
 * 必须在持有目录锁后、执行探测前调用。删除只针对 .yuyan-retiring-* 与 .yuyan-trash-* 前缀。
 * @param {Object} conn - SSH 连接
 * @param {string} rootPath - 部署真实根路径
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Function} [log] - 日志记录函数
 */
export async function cleanupExpiredStagingAndTrash(conn, rootPath, useSudo = false, log = null) {
  const script = [
    '# yuyan:prune-stale-staging',
    'root="$1"',
    'if [ -d "$root" ]; then',
    '  find "$root" -maxdepth 1 -mindepth 1 \\( -name ".yuyan-retiring-*" -o -name ".yuyan-trash-*" \\) -mmin +60 2>/dev/null | while IFS= read -r dir; do',
    '    base=$(basename "$dir")',
    '    case "$base" in',
    '      .yuyan-retiring-*|.yuyan-trash-*)',
    '        if rm -rf "$dir" 2>/dev/null; then',
    '          echo "cleaned: $base"',
    '        else',
    '          echo "failed: $base" >&2',
    '        fi',
    '        ;;',
    '    esac',
    '  done',
    'fi',
  ].join('\n');

  try {
    const result = await execSsh(conn, buildRemoteShellCommand(script, [rootPath], useSudo), {
      allowFailure: true,
      label: '清理过期暂存与垃圾箱目录',
    });
    if (result.code === 0 && result.stdout) {
      const cleaned = result.stdout
        .split(/\r?\n/)
        .filter((l) => l.startsWith('cleaned:'))
        .map((l) => l.replace('cleaned:', '').trim())
        .filter(Boolean);
      if (cleaned.length > 0 && typeof log === 'function') {
        log('info', `已清理 ${cleaned.length} 个过期暂存/垃圾箱目录：${cleaned.join('、')}`, 'cleanup');
      }
    } else if (result.code !== 0 && typeof log === 'function') {
      log('warn', `清理过期暂存目录异常（退出码 ${result.code}）：${result.stderr || ''}`, 'cleanup');
    }
  } catch (error) {
    if (typeof log === 'function') {
      log('warn', `清理过期暂存目录失败：${error.message || error}`, 'cleanup');
    }
  }
}

/**
 * 尽力清理远端 /tmp 下属于当前 SSH 用户、超过 120 分钟的残留部署临时文件（yuyan-deploy-*）。
 * 用于兜底租约丢失导致连接被销毁、finally 无法执行 rm 的残留清理。
 * @param {Object} conn - SSH 连接
 * @param {Function} [log] - 日志记录函数
 */
export async function cleanupExpiredRemoteDeployTempFiles(conn, log = null) {
  const cmd = `find /tmp -maxdepth 1 -type f -name 'yuyan-deploy-*' -user "$(id -un)" -mmin +120 -exec rm -f {} +`;
  try {
    await execSsh(conn, cmd, {
      allowFailure: true,
      label: '清理过期远程临时部署文件',
    });
  } catch (error) {
    if (typeof log === 'function') {
      log('warn', `清理过期远程临时部署文件失败：${error?.message || error}`, 'cleanup');
    }
  }
}

/** 远程目录锁被其他实例占用时的最长等待时间（毫秒，默认 10 分钟） */
export const DEFAULT_REMOTE_DEPLOY_LOCK_WAIT_MS = Math.max(
  0,
  Number(process.env.YUYAN_REMOTE_DEPLOY_LOCK_WAIT_MS ?? 10 * 60_000)
);

/** 本进程当前持有的远程目录锁 owner 字符串（用于识别本机旧进程遗留的锁） */
const heldRemoteDeployLockTokens = new Set();

/**
 * 判断远程锁持有者是否为本机已不存在的旧持有者（容器重启前遗留、本进程释放失败等）。
 * @description 同一进程内的远程写入都先经过进程内目录锁串行，因此「主机名相同、进程仍是自己或已退出、
 * 且不在本进程持有集合中」的 owner 一定是遗留锁，可以安全清理；主机名不同（其他实例）一律等待。
 * @param {string} ownerInfo 远程 owner 文件内容
 * @returns {boolean}
 */
export function isStaleLocalDeployLockOwner(ownerInfo) {
  const owner = String(ownerInfo || '').trim();
  if (!owner || heldRemoteDeployLockTokens.has(owner)) return false;
  if (!owner.startsWith(`host=${os.hostname()} `)) return false;
  const pid = Number(owner.match(/\bpid=(\d+)/)?.[1] || 0);
  if (!pid) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

/**
 * 尝试一次获取远程目录锁。
 * @param {Object} conn SSH 连接
 * @param {string} lockDir 锁目录
 * @param {string} ownerToken 持有者标识
 * @param {boolean} useSudo 是否 sudo
 * @returns {Promise<{ok: boolean, ownerInfo: string}>}
 */
async function tryAcquireRemoteDeployLockOnce(conn, lockDir, ownerToken, useSudo, signal) {
  const maxDescDepth = Math.max(6, Math.min(32, Number(process.env.YUYAN_REMOTE_LOCK_MAX_DEPTH || 12)));
  const script = [
    '# yuyan:deploy-lock',
    'set -u',
    'lock="$1"',
    'owner_str="$2"',
    'owner_file="$lock/owner"',
    'parent_dir=$(dirname "$lock")',
    '',
    'if [ ! -d "$parent_dir" ]; then',
    '  echo "LOCK_UNAVAILABLE: 锁父目录不存在 ($parent_dir)" >&2',
    '  exit 3',
    'fi',
    '',
    '# 判断任意锁目录是否仍活跃（未超过 120 分钟过期阈值）',
    'is_lock_stale() {',
    '  _l="$1"',
    '  _of="$_l/owner"',
    '  if [ -f "$_of" ]; then',
    '    find "$_of" -maxdepth 0 -mmin +120 2>/dev/null | grep -q .',
    '    return $?',
    '  fi',
    '  find "$_l" -maxdepth 0 -mmin +120 2>/dev/null | grep -q .',
    '  return $?',
    '}',
    '',
    'if [ -d "$lock" ]; then',
    '  if is_lock_stale "$lock"; then',
    '    rm -f "$owner_file" 2>/dev/null || true',
    '    rmdir "$lock" 2>/dev/null || true',
    '  fi',
    'fi',
    '',
    'mk_err=""',
    'if mk_err=$(mkdir "$lock" 2>&1); then',
    '  if ! printf \'%s\\n\' "$owner_str" > "$owner_file"; then',
    '    rmdir "$lock" 2>/dev/null || true',
    '    echo "LOCK_UNAVAILABLE: 写入持有者信息失败（请检查目录写权限）" >&2',
    '    exit 3',
    '  fi',
    '  # 双向父子锁互斥复查（#63）：跨进程或 cron 持祖先/子孙目录锁时自动退让并重试',
    '  conflict_lock=""',
    '  conflict_owner=""',
    '  # 1) 向上检查祖先目录（不含根目录 /）',
    '  anc=$(dirname "$parent_dir")',
    '  depth=0',
    '  while [ -n "$anc" ] && [ "$anc" != "/" ] && [ "$anc" != "$parent_dir" ] && [ "$depth" -lt 16 ]; do',
    '    anc_lock="$anc/.yuyan-deploy.lock"',
    '    if [ -d "$anc_lock" ]; then',
    '      if is_lock_stale "$anc_lock"; then',
    '        rm -f "$anc_lock/owner" 2>/dev/null || true',
    '        rmdir "$anc_lock" 2>/dev/null || true',
    '      else',
    '        conflict_lock="$anc_lock"',
    '        conflict_owner=$(cat "$anc_lock/owner" 2>/dev/null || echo "祖先目录锁")',
    '        break',
    '      fi',
    '    fi',
    '    next_anc=$(dirname "$anc")',
    '    [ "$next_anc" = "$anc" ] && break',
    '    anc="$next_anc"',
    '    depth=$((depth + 1))',
    '  done',
    '  # 2) 向下检查子孙目录（跳过隐藏元数据仓与 node_modules；若 mktemp 不可用绝不静默放行，立即释放锁退让）',
    '  if [ -z "$conflict_lock" ]; then',
    '    tmp_desc=$(mktemp 2>/dev/null || echo "")',
    '    if [ -z "$tmp_desc" ]; then',
    '      rm -f "$owner_file" 2>/dev/null || true',
    '      rmdir "$lock" 2>/dev/null || true',
    '      echo "LOCK_UNAVAILABLE: 无法创建子目录锁检查临时文件（/tmp 可能已满或只读），已拒绝并发加锁" >&2',
    '      exit 3',
    '    fi',
    `    find "$parent_dir" -mindepth 2 -maxdepth ${maxDescDepth} \\( -name ".yuyan-backups" -o -name ".yuyan-manifests" -o -name ".yuyan-state" -o -name "node_modules" \\) -prune -o -type d -name ".yuyan-deploy.lock" -print 2>/dev/null > "$tmp_desc" || true`,
    '    while IFS= read -r dlock; do',
    '      [ -n "$dlock" ] && [ -d "$dlock" ] || continue',
    '      [ "$dlock" = "$lock" ] && continue',
    '      if is_lock_stale "$dlock"; then',
    '        rm -f "$dlock/owner" 2>/dev/null || true',
    '        rmdir "$dlock" 2>/dev/null || true',
    '      else',
    '        conflict_lock="$dlock"',
    '        conflict_owner=$(cat "$dlock/owner" 2>/dev/null || echo "子目录锁")',
    '        break',
    '      fi',
    '    done < "$tmp_desc"',
    '    rm -f "$tmp_desc" 2>/dev/null || true',
    '  fi',
    '  if [ -n "$conflict_lock" ]; then',
    '    rm -f "$owner_file" 2>/dev/null || true',
    '    rmdir "$lock" 2>/dev/null || true',
    '    echo "LOCK_CONFLICT_NESTED: ${conflict_owner} (${conflict_lock})" >&2',
    '    exit 1',
    '  fi',
    '  exit 0',
    'elif [ -d "$lock" ]; then',
    '  cur_owner=$(cat "$owner_file" 2>/dev/null || echo "未知持有者")',
    '  echo "LOCK_FAILED: $cur_owner" >&2',
    '  exit 1',
    'else',
    '  echo "LOCK_UNAVAILABLE: ${mk_err:-无法创建锁目录}" >&2',
    '  exit 3',
    'fi',
  ].join('\n');

  const result = await execSsh(conn, buildRemoteShellCommand(script, [lockDir, ownerToken], useSudo), {
    allowFailure: true,
    signal,
    label: '获取远程部署目录锁',
  });
  if (result.code === 0) return { ok: true, retryable: false, nestedConflict: false, ownerInfo: '', reason: '' };
  const stderr = String(result.stderr || '').trim();
  const unavailableMatch = stderr.match(/LOCK_UNAVAILABLE:\s*(.+)/);
  if (unavailableMatch || result.code === 3) {
    return {
      ok: false,
      retryable: false,
      nestedConflict: false,
      ownerInfo: '',
      reason: unavailableMatch ? unavailableMatch[1].trim() : (stderr || `远程锁目录不可用（退出码 ${result.code}）`),
    };
  }
  const nestedMatch = stderr.match(/LOCK_CONFLICT_NESTED:\s*(.+)/);
  if (nestedMatch) {
    return { ok: false, retryable: true, nestedConflict: true, ownerInfo: nestedMatch[1].trim(), reason: '' };
  }
  const match = stderr.match(/LOCK_FAILED:\s*(.+)/);
  if (match) {
    return { ok: false, retryable: true, nestedConflict: false, ownerInfo: match[1].trim(), reason: '' };
  }
  return {
    ok: false,
    retryable: false,
    nestedConflict: false,
    ownerInfo: '',
    reason: stderr || String(result.stdout || '').trim() || `远程锁命令失败（退出码 ${result.code}）`,
  };
}

/**
 * 可被停止信号打断的等待。
 * @param {number} ms 毫秒
 * @param {AbortSignal} [signal] 停止信号
 * @returns {Promise<void>}
 */
function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('任务已停止'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('任务已停止'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * 获取远程前端部署目录锁（防多实例踩踏与父子目录并发冲突）。
 * 锁目录为 .yuyan-deploy.lock，在内部记录 owner 文件：host=<hostname> pid=<pid> record=<recordId> at=<ISO时间>。
 * 全程不用 rm -rf，使用 mkdir 原子加锁；如已有锁但 owner 超过 120 分钟未更新则尝试清理过期锁并重新竞争获取。
 * 同进程任务已由进程内目录锁串行（#61）；这里被占用时按退避重试等待（其他实例持有），
 * 本机旧进程遗留的锁直接清理，超过 waitTimeoutMs 仍拿不到才报错。
 * @param {Object} conn - SSH 连接
 * @param {string} deployRoot - 部署根目录（通常为最外层 lockRoot）
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Object} [options={}] - 配置选项
 * @param {number|string} [options.recordId] - 当前部署/回滚记录 ID
 * @param {Function} [options.log] - 日志记录函数
 * @param {number} [options.waitTimeoutMs] - 被其他实例占用时的最长等待（默认 10 分钟，0 表示不等待）
 * @param {number} [options.retryBaseMs=1000] - 首次重试间隔
 * @param {number} [options.retryMaxMs=10000] - 最大重试间隔
 * @param {AbortSignal} [options.signal] - 停止信号
 * @param {(ownerInfo: string) => void} [options.onWait] - 等待其他实例时回调
 * @returns {Promise<string>} ownerToken（用于释放锁时的校验）
 */
export async function acquireFrontendDeployLock(conn, deployRoot, useSudo = false, options = {}) {
  if (typeof useSudo === 'object') {
    options = useSudo;
    useSudo = options.useSudo || false;
  }
  const lockDir = path.posix.join(deployRoot, '.yuyan-deploy.lock');
  const recordId = options.recordId || 0;
  const ownerToken = `host=${os.hostname()} pid=${process.pid} record=${recordId} at=${new Date().toISOString()}`;
  const waitTimeoutMs = Math.max(0, Number(options.waitTimeoutMs ?? DEFAULT_REMOTE_DEPLOY_LOCK_WAIT_MS));
  const retryBaseMs = Math.max(10, Number(options.retryBaseMs ?? 1000));
  const retryMaxMs = Math.max(retryBaseMs, Number(options.retryMaxMs ?? 10_000));
  const log = typeof options.log === 'function' ? options.log : null;
  const deadline = Date.now() + waitTimeoutMs;
  let delay = retryBaseMs;
  let staleCleared = false;
  let waitingNotified = false;

  for (;;) {
    if (options.signal?.aborted) {
      throw options.signal.reason || createDeployStoppedError(options.signal);
    }
    let attempt;
    try {
      attempt = await tryAcquireRemoteDeployLockOnce(conn, lockDir, ownerToken, useSudo, options.signal);
    } catch (error) {
      if (options.signal?.aborted) {
        throw options.signal.reason || createDeployStoppedError(options.signal);
      }
      throw error;
    }
    if (attempt.ok) {
      heldRemoteDeployLockTokens.add(ownerToken);
      return ownerToken;
    }
    if (!attempt.retryable) {
      throw new Error(
        `无法获取远程部署目录锁（${lockDir}）：${attempt.reason || '目录不存在或无写权限'}。请检查目标部署目录及 SSH 用户权限`
      );
    }
    const ownerInfo = attempt.ownerInfo;
    if (!attempt.nestedConflict && !staleCleared && isStaleLocalDeployLockOwner(ownerInfo)) {
      staleCleared = true;
      log?.('warn', `远程部署目录锁由本机已结束的旧任务遗留（${ownerInfo}），已清理后重新获取`, 'upload');
      await releaseFrontendDeployLock(conn, deployRoot, ownerInfo, useSudo, log).catch(() => {});
      continue;
    }
    if (Date.now() + delay > deadline) {
      throw new Error(
        `无法获取远程部署目录锁（${lockDir} 已存在或无权创建）。当前持有者：${ownerInfo}。可能已有其他雨燕进程正在向该目录部署，请稍后重试`
      );
    }
    if (!waitingNotified) {
      waitingNotified = true;
      log?.('info', `远程部署目录锁被其他实例占用（${ownerInfo}），正在等待释放…`, 'upload');
      try {
        options.onWait?.(ownerInfo);
      } catch {}
    }
    const jitterMs = Math.floor(Math.random() * Math.min(200, delay));
    await sleepWithSignal(delay + jitterMs, options.signal);
    delay = Math.min(retryMaxMs, delay * 2);
  }
}

/**
 * 依次获取进程内等待型目录锁与远程目录锁（#61）。
 * @description 同进程的任务先在进程内锁上 FIFO 等待（可随停止信号取消），拿到后再取远程锁（防多实例）。
 * 返回的 release 先释放远程锁再释放进程内锁，必须在 finally 中调用。
 * @param {Object} conn SSH 连接
 * @param {Object} params 参数
 * @param {Object} params.server 服务器（用于锁键的 host:port）
 * @param {string} params.lockRoot 最外层部署目录
 * @param {boolean} params.useSudo 是否 sudo
 * @param {number|string} params.recordId 记录 ID
 * @param {Object} params.owner 持有者信息（projectName、targetId、operator、actionLabel）
 * @param {AbortSignal} [params.signal] 停止信号
 * @param {number} [params.waitTimeoutMs] 等待目录锁的最长时间（毫秒；未传时远程锁沿用默认 10 分钟）
 * @param {number} [params.retryBaseMs] 远程锁首次重试间隔（毫秒）
 * @param {number} [params.retryMaxMs] 远程锁最大重试间隔（毫秒）
 * @param {Function} [params.log] 日志函数
 * @param {string} [params.logStage='upload'] 日志阶段
 * @param {string} [params.waitHint] 等待提示补充说明
 * @param {(wait: {message: string, detail: string, holder: Object|null, position: number}) => void} [params.onWait] 等待回调
 * @returns {Promise<{waited: boolean, release: () => Promise<void>}>}
 */
export async function acquireDeployRootLocks(conn, params) {
  const {
    server,
    lockRoot,
    useSudo,
    recordId,
    owner,
    signal,
    waitTimeoutMs,
    retryBaseMs,
    retryMaxMs,
    log,
    logStage = 'upload',
    waitHint,
    onWait,
  } = params;
  const key = buildDeployRootLockKey(server, lockRoot);
  let waited = false;
  let lastHolderKey = '';
  const hasExplicitTimeout = waitTimeoutMs !== undefined && waitTimeoutMs !== null && Number.isFinite(Number(waitTimeoutMs));
  const normalizedWaitTimeoutMs = hasExplicitTimeout ? Math.max(0, Number(waitTimeoutMs)) : undefined;
  const startedAt = Date.now();
  const notifyWait = (holder, position) => {
    waited = true;
    const formatted = formatDeployRootLockWait({ holder, position, lockRoot, hint: waitHint });
    const holderKey = `${holder?.projectName || ''}|${holder?.recordId || ''}|${position}`;
    if (holderKey !== lastHolderKey) {
      lastHolderKey = holderKey;
      log?.('info', `${formatted.message} ${formatted.detail}`, logStage);
    }
    try {
      onWait?.({ ...formatted, holder, position });
    } catch {}
  };
  let releaseLocal;
  let localTimeoutController = null;
  let localTimeoutTimer = null;
  let onExternalAbort = null;
  try {
    let localSignal = signal;
    if (hasExplicitTimeout) {
      localTimeoutController = new AbortController();
      if (signal?.aborted) {
        localTimeoutController.abort(signal.reason);
      } else {
        onExternalAbort = () => localTimeoutController.abort(signal?.reason);
        signal?.addEventListener?.('abort', onExternalAbort, { once: true });
        localTimeoutTimer = setTimeout(() => {
          localTimeoutController.abort(
            new Error(`等待同服务器目录锁超时（${lockRoot}，已超过 ${Math.ceil(normalizedWaitTimeoutMs / 1000)} 秒），请待其他任务完成后重试`)
          );
        }, normalizedWaitTimeoutMs);
      }
      localSignal = localTimeoutController.signal;
    }
    releaseLocal = await acquireDeployRootLock(key, {
      owner,
      signal: localSignal,
      onWait: ({ holder, position }) => notifyWait(holder, position),
    });
  } catch (error) {
    if (signal?.aborted) throw createDeployStoppedError(signal);
    throw error;
  } finally {
    if (localTimeoutTimer) clearTimeout(localTimeoutTimer);
    if (onExternalAbort) signal?.removeEventListener?.('abort', onExternalAbort);
  }
  let lockToken = '';
  try {
    throwIfDeployStopped(signal);
    if (waited) log?.('info', `已获得同服务器目录锁（${lockRoot}），继续执行`, logStage);
    const remainingRemoteTimeoutMs = hasExplicitTimeout
      ? Math.max(0, normalizedWaitTimeoutMs - (Date.now() - startedAt))
      : undefined;
    lockToken = await acquireFrontendDeployLock(conn, lockRoot, useSudo, {
      recordId,
      log,
      signal,
      ...(remainingRemoteTimeoutMs !== undefined ? { waitTimeoutMs: remainingRemoteTimeoutMs } : {}),
      ...(retryBaseMs !== undefined ? { retryBaseMs } : {}),
      ...(retryMaxMs !== undefined ? { retryMaxMs } : {}),
      onWait: (ownerInfo) => notifyWait({ projectName: `其他雨燕实例（${ownerInfo}）` }, 1),
    });
  } catch (error) {
    releaseLocal();
    throw error;
  }
  let released = false;
  return {
    waited,
    async release() {
      if (released) return;
      released = true;
      try {
        await releaseFrontendDeployLock(conn, lockRoot, lockToken, useSudo, log).catch(() => {});
      } finally {
        releaseLocal();
      }
    },
  };
}

/**
 * 释放远程前端部署目录锁。
 * 先比对 owner 文件内容，完全一致才执行 rm -f owner && rmdir lock；不一致则不删并记录 warn。全程不用 rm -rf。
 * @param {Object} conn - SSH 连接
 * @param {string} deployRoot - 部署根目录
 * @param {string} [ownerToken] - 获取锁时返回的 ownerToken
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Function} [log] - 日志记录函数
 */
export async function releaseFrontendDeployLock(conn, deployRoot, ownerToken = '', useSudo = false, log = null) {
  if (typeof ownerToken === 'boolean') {
    useSudo = ownerToken;
    ownerToken = '';
  }

  if (ownerToken) heldRemoteDeployLockTokens.delete(ownerToken);
  const lockDir = path.posix.join(deployRoot, '.yuyan-deploy.lock');
  const script = [
    '# yuyan:deploy-lock',
    'set -u',
    'lock="$1"',
    'expected_owner="$2"',
    'owner_file="$lock/owner"',
    '',
    'if [ ! -d "$lock" ]; then',
    '  exit 0',
    'fi',
    '',
    'if [ -f "$owner_file" ]; then',
    '  actual_owner=$(cat "$owner_file" 2>/dev/null || echo "")',
    '  if [ -n "$expected_owner" ] && [ "$actual_owner" != "$expected_owner" ]; then',
    '    echo "OWNER_MISMATCH: actual=[$actual_owner] expected=[$expected_owner]" >&2',
    '    exit 2',
    '  fi',
    '  rm -f "$owner_file" && rmdir "$lock"',
    '  exit 0',
    'else',
    '  echo "OWNER_FILE_MISSING: $lock/owner not found" >&2',
    '  exit 2',
    'fi',
  ].join('\n');

  try {
    const result = await execSsh(conn, buildRemoteShellCommand(script, [lockDir, ownerToken || ''], useSudo), {
      allowFailure: true,
      label: '释放远程部署目录锁',
    });
    if (result.code === 2) {
      const stderr = (result.stderr || '').trim();
      const msg = stderr.includes('OWNER_FILE_MISSING')
        ? `释放部署目录锁警告：未找到持有者信息文件，未删除锁（${lockDir}，${stderr}）`
        : `释放部署目录锁失败：锁持有者与预期不一致，未删除锁（${lockDir}，${stderr}）`;
      if (typeof log === 'function') {
        log('warn', msg, 'cleanup');
      } else {
        console.warn(`[Deploy] ${msg}`);
      }
    }
  } catch (err) {
    if (typeof log === 'function') {
      log('warn', `释放部署目录锁时发生异常：${err.message || err}`, 'cleanup');
    }
  }
}

/**
 * 生成备份部署目录命令。
 * 遵循白名单显式拷贝原则，通过 "$@" 传入需备份条目，逐项校验存在且备份前检查可用磁盘空间。
 * @param {Object|string} target - 部署目标或部署路径
 * @param {string} backupPath - 备份目录
 * @param {string[]} [protectedSubDirs=[]] - 保留的顶层子目录
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Object} [options={}] - 配置选项
 * @returns {string} 远程命令
 */
export function buildBackupDeployRootCommand(target, backupPath, protectedSubDirs = [], useSudo = false, options = {}) {
  const rootPath = typeof target === 'object' ? target.deployRoot : target;
  const {
    isOverlayUpload = true,
    kind = isOverlayUpload ? BACKUP_KINDS.entryOnly : BACKUP_KINDS.full,
    namesToBackup = null,
    hashedDirs = DEFAULT_HASHED_ASSET_DIRS,
  } = options;

  const reservedSet = new Set(RESERVED_DEPLOY_ENTRIES);
  const protectedSet = new Set(protectedSubDirs.filter(isValidEntryName));
  const hashedSet = new Set(hashedDirs.filter(isValidEntryName));

  // Node 侧前置过滤（双保险）
  const names = (Array.isArray(namesToBackup) ? namesToBackup : [])
    .filter(isValidEntryName)
    .filter((n) => !reservedSet.has(n) && !protectedSet.has(n))
    .filter((n) => (kind === BACKUP_KINDS.entryOnly ? !hashedSet.has(n) : true));

  // 列表以换行包裹，供 Shell 安全匹配
  const protectedListStr = '\n' + protectedSubDirs.filter(isValidEntryName).join('\n') + '\n';
  const hashedListStr = '\n' + hashedDirs.filter(isValidEntryName).join('\n') + '\n';

  const script = [
    'set -eu',
    'root="$1"',
    'backup="$2"',
    'kind="$3"',
    'protected_list="$4"',
    'hashed_list="$5"',
    'shift 5',
    '',
    'nl=\'',
    '\'',
    '',
    'mkdir -p "$backup"',
    `printf '%s\\n' "$kind" > "$backup/${BACKUP_KIND_FILE_NAME}"`,
    `: > "$backup/${BACKUP_NAMES_FILE_NAME}"`,
    '',
    'if [ "$#" -gt 0 ]; then',
    '  needed_kb=0',
    '  for name in "$@"; do',
    '    case "$name" in ""|"."|".."|"*"|".*"|*/*|".yuyan-backups"|".yuyan-manifests") continue ;; esac',
    '    case "$protected_list" in *"$nl$name$nl"*) continue ;; esac',
    '    if [ "$kind" = "entry-only" ]; then',
    '      case "$hashed_list" in *"$nl$name$nl"*) continue ;; esac',
    '    fi',
    '    if [ -e "$root/$name" ] || [ -L "$root/$name" ]; then',
    '      size=$(du -sk "$root/$name" 2>/dev/null | awk \'{print $1}\')',
    '      case "$size" in \'\'|*[!0-9]*) size=0 ;; esac',
    '      needed_kb=$((needed_kb + size))',
    '    fi',
    '  done',
    '',
    '  required_kb=$((needed_kb * 11 / 10 + 10240))',
    '  avail_kb=$(df -Pk "$backup" 2>/dev/null | awk \'NR==2 {print $4}\')',
    '  case "$avail_kb" in \'\'|*[!0-9]*) avail_kb=0 ;; esac',
    '  if [ "$avail_kb" -gt 0 ] && [ "$avail_kb" -lt "$required_kb" ]; then',
    '    echo "磁盘空间不足：备份需要至少 $((required_kb / 1024))MB（含安全冗余），当前磁盘剩余 $((avail_kb / 1024))MB" >&2',
    '    exit 1',
    '  fi',
    '',
    '  for name in "$@"; do',
    '    case "$name" in ""|"."|".."|"*"|".*"|*/*|".yuyan-backups"|".yuyan-manifests") continue ;; esac',
    '    case "$protected_list" in *"$nl$name$nl"*) continue ;; esac',
    '    if [ "$kind" = "entry-only" ]; then',
    '      case "$hashed_list" in *"$nl$name$nl"*) continue ;; esac',
    '    fi',
    '    if [ -e "$root/$name" ] || [ -L "$root/$name" ]; then',
    '      if ! cp -a "$root/$name" "$backup/$name"; then',
    '        echo "备份条目失败：$name" >&2',
    '        exit 1',
    '      fi',
    '      if [ ! -e "$backup/$name" ] && [ ! -L "$backup/$name" ]; then',
    '        echo "校验备份条目失败，目标未生成：$name" >&2',
    '        exit 1',
    '      fi',
    `      printf '%s\\n' "$name" >> "$backup/${BACKUP_NAMES_FILE_NAME}"`,
    '    fi',
    '  done',
    'fi',
    '',
    // full 和 entry-only 统一保存当时的发布清单（优先外置仓，兜底内嵌目录）
    `ext_manifest_dir=${shellQuote(String(options.manifestDir || ''))}`,
    `legacy_manifest_dir="$root/${DEPLOY_MANIFEST_DIR_NAME}"`,
    'current_manifest=""',
    `if [ -n "$ext_manifest_dir" ] && [ -f "$ext_manifest_dir/${DEPLOY_CURRENT_MANIFEST_NAME}" ]; then`,
    `  current_manifest="$ext_manifest_dir/${DEPLOY_CURRENT_MANIFEST_NAME}"`,
    'elif [ -n "$ext_manifest_dir" ] && [ -d "$ext_manifest_dir" ]; then',
    `  latest=$(ls -1 "$ext_manifest_dir"/*.txt 2>/dev/null | grep -v "/${DEPLOY_CURRENT_MANIFEST_NAME}$" | sort | tail -n 1 || true)`,
    '  if [ -n "$latest" ] && [ -f "$latest" ]; then current_manifest="$latest"; fi',
    'fi',
    'if [ -z "$current_manifest" ]; then',
    `  if [ -f "$legacy_manifest_dir/${DEPLOY_CURRENT_MANIFEST_NAME}" ]; then`,
    `    current_manifest="$legacy_manifest_dir/${DEPLOY_CURRENT_MANIFEST_NAME}"`,
    '  elif [ -d "$legacy_manifest_dir" ]; then',
    `    latest=$(ls -1 "$legacy_manifest_dir"/*.txt 2>/dev/null | grep -v "/${DEPLOY_CURRENT_MANIFEST_NAME}$" | sort | tail -n 1 || true)`,
    '    if [ -n "$latest" ] && [ -f "$latest" ]; then current_manifest="$latest"; fi',
    '  fi',
    'fi',
    'if [ -n "$current_manifest" ] && [ -f "$current_manifest" ]; then',
    `  cp -a "$current_manifest" "$backup/${BACKUP_MANIFEST_FILE_NAME}"`,
    'fi',
  ].join('\n');

  return buildRemoteShellCommand(script, [rootPath, backupPath, kind, protectedListStr, hashedListStr, ...names], useSudo);
}

/**
 * 生成清理部署目录命令。
 * 仅对明确给出的 deleteNames 列表逐个执行 rm -rf，严禁使用盲目通配或 find 清空。
 * @param {Object|string} target - 部署目标或部署路径
 * @param {string[]} [deleteNames=[]] - 待删除的顶层条目名单
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @returns {string} 远程命令
 */
export function buildClearDeployRootCommand(target, deleteNames = [], useSudo = false) {
  const rootPath = typeof target === 'object' ? target.deployRoot : target;
  const script = [
    'set -eu',
    'root="$1"',
    'shift 1',
    'for name in "$@"; do',
    '  case "$name" in ""|"."|".."|"*"|".*"|*/*|".yuyan-backups"|".yuyan-manifests") continue ;; esac',
    '  if [ -e "$root/$name" ] || [ -L "$root/$name" ]; then',
    '    if ! rm -rf "$root/$name"; then',
    '      echo "清理条目失败：$name" >&2',
    '      exit 1',
    '    fi',
    '    if [ -e "$root/$name" ] || [ -L "$root/$name" ]; then',
    '      echo "校验清理条目失败，文件仍存在：$name" >&2',
    '      exit 1',
    '    fi',
    '  fi',
    'done',
  ].join('\n');

  const safeNames = (deleteNames || []).filter(
    (name) => isValidEntryName(name) && !isReservedDeployEntry(name)
  );

  return buildRemoteShellCommand(script, [rootPath, ...safeNames], useSudo);
}

/**
 * 生成暂存待清理条目的远程 shell 命令。
 * 采用同文件系统暂存重命名（Staging Rename）策略：在部署根目录内创建 .yuyan-retiring-<releaseName>，
 * 逐个将待删除条目原子移动到暂存目录；如果任何一项移动失败，自动捕获退出并在 trap 中执行反向回退恢复现场。
 * 全程绝不使用 rm -rf，回退失败或暂存区非空时保留并报错。
 * @param {Object|string} target - 部署目标或部署路径
 * @param {string[]} [deleteNames=[]] - 待暂存的条目名单
 * @param {string} releaseName - 发布版本号
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @returns {string} 远程命令
 */
export function buildStagedRetireCommand(target, deleteNames = [], releaseName, useSudo = false) {
  const rootPath = typeof target === 'object' ? target.deployRoot : target;
  const stagingName = `.yuyan-retiring-${releaseName}`;
  const script = [
    '# yuyan:staged-retire',
    'set -eu',
    'root="$1"',
    'staging="$root/$2"',
    'shift 2',
    'mkdir -p "$staging"',
    '',
    'rollback_on_error() {',
    '  err=$?',
    '  trap - EXIT',
    '  set +e',
    '  echo "暂存旧条目失败（退出码 ${err}），正在反向还原已移动条目..." >&2',
    '  rollback_failed=0',
    '  for name in "$@"; do',
    '    case "$name" in ""|"."|".."|"*"|".*"|*/*|".yuyan-backups"|".yuyan-manifests"|".yuyan-deploy.lock"|".yuyan-retiring-"*|".yuyan-trash-"*) continue ;; esac',
    '    if [ -e "$staging/$name" ] || [ -L "$staging/$name" ]; then',
    '      if [ ! -e "$root/$name" ] && [ ! -L "$root/$name" ]; then',
    '        if ! mv -- "$staging/$name" "$root/$name" 2>/dev/null; then',
    '          echo "反向还原条目失败：$name" >&2',
    '          rollback_failed=1',
    '        fi',
    '      fi',
    '    fi',
    '  done',
    '  if ! rmdir "$staging" 2>/dev/null; then',
    '    echo "暂存区仍有未还原条目，已保留：$staging" >&2',
    '  fi',
    '  if [ "$err" -ne 0 ]; then',
    '    exit "$err"',
    '  elif [ "$rollback_failed" -ne 0 ]; then',
    '    exit 1',
    '  fi',
    '}',
    'trap \'rollback_on_error "$@"\' EXIT',
    '',
    'for name in "$@"; do',
    '  case "$name" in ""|"."|".."|"*"|".*"|*/*|".yuyan-backups"|".yuyan-manifests"|".yuyan-deploy.lock"|".yuyan-retiring-"*|".yuyan-trash-"*) continue ;; esac',
    '  if [ -e "$root/$name" ] || [ -L "$root/$name" ]; then',
    '    if [ -e "$staging/$name" ] || [ -L "$staging/$name" ]; then',
    '      echo "暂存区已存在同名冲突条目：$name" >&2',
    '      exit 1',
    '    fi',
    '    if ! mv -- "$root/$name" "$staging/$name"; then',
    '      echo "移动条目到暂存区失败：$name" >&2',
    '      exit 1',
    '    fi',
    '  fi',
    'done',
    '',
    'trap - EXIT',
  ].join('\n');

  const safeNames = (deleteNames || []).filter(
    (name) => isValidEntryName(name) && !isReservedDeployEntry(name)
  );

  return buildRemoteShellCommand(script, [rootPath, stagingName, ...safeNames], useSudo);
}

/**
 * 生成从暂存区还原旧条目的远程 shell 命令（用于发布失败后现场恢复）。
 * 对每个条目名，若 root 下已有同名项（新上传产物），先挪入 .yuyan-trash-<releaseName>，
 * 再把暂存区中的旧条目挪回部署根；随后清理垃圾箱（允许且仅允许在此处针对 trash 目录执行 rm -rf）；
 * 最后 rmdir 暂存区，若非空则保留并报错。
 * @param {Object|string} target - 部署目标或部署路径
 * @param {string} releaseName - 发布版本号
 * @param {string[]} [names=[]] - 需还原的条目名单
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @returns {string} 远程命令
 */
export function buildRestoreFromStagingCommand(target, releaseName, names = [], useSudo = false) {
  const rootPath = typeof target === 'object' ? target.deployRoot : target;
  const script = [
    '# yuyan:restore-from-staging',
    'set -eu',
    'root="$1"',
    'staging="$root/.yuyan-retiring-$2"',
    'trash="$root/.yuyan-trash-$2"',
    'shift 2',
    'rm -rf "$trash" 2>/dev/null || true',
    'mkdir -p "$trash"',
    '',
    'failed=0',
    'for name in "$@"; do',
    '  case "$name" in ""|"."|".."|"*"|".*"|*/*|".yuyan-backups"|".yuyan-manifests"|".yuyan-deploy.lock"|".yuyan-retiring-"*|".yuyan-trash-"*) continue ;; esac',
    '  if [ -e "$staging/$name" ] || [ -L "$staging/$name" ]; then',
    '    if [ -e "$root/$name" ] || [ -L "$root/$name" ]; then',
    '      if ! mv -- "$root/$name" "$trash/$name" 2>/dev/null; then',
    '        echo "移动新产物到垃圾箱失败：$name" >&2',
    '        failed=1',
    '        continue',
    '      fi',
    '    fi',
    '    if ! mv -- "$staging/$name" "$root/$name" 2>/dev/null; then',
    '      echo "从暂存区还原条目失败：$name" >&2',
    '      failed=1',
    '    fi',
    '  fi',
    'done',
    '',
    'rm -rf "$trash" 2>/dev/null || true',
    '',
    'if [ -d "$staging" ]; then',
    '  if ! rmdir "$staging" 2>/dev/null; then',
    '    echo "暂存区仍有未还原条目，已保留：$staging" >&2',
    '    failed=1',
    '  fi',
    'fi',
    '',
    'if [ "$failed" -ne 0 ]; then',
    '  exit 1',
    'fi',
  ].join('\n');

  const safeNames = (names || []).filter(
    (name) => isValidEntryName(name) && !isReservedDeployEntry(name)
  );

  return buildRemoteShellCommand(script, [rootPath, releaseName, ...safeNames], useSudo);
}

/**
 * 生成清理退休暂存目录的远程 shell 命令。
 * @param {Object|string} target - 部署目标或部署路径
 * @param {string} releaseName - 发布版本号
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @returns {string} 远程命令
 */
export function buildPurgeStagedRetireCommand(target, releaseName, useSudo = false) {
  const rootPath = typeof target === 'object' ? target.deployRoot : target;
  const stagingName = `.yuyan-retiring-${releaseName}`;
  const script = [
    'set -eu',
    'root="$1"',
    'staging="$root/$2"',
    'if [ -d "$staging" ]; then',
    '  rm -rf "$staging"',
    'fi',
  ].join('\n');
  return buildRemoteShellCommand(script, [rootPath, stagingName], useSudo);
}

/**
 * 生成从备份恢复部署目录命令。
 * 按 restoreNames 与 removeNames 精确恢复，避免覆盖已保护的子应用，并在失败时中止。
 * @param {Object|string} target - 部署目标或部署路径
 * @param {string} backupPath - 备份目录
 * @param {string[]} [protectedSubDirs=[]] - 保留的顶层子目录
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Object} [options={}] - 配置选项
 * @returns {string} 远程命令
 */
export function buildRestoreDeployRootCommand(target, backupPath, protectedSubDirs = [], useSudo = false, options = {}) {
  const rootPath = typeof target === 'object' ? target.deployRoot : target;
  const restoreNames = options.restoreNames || options.plan?.restoreNames || [];
  const removeNames = options.removeNames || options.plan?.removeNames || [];
  const isEntryOnly = options.isEntryOnly ?? (options.plan?.kind === BACKUP_KINDS.entryOnly);

  const reservedSet = new Set(RESERVED_DEPLOY_ENTRIES);
  const protectedSet = new Set(protectedSubDirs.filter(isValidEntryName));

  const validRemove = removeNames
    .filter(isValidEntryName)
    .filter((n) => !reservedSet.has(n) && !protectedSet.has(n));
  const validRestore = restoreNames
    .filter(isValidEntryName)
    .filter((n) => !reservedSet.has(n) && !protectedSet.has(n));

  const protectedListStr = '\n' + protectedSubDirs.filter(isValidEntryName).join('\n') + '\n';
  const removeListStr = '\n' + validRemove.join('\n') + '\n';

  const script = [
    'set -eu',
    'root="$1"',
    'backup="$2"',
    'is_entry_only="$3"',
    'remove_count="$4"',
    'protected_list="$5"',
    'remove_list="$6"',
    'shift 6',
    '',
    'nl=\'',
    '\'',
    '',
    '# 1. 恢复前严格预检：任何条目缺失或冲突直接退出，绝不进入删除阶段',
    'idx=0',
    'for name in "$@"; do',
    '  idx=$((idx + 1))',
    '  if [ "$idx" -le "$remove_count" ]; then',
    '    continue',
    '  fi',
    '  case "$name" in ""|"."|".."|"*"|".*"|*/*|".yuyan-backups"|".yuyan-manifests") continue ;; esac',
    '  case "$protected_list" in *"$nl$name$nl"*) continue ;; esac',
    '  case "$remove_list" in',
    '    *"$nl$name$nl"*) in_remove=1 ;;',
    '    *) in_remove=0 ;;',
    '  esac',
    '  if [ "$in_remove" = "0" ] && { [ -e "$root/$name" ] || [ -L "$root/$name" ]; }; then',
    '    echo "恢复前目标仍存在：$name" >&2',
    '    exit 1',
    '  fi',
    '  if [ ! -e "$backup/$name" ] && [ ! -L "$backup/$name" ]; then',
    '    echo "备份里缺少条目：${name}，已停止恢复，部署目录没有改动" >&2',
    '    exit 1',
    '  fi',
    'done',
    '',
    '# 2. 预检全部通过后，移除旧条目',
    'idx=0',
    'for name in "$@"; do',
    '  idx=$((idx + 1))',
    '  if [ "$idx" -gt "$remove_count" ]; then',
    '    break',
    '  fi',
    '  case "$name" in ""|"."|".."|"*"|".*"|*/*|".yuyan-backups"|".yuyan-manifests") continue ;; esac',
    '  case "$protected_list" in *"$nl$name$nl"*) continue ;; esac',
    '  if [ -e "$root/$name" ] || [ -L "$root/$name" ]; then',
    '    if ! rm -rf "$root/$name"; then',
    '      echo "移除旧条目失败：$name" >&2',
    '      exit 1',
    '    fi',
    '  fi',
    'done',
    '',
    '# 3. 逐个拷回恢复条目',
    'idx=0',
    'for name in "$@"; do',
    '  idx=$((idx + 1))',
    '  if [ "$idx" -le "$remove_count" ]; then',
    '    continue',
    '  fi',
    '  case "$name" in ""|"."|".."|"*"|".*"|*/*|".yuyan-backups"|".yuyan-manifests") continue ;; esac',
    '  case "$protected_list" in *"$nl$name$nl"*) continue ;; esac',
    '  if [ -e "$backup/$name" ] || [ -L "$backup/$name" ]; then',
    '    if ! cp -a "$backup/$name" "$root/$name"; then',
    '      echo "恢复条目失败：$name" >&2',
    '      exit 1',
    '    fi',
    '    if [ ! -e "$root/$name" ] && [ ! -L "$root/$name" ]; then',
    '      echo "校验恢复条目失败，文件未生成：$name" >&2',
    '      exit 1',
    '    fi',
    '  fi',
    'done',
    '',
    // 恢复时只要备份里有 .manifest.txt，就写回当前生效的清单目录（优先外置仓，回退内嵌）
    `target_manifest_dir=${shellQuote(String(options.manifestDir || ''))}`,
    `if [ -z "$target_manifest_dir" ]; then target_manifest_dir="$root/${DEPLOY_MANIFEST_DIR_NAME}"; fi`,
    `if [ -f "$backup/${BACKUP_MANIFEST_FILE_NAME}" ]; then`,
    '  mkdir -p "$target_manifest_dir"',
    `  cp -a "$backup/${BACKUP_MANIFEST_FILE_NAME}" "$target_manifest_dir/${DEPLOY_CURRENT_MANIFEST_NAME}"`,
    'fi',
  ].join('\n');

  const args = [
    rootPath,
    backupPath,
    isEntryOnly ? '1' : '0',
    String(validRemove.length),
    protectedListStr,
    removeListStr,
    ...validRemove,
    ...validRestore,
  ];

  return buildRemoteShellCommand(script, args, useSudo);
}

/**
 * 探测远程备份并规划恢复条目。
 * @param {Object} conn - SSH 连接
 * @param {Object|string} target - 部署目标或路径
 * @param {string} backupPath - 备份目录
 * @param {string[]} [protectedSubDirs=[]] - 当前需保护的子目录
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Object} [options={}] - 配置选项
 * @returns {Promise<Object>} 规划结果
 */
/**
 * 生成探测远程备份元信息的远程 Shell 命令。
 * @param {string} rootPath - 部署根目录
 * @param {string} backupPath - 备份目录
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @returns {string} 远程命令
 */
export function buildDetectBackupRestorePlanCommand(rootPath, backupPath, useSudo = false, options = {}) {
  const externalManifestDir = String(options.manifestDir || '');
  const detectScript = [
    'set -eu',
    'root="$1"',
    'backup="$2"',
    'ext_manifest_dir="$3"',
    'if [ ! -d "$backup" ]; then',
    '  echo "===BACKUP_EXISTS===0"',
    '  exit 0',
    'fi',
    'echo "===BACKUP_EXISTS===1"',
    'echo "===BACKUP_KIND==="',
    `if [ -f "$backup/${BACKUP_KIND_FILE_NAME}" ]; then cat "$backup/${BACKUP_KIND_FILE_NAME}"; fi`,
    'echo "===BACKUP_NAMES==="',
    `if [ -f "$backup/${BACKUP_NAMES_FILE_NAME}" ]; then`,
    '  echo "HAS_BACKUP_NAMES=1"',
    `  cat "$backup/${BACKUP_NAMES_FILE_NAME}"`,
    'else',
    '  echo "HAS_BACKUP_NAMES=0"',
    'fi',
    'echo "===END_BACKUP_NAMES==="',
    'printf \'===BACKUP_ENTRIES===\\n\'',
    'for f in "$backup"/* "$backup"/.*; do',
    '  name="${f##*/}"',
    '  case "$name" in ""|"."|".."|"*"|".*") continue ;; esac',
    '  [ -e "$f" ] || [ -L "$f" ] || continue',
    '  printf \'%s\\0\' "$name"',
    'done',
    'printf \'\\n===END_BACKUP_ENTRIES===\\n\'',
    'printf \'===BACKUP_DIRS===\\n\'',
    'for f in "$backup"/* "$backup"/.*; do',
    '  name="${f##*/}"',
    '  case "$name" in ""|"."|".."|"*"|".*") continue ;; esac',
    '  [ -d "$f" ] || continue',
    '  printf \'%s\\0\' "$name"',
    'done',
    'printf \'\\n===END_BACKUP_DIRS===\\n\'',
    'echo "===BACKUP_MANIFEST==="',
    `if [ -f "$backup/${BACKUP_MANIFEST_FILE_NAME}" ]; then cat "$backup/${BACKUP_MANIFEST_FILE_NAME}"; fi`,
    'echo "===END_BACKUP_MANIFEST==="',
    'printf \'===ROOT_ENTRIES===\\n\'',
    'for f in "$root"/* "$root"/.*; do',
    '  name="${f##*/}"',
    '  case "$name" in ""|"."|".."|"*"|".*") continue ;; esac',
    '  [ -e "$f" ] || [ -L "$f" ] || continue',
    '  printf \'%s\\0\' "$name"',
    'done',
    'printf \'\\n===END_ROOT_ENTRIES===\\n\'',
    'printf \'===ROOT_DIRS===\\n\'',
    'for f in "$root"/* "$root"/.*; do',
    '  name="${f##*/}"',
    '  case "$name" in ""|"."|".."|"*"|".*") continue ;; esac',
    '  [ -d "$f" ] || continue',
    '  printf \'%s\\0\' "$name"',
    'done',
    'printf \'\\n===END_ROOT_DIRS===\\n\'',
    'echo "===CURRENT_MANIFEST==="',
    `if [ -n "$ext_manifest_dir" ] && [ -f "$ext_manifest_dir/${DEPLOY_CURRENT_MANIFEST_NAME}" ]; then`,
    `  cat "$ext_manifest_dir/${DEPLOY_CURRENT_MANIFEST_NAME}"`,
    `elif [ -f "$root/${DEPLOY_MANIFEST_DIR_NAME}/${DEPLOY_CURRENT_MANIFEST_NAME}" ]; then`,
    `  cat "$root/${DEPLOY_MANIFEST_DIR_NAME}/${DEPLOY_CURRENT_MANIFEST_NAME}"`,
    'fi',
    'echo "===END_CURRENT_MANIFEST==="',
  ].join('\n');

  return buildRemoteShellCommand(detectScript, [rootPath, backupPath, externalManifestDir], useSudo);
}

/**
 * 解析探测远程备份元信息的输出并生成恢复规划。
 * @param {string} stdout - 命令标准输出
 * @param {Object} [options={}] - 配置选项
 * @returns {Object} 规划结果
 */
export function parseDetectBackupRestorePlanOutput(stdout, options = {}) {
  const {
    rootPath = '',
    backupPath = '',
    protectedSubDirs = [],
    extraRemoveNames = [],
    hashedDirs = DEFAULT_HASHED_ASSET_DIRS,
    log = null,
  } = options;

  if (stdout.includes('===BACKUP_EXISTS===0')) {
    throw new Error(`备份目录不存在或已被删除：${backupPath}，已停止恢复，部署目录没有改动`);
  }

  const parseSection = (startMarker, endMarker) => {
    const sIdx = stdout.indexOf(startMarker);
    if (sIdx === -1) return '';
    const start = sIdx + startMarker.length;
    if (!endMarker) return stdout.slice(start);
    const eIdx = stdout.indexOf(endMarker, start);
    return eIdx === -1 ? stdout.slice(start) : stdout.slice(start, eIdx);
  };

  const backupKindRaw = parseSection('===BACKUP_KIND===\n', '===BACKUP_NAMES===').trim();
  const backupNamesBlock = parseSection('===BACKUP_NAMES===\n', '\n===END_BACKUP_NAMES===');
  const backupEntriesBlock = parseSection('===BACKUP_ENTRIES===\n', '\n===END_BACKUP_ENTRIES===');
  const backupDirsBlock = parseSection('===BACKUP_DIRS===\n', '\n===END_BACKUP_DIRS===');
  const backupManifestRaw = parseSection('===BACKUP_MANIFEST===\n', '===END_BACKUP_MANIFEST===').trim();
  const rootEntriesBlock = parseSection('===ROOT_ENTRIES===\n', '\n===END_ROOT_ENTRIES===');
  const rootDirsBlock = parseSection('===ROOT_DIRS===\n', '\n===END_ROOT_DIRS===');
  const currentManifestRaw = parseSection('===CURRENT_MANIFEST===\n', '===END_CURRENT_MANIFEST===').trim();

  const backupKind = [
    BACKUP_KINDS.casFull,
    BACKUP_KINDS.casEntryOnly,
    BACKUP_KINDS.entryOnly,
    BACKUP_KINDS.full,
  ].includes(backupKindRaw)
    ? backupKindRaw
    : BACKUP_KINDS.full;

  let backupNames = null;
  let discardedNamesCount = 0;
  if (backupNamesBlock.startsWith('HAS_BACKUP_NAMES=1')) {
    backupNames = [];
    const lines = backupNamesBlock.split('\n').slice(1);
    for (const line of lines) {
      if (line === '') continue;
      if (isValidEntryName(line)) {
        backupNames.push(line);
      } else {
        discardedNamesCount += 1;
      }
    }
  }

  const backupTopEntries = [];
  if (backupEntriesBlock) {
    const parts = backupEntriesBlock.split('\0');
    if (parts.length > 0 && parts[parts.length - 1] === '') {
      parts.pop();
    }
    for (const name of parts) {
      if (isValidEntryName(name)) {
        backupTopEntries.push(name);
      } else {
        discardedNamesCount += 1;
      }
    }
  }

  const backupDirs = [];
  if (backupDirsBlock) {
    const parts = backupDirsBlock.split('\0');
    if (parts.length > 0 && parts[parts.length - 1] === '') {
      parts.pop();
    }
    for (const name of parts) {
      if (isValidEntryName(name)) {
        backupDirs.push(name);
      }
    }
  }

  const existingNames = [];
  if (rootEntriesBlock) {
    const parts = rootEntriesBlock.split('\0');
    if (parts.length > 0 && parts[parts.length - 1] === '') {
      parts.pop();
    }
    for (const name of parts) {
      if (isValidEntryName(name)) {
        existingNames.push(name);
      } else {
        discardedNamesCount += 1;
      }
    }
  }

  const existingDirs = [];
  if (rootDirsBlock) {
    const parts = rootDirsBlock.split('\0');
    if (parts.length > 0 && parts[parts.length - 1] === '') {
      parts.pop();
    }
    for (const name of parts) {
      if (isValidEntryName(name)) {
        existingDirs.push(name);
      }
    }
  }

  if (discardedNamesCount > 0 && log) {
    log('warn', `探测恢复备份元信息时忽略了 ${discardedNamesCount} 个非法条目名称`, 'cleanup');
  }

  const backupManifestTopNames = manifestTopNames(backupManifestRaw);
  const currentManifestTopNames = manifestTopNames(currentManifestRaw);

  const plan = planRestore({
    backupKind,
    backupNames,
    backupTopEntries,
    backupDirs,
    backupManifestTopNames,
    currentManifestTopNames,
    existingNames,
    existingDirs,
    protectedNames: protectedSubDirs,
    extraRemoveNames,
    hashedDirs,
  });

  return {
    ...plan,
    backupPath,
    rootPath,
  };
}

/**
 * 探测远程备份并规划恢复条目。
 * @param {Object} conn - SSH 连接
 * @param {Object|string} target - 部署目标或路径
 * @param {string} backupPath - 备份目录
 * @param {string[]} [protectedSubDirs=[]] - 当前需保护的子目录
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Object} [options={}] - 配置选项
 * @returns {Promise<Object>} 规划结果
 */
export async function detectBackupRestorePlan(conn, target, backupPath, protectedSubDirs = [], useSudo = false, options = {}) {
  const rootPath = options.realRoot || (typeof target === 'object' ? target.deployRoot : target);
  const extInfo = parseExternalBackupPath(backupPath);
  const manifestDir = options.manifestDir || options.stateLayout?.manifestDir || (extInfo.isExternal ? path.posix.join(extInfo.targetStateDir, 'manifests') : '');
  const cmd = buildDetectBackupRestorePlanCommand(rootPath, backupPath, useSudo, { manifestDir });
  const result = await execSsh(conn, cmd, { label: '探测恢复备份元信息', allowFailure: true });
  if (result.code !== 0) {
    throw new Error(`探测恢复备份失败（退出码 ${result.code}）：${result.stderr || result.stdout || '未知错误'}`);
  }
  return parseDetectBackupRestorePlanOutput(String(result.stdout || ''), {
    rootPath,
    backupPath,
    protectedSubDirs,
    extraRemoveNames: options.extraRemoveNames || [],
    hashedDirs: options.hashedDirs || resolveDeployRetentionPolicy(typeof target === 'object' ? target : {}).hashedAssetDirs,
    log: options.log,
  });
}

/**
 * 生成回滚前静态资源完整性预检命令。
 * @param {Object} target - 部署目标
 * @param {string} backupPath - 备份目录
 * @param {string[]} [hashedDirs=DEFAULT_HASHED_ASSET_DIRS] - 带哈希目录
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @returns {string} 远程命令
 */
export function buildPreflightCheckRollbackCommand(target, backupPath, hashedDirs = DEFAULT_HASHED_ASSET_DIRS, useSudo = false) {
  const dirCasePatterns = hashedDirs.map((dir) => `${dir}/*|${dir}`).join('|');
  const script = [
    'set -eu',
    'root="$1"',
    'backup="$2"',
    `kind_file="$backup/${BACKUP_KIND_FILE_NAME}"`,
    'if [ ! -f "$kind_file" ]; then echo "kind=full missing_count=0"; exit 0; fi',
    'kind=$(cat "$kind_file" | tr -d "[:space:]")',
    `if [ "$kind" != "${BACKUP_KINDS.entryOnly}" ]; then echo "kind=$kind missing_count=0"; exit 0; fi`,
    `manifest_file="$backup/${BACKUP_MANIFEST_FILE_NAME}"`,
    'if [ ! -f "$manifest_file" ]; then echo "kind=entry-only missing_count=-1 error=missing_manifest"; exit 0; fi',
    'tmp_missing=$(mktemp)',
    'cleanup() { rm -f "$tmp_missing"; }',
    'trap cleanup EXIT',
    'while IFS= read -r rel; do',
    '  case "$rel" in ""|/*|*../*|../*|.*|*/.*) continue ;; esac',
    `  case "$rel" in ${dirCasePatterns})`,
    '    if [ ! -f "$root/$rel" ] && [ ! -d "$root/$rel" ]; then',
    '      echo "$rel" >> "$tmp_missing"',
    '    fi',
    '    ;;',
    '  esac',
    'done < "$manifest_file"',
    'missing_count=$(wc -l < "$tmp_missing" | tr -d " ")',
    'if [ "$missing_count" -gt 0 ]; then',
    '  echo "kind=entry-only missing_count=$missing_count"',
    '  echo "===MISSING_FILES==="',
    '  head -n 20 "$tmp_missing"',
    'else',
    '  echo "kind=entry-only missing_count=0"',
    'fi',
  ].join('\n');

  return buildRemoteShellCommand(script, [target.deployRoot, backupPath], useSudo);
}

/**
 * 回滚前校验备份归属与资源完整性，部署目标须传入已解析的真实路径。
 * @param {Object} conn - SSH 连接
 * @param {Object} target - 部署目标
 * @param {string} backupPath - 备份目录
 * @param {(level: string, message: string, stage?: string) => void} log - 日志函数
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {string[]} [hashedDirs=DEFAULT_HASHED_ASSET_DIRS] - 带哈希目录
 * @param {Object} [options={}] - 预检选项
 * @param {string[]} [options.extraInlineRoots=[]] - 兼容早期内嵌备份的当前配置路径
 * @returns {Promise<{ passed: boolean, kind: string, missingCount: number }>}
 */
export async function preflightCheckRollback(conn, target, backupPath, log, useSudo = false, hashedDirs = null, options = {}) {
  if (!backupPathBelongsToDeployRoot(backupPath, target.deployRoot, options.extraInlineRoots)) {
    throw new Error('回滚预检失败：备份不属于当前部署目录，请选择当前目录的发布记录');
  }

  const effectiveHashedDirs = Array.isArray(hashedDirs) && hashedDirs.length > 0
    ? hashedDirs
    : resolveDeployRetentionPolicy(target || {}).hashedAssetDirs;
  const extInfo = parseExternalBackupPath(backupPath);
  const objectsDir = options.objectsDir || extInfo.objectsDir || options.stateLayout?.objectsDir || '';

  log('info', `正在执行回滚前静态资源完整性预检：${backupPath}`, 'validate');
  const command = objectsDir
    ? buildCasPreflightCheckRollbackCommand({
        rootPath: target.deployRoot,
        backupPath,
        objectsDir,
        hashedDirs: effectiveHashedDirs,
        useSudo,
      })
    : buildPreflightCheckRollbackCommand(target, backupPath, effectiveHashedDirs, useSudo);
  const result = await execSsh(conn, command, {
    allowFailure: true,
    label: '回滚资源完整性预检',
  });

  const stdout = String(result.stdout || '').trim();
  const kindMatch = stdout.match(/kind=([a-zA-Z0-9_-]+)/);
  const countMatch = stdout.match(/missing_count=(-?\d+)/);
  const errorMatch = stdout.match(/error=([a-zA-Z0-9_-]+)/);
  const kind = kindMatch ? kindMatch[1] : 'unknown';
  const missingCount = countMatch ? Number(countMatch[1]) : 0;
  const errorType = errorMatch ? errorMatch[1] : '';

  if (missingCount === -1) {
    const detail = errorType === 'missing_cas_index'
      ? '未找到 CAS 快照索引文件（.cas-index.tsv）'
      : '未找到依赖清单文件（.manifest.txt）';
    throw new Error(`回滚预检失败：该备份快照损坏，${detail}，无法保证回滚安全性`);
  }

  if (missingCount > 0) {
    const missingIndex = stdout.indexOf('===MISSING_FILES===');
    let missingPreview = '';
    if (missingIndex !== -1) {
      missingPreview = stdout
        .slice(missingIndex + '===MISSING_FILES==='.length)
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 10)
        .join('、');
    }
    const errMessage = `回滚预检失败：备份所依赖的静态资源或备份对象缺失（共缺失 ${missingCount} 个文件${missingPreview ? `，例如：${missingPreview}` : ''}）。为避免页面出现白屏故障，已终止回滚。建议重新构建并发布该版本。`;
    log('error', errMessage, 'validate');
    throw new Error(errMessage);
  }

  log('success', `回滚预检通过：备份类型 [${kind}]，依赖静态资源完好`, 'validate');
  return { passed: true, kind, missingCount: 0 };
}

/**
 * 从远程备份恢复部署根目录（自动兼容历史 cp -a 备份与新 CAS 去重快照）。
 * @param {Object} conn - SSH 连接
 * @param {Object} target - 部署目标
 * @param {string} backupPath - 备份目录
 * @param {string} label - 操作标签
 * @param {string[]} protectedSubDirs - 保留的顶层子目录
 * @param {boolean} useSudo - 是否使用 sudo
 * @param {Object} [options={}] - 配置选项
 * @returns {Promise<boolean>} 是否恢复成功
 */
async function restoreDeployRootFromBackup(conn, target, backupPath, label, protectedSubDirs = [], useSudo = false, options = {}) {
  if (!backupPath) return false;
  try {
    const plan = await detectBackupRestorePlan(conn, target, backupPath, protectedSubDirs, useSudo, options);
    if (plan.warningMessage && options.log) {
      options.log('warn', plan.warningMessage, 'cleanup');
    }
    if (plan.skippedOldBackupNames?.length && options.log) {
      options.log(
        'info',
        `旧备份里有未识别的项，没有自动恢复，如需要可手动从 ${backupPath}/${plan.skippedOldBackupNames.join('、')} 拷回`,
        'cleanup'
      );
    }
    const rootPath = options.realRoot || (typeof target === 'object' ? target.deployRoot : target);
    const extInfo = parseExternalBackupPath(backupPath);
    const objectsDir = options.objectsDir || options.stateLayout?.objectsDir || extInfo.objectsDir || '';
    const manifestDir = options.manifestDir || options.stateLayout?.manifestDir || (extInfo.isExternal ? path.posix.join(extInfo.targetStateDir, 'manifests') : '');

    const cmd = isCasBackupKind(plan.kind) && objectsDir
      ? buildCasRestoreDeployRootCommand({
          rootPath,
          backupPath,
          objectsDir,
          manifestDir,
          protectedSubDirs,
          restoreNames: plan.restoreNames,
          removeNames: plan.removeNames,
          useSudo,
        })
      : buildRestoreDeployRootCommand(target, backupPath, protectedSubDirs, useSudo, {
          restoreNames: plan.restoreNames,
          removeNames: plan.removeNames,
          isEntryOnly: isEntryOnlyBackupKind(plan.kind),
          manifestDir,
        });
    const result = await execSsh(conn, cmd, {
      allowFailure: true,
      label,
    });
    return result.code === 0;
  } catch (error) {
    if (options.log) {
      options.log('error', `从备份恢复部署根目录失败：${error?.message || error}`, 'cleanup');
    }
    return false;
  }
}

/**
 * 按三维保留策略（份数 + 去重物理容量 + TTL，硬保底留最新 1 份）清理远程备份目录，并在外置仓启用时顺带触发轻量对象池 GC。
 * @param {Object} conn - SSH 连接
 * @param {Object} target - 部署目标
 * @param {(level: string, message: string, stage?: string) => void} log - 日志函数
 * @param {boolean} [useSudo=false] - 是否使用 sudo
 * @param {Object} [options={}] - 扩展选项（stateLayout 等）
 * @returns {Promise<{ ok: boolean, deletedCount: number, survivingCount: number, effectiveBytes: number, deletedPaths: string[], survivingPaths: string[] }>}
 */
async function pruneRemoteBackups(conn, target, log, useSudo = false, options = {}) {
  const policy = resolveDeployRetentionPolicy(target);
  const layout = options.stateLayout || null;
  const primaryBackupRoot = layout?.backupRoot || path.posix.join(target.deployRoot, LEGACY_BACKUP_DIR_NAME);
  const legacyBackupRoot = layout?.mode === 'external' ? layout.legacyBackupRoot : '';

  const command = buildPruneBackupsCommand({
    primaryBackupRoot,
    legacyBackupRoot,
    keepCount: policy.backupKeepCount,
    maxSizeMb: policy.backupMaxSizeMb,
    ttlDays: policy.backupTtlDays,
    minKeepCount: policy.minKeepCount,
    useSudo,
  });

  const policyDesc = [
    `最多 ${policy.backupKeepCount} 份`,
    policy.backupMaxSizeMb > 0 ? `上限 ${policy.backupMaxSizeMb}MB` : '空间不限',
    policy.backupTtlDays > 0 ? `${policy.backupTtlDays} 天` : '时间不限',
  ].join(' / ');

  const result = await execSsh(conn, command, {
    allowFailure: true,
    label: `执行备份保留策略（${policyDesc}）`,
  });

  if (result.code !== 0) {
    log('warn', `备份保留策略执行失败，本次不隐藏旧回滚入口：${result.stderr || result.stdout || `退出码 ${result.code}`}`, 'cleanup');
    return { ok: false, deletedCount: 0, survivingCount: 0, effectiveBytes: 0, deletedPaths: [], survivingPaths: [] };
  }

  const parsed = parsePruneBackupsOutput(result.stdout);
  const mbText = `${(parsed.effectiveBytes / (1024 * 1024)).toFixed(1)} MB`;
  log(
    'info',
    `已执行备份保留策略（${policyDesc}，硬保底留 1 份）：淘汰 ${parsed.deletedCount} 份，保留 ${parsed.survivingCount} 份（有效占用约 ${mbText}）`,
    'cleanup'
  );

  // 若启用了外置状态仓且本次有淘汰或对象池存在，顺带触发一次带 10 分钟宽限期的轻量对象池 GC
  if (layout?.mode === 'external' && layout.stateRoot) {
    try {
      const gcRes = await execSsh(
        conn,
        buildCasObjectPoolGcCommand(layout.stateRoot, { graceMinutes: DEFAULT_CAS_GC_GRACE_MINUTES, useSudo }),
        { allowFailure: true, label: '回收外置仓孤儿备份对象' }
      );
      if (gcRes.code === 0) {
        const gc = parseCasGcOutput(gcRes.stdout);
        if (gc.deletedObjects > 0) {
          log(
            'info',
            `外置对象池 GC 完成：回收 ${gc.deletedObjects} 个孤儿对象，释放 ${(gc.freedBytes / (1024 * 1024)).toFixed(2)} MB（活跃对象 ${gc.liveObjects} 个）`,
            'cleanup'
          );
        }
      }
    } catch {
      // GC 异常绝不阻断发布或回滚主流程
    }
  }

  return { ok: true, ...parsed };
}

/**
 * 同步清理本地发布记录中的失效回滚引用（优先按远程实际淘汰/存活路径精确对齐）。
 * @param {number} targetId - 部署目标 ID
 * @param {(level: string, message: string, stage?: string) => void} log - 日志函数
 * @param {Object} [target=null] - 部署目标对象
 * @param {Object|null} [pruneOutcome=null] - 远程 pruneRemoteBackups 返回结果
 */
async function pruneLocalBackupReferences(targetId, log, target = null, pruneOutcome = null) {
  let result;
  if (pruneOutcome && pruneOutcome.ok && (Array.isArray(pruneOutcome.survivingPaths) || Array.isArray(pruneOutcome.deletedPaths))) {
    result = await syncTargetBackupReferences(targetId, {
      deletedPaths: pruneOutcome.deletedPaths || [],
      survivingPaths: pruneOutcome.survivingPaths || null,
    });
  } else {
    const { backupKeepCount: keepCount } = resolveDeployRetentionCounts(target || { id: targetId });
    result = await pruneTargetBackupReferences(targetId, keepCount);
  }
  if (result.clearedRecords > 0) {
    log('info', `已精确隐藏 ${result.clearedRecords} 条已淘汰/失效记录的回滚入口`, 'cleanup');
  }
  return result;
}

/**
 * 清理项目超过保留数量的发布记录
 * @param {number} projectId - 项目 ID
 * @param {(level: string, message: string, stage?: string) => void} log - 日志函数
 */
async function pruneLocalRecords(projectId, log) {
  const keepCount = Math.max(1, Number(DEPLOY_RECORD_KEEP_PER_PROJECT || 20));
  const result = await pruneProjectRecords(projectId, keepCount);
  if (result.deletedRecords > 0) {
    log('info', `已清理 ${result.deletedRecords} 条旧发布记录，当前项目最多保留最近 ${keepCount} 条`, 'cleanup');
  }
  return result;
}

/**
 * 执行 Nginx 配置文件语法校验
 * @param {Object} conn - SSH 连接
 * @param {Object} server - 服务器
 * @returns {Promise<Object>} 校验结果
 */
export async function runNginxTest(conn, server, nginxInstance) {
  return execSsh(conn, buildNginxCommand(server, nginxInstance, 'test'), { label: getNginxCommandLabel(server, nginxInstance, 'test') });
}

/**
 * 执行 Nginx 重载
 * @param {Object} conn - SSH 连接
 * @param {Object} server - 服务器
 * @returns {Promise<Object>} 重载结果
 */
export async function reloadNginx(conn, server, nginxInstance) {
  return execSsh(conn, buildNginxCommand(server, nginxInstance, 'reload'), { label: getNginxCommandLabel(server, nginxInstance, 'reload') });
}

/**
 * 测试服务器连接
 * @param {number} serverId - 服务器 ID
 * @returns {Promise<Object>} 测试结果
 */
export async function testServer(serverId) {
  const server = await getServerWithCredential(serverId);
  if (!server) throw new Error('服务器不存在');
  return withSsh(server, async (conn) => {
    const result = await execSsh(conn, 'echo yuyan-ops-ready && whoami', { label: '连接测试' });
    return {
      success: true,
      output: result.stdout.trim(),
    };
  });
}

/**
 * 计算 Nginx 配置读写使用的有效 sudo 设置（与保存时一致）。
 * @param {Object} server - 服务器
 * @param {Object|null} nginxInstance - Nginx 实例
 * @returns {boolean} 是否使用 sudo
 */
function resolveNginxConfUseSudo(server, nginxInstance) {
  return Boolean(nginxInstance?.useSudo ?? server?.useSudo);
}

/**
 * 校验并返回可编辑配置路径，未配置时报错。
 * @param {Object} target - 部署目标
 * @param {Object|null} nginxInstance - Nginx 实例
 * @returns {string} 配置文件路径
 */
function requireEditableNginxConfPath(target, nginxInstance) {
  const confPath = resolveEditableNginxConfPath(target, nginxInstance);
  if (!confPath) {
    throw Object.assign(new Error('部署目标未配置 Nginx 配置文件路径'), { statusCode: 400, code: 'NGINX_CONF_PATH_INVALID' });
  }
  return confPath;
}

/**
 * 读取 Nginx 配置文件（sudo 感知，与写入一致；sudo 不可用时回退普通读取）
 * @param {number} targetId - 部署目标 ID
 * @returns {Promise<{content: string, path: string, sha256: string, exists: boolean, encodingWarning: boolean}>} 配置内容
 */
export async function readNginxConfig(targetId) {
  const deployStartedAt = Date.now();
  const { target, server, nginxInstance } = await getTargetContext(targetId);
  const confPath = requireEditableNginxConfPath(target, nginxInstance);
  const useSudo = resolveNginxConfUseSudo(server, nginxInstance);
  return withSsh(server, async (conn) => {
    const result = await readRemoteTextSafe(conn, { filePath: confPath, useSudo, maxBytes: NGINX_CONF_MAX_BYTES, allowMissing: true });
    return {
      path: confPath,
      content: result.content,
      sha256: result.sha256,
      exists: result.exists,
      encodingWarning: result.encodingWarning,
    };
  });
}

/**
 * 读取部署目标对应的 Nginx 配置中央快照（只读、不连 SSH，与 readNginxConfig 共用路径解析）。
 * @param {number} targetId - 部署目标 ID
 * @returns {Promise<Object>} 快照详情
 */
export async function getTargetNginxCentralSnapshot(targetId) {
  const deployStartedAt = Date.now();
  const { target, server, nginxInstance } = await getTargetContext(targetId);
  const confPath = requireEditableNginxConfPath(target, nginxInstance);
  return readNginxConfigSnapshot({ serverId: server.id, filePath: confPath, teamId: target.team_id });
}

/**
 * 列出 Nginx 配置文件历史备份（路径只由服务端解析）。
 * @param {number} targetId - 部署目标 ID
 * @returns {Promise<Object>} 历史列表与当前文件摘要
 */
export async function listNginxConfigHistory(targetId) {
  const deployStartedAt = Date.now();
  const { target, server, nginxInstance } = await getTargetContext(targetId);
  const confPath = requireEditableNginxConfPath(target, nginxInstance);
  const useSudo = resolveNginxConfUseSudo(server, nginxInstance);
  return withSsh(server, async (conn) => {
    const list = await listRemoteBackups(conn, { confPath, useSudo });
    const current = await readRemoteTextSafe(conn, { filePath: confPath, useSudo, maxBytes: NGINX_CONF_MAX_BYTES, allowMissing: true });
    return {
      path: confPath,
      dir: list.dir,
      base: list.base,
      keep: resolveNginxConfigBackupKeep(),
      items: list.items,
      truncated: list.truncated,
      current: { exists: current.exists, sha256: current.sha256, size: current.size },
    };
  });
}

/**
 * 读取单个历史备份内容。
 * @param {number} targetId - 部署目标 ID
 * @param {string} name - 备份文件名（严格校验，不接受路径）
 * @returns {Promise<Object>} 历史版本内容
 */
export async function readNginxConfigHistoryItem(targetId, name) {
  const deployStartedAt = Date.now();
  const { target, server, nginxInstance } = await getTargetContext(targetId);
  const confPath = requireEditableNginxConfPath(target, nginxInstance);
  // 先做词法校验，非法文件名不建立 SSH 连接
  assertSafeBackupName(resolveBackupLocation(confPath).base, name);
  const useSudo = resolveNginxConfUseSudo(server, nginxInstance);
  return withSsh(server, (conn) => readRemoteBackup(conn, { confPath, name, useSudo }));
}

/**
 * 构建保存失败的结构化错误：保留原始报错文本（前端 nginx -t 解析依赖它），附带阶段与回滚结果。
 * @param {Error} error - 原始错误
 * @param {Object} details - 结构化信息
 * @returns {Error} 业务错误
 */
function buildNginxSaveError(error, details) {
  const wrapped = new Error(error?.message || String(error));
  wrapped.statusCode = 400;
  wrapped.code = details.stage === 'reload' ? 'NGINX_RELOAD_FAILED' : 'NGINX_TEST_FAILED';
  wrapped.details = details;
  return wrapped;
}

/**
 * 把备份恢复回配置文件（sudo 感知）；原文件写入前不存在时删除新文件。
 * @param {Object} conn - SSH 连接
 * @param {Object} params - 参数
 * @returns {Promise<{ rolledBack: boolean, rollbackError: string }>} 回滚结果
 */
async function rollbackNginxConfigWrite(conn, { confPath, backupPath, existed, skipped, useSudo }) {
  if (skipped) return { rolledBack: true, rollbackError: '' };
  const sudo = useSudo ? 'sudo -n ' : '';
  if (backupPath) {
    const result = await execSsh(conn, `${sudo}cp ${shellQuote(backupPath)} ${shellQuote(confPath)}`, {
      allowFailure: true,
      label: '恢复 Nginx 配置文件备份',
    });
    return { rolledBack: result.code === 0, rollbackError: result.code === 0 ? '' : String(result.stderr || result.stdout || `退出码 ${result.code}`).trim() };
  }
  if (!existed) {
    const result = await execSsh(conn, `${sudo}rm -f ${shellQuote(confPath)}`, { allowFailure: true, label: '清理新建的 Nginx 配置文件' });
    return { rolledBack: result.code === 0, rollbackError: result.code === 0 ? '' : String(result.stderr || `退出码 ${result.code}`).trim() };
  }
  return { rolledBack: false, rollbackError: '写入前备份失败，没有可用于回滚的备份文件' };
}

/**
 * 在已建立的 SSH 连接上执行「写入 → nginx -t → reload」，任一阶段失败都回滚（#43 P1-2 方案 A）。
 * @param {Object} conn - SSH 连接
 * @param {Object} params - 参数
 * @param {Object} params.server - 服务器
 * @param {Object|null} params.nginxInstance - Nginx 实例
 * @param {string} params.confPath - 配置文件路径
 * @param {Object} params.payload - 保存参数 { content, reload, expectedSha256 }
 * @returns {Promise<Object>} 保存结果
 */
export async function performNginxConfigSave(conn, { server, nginxInstance, confPath, payload }) {
  const useSudo = resolveNginxConfUseSudo(server, nginxInstance);
  const content = typeof payload?.content === 'string' ? payload.content : '';
  const expectedSha256 = typeof payload?.expectedSha256 === 'string' ? payload.expectedSha256.trim().toLowerCase() : '';

  // 1. 乐观锁：调用方声明了打开时的基线摘要时，线上已被改动则拒绝覆盖（老客户端不传则跳过）
  if (expectedSha256) {
    const current = await readRemoteTextSafe(conn, { filePath: confPath, useSudo, maxBytes: NGINX_CONF_MAX_BYTES, allowMissing: true });
    if (current.sha256 !== expectedSha256) {
      const conflict = new Error('线上 Nginx 配置在你打开之后已被修改，请先查看差异再决定是否覆盖');
      conflict.statusCode = 409;
      conflict.code = 'NGINX_CONF_CHANGED';
      conflict.details = { path: confPath, currentContent: current.content, currentSha256: current.sha256, exists: current.exists };
      throw conflict;
    }
  }

  // 2. 写入（含备份、内容相同跳过、清理旧备份）
  const effectiveServer = { ...server, useSudo };
  const { backupPath = '', skipped = false, existed = true } = await writeRemoteTextWithBackup(conn, effectiveServer, confPath, content);
  const rollbackParams = { confPath, backupPath, existed, skipped, useSudo };

  // 3. nginx -t，失败回滚
  let testResult;
  try {
    testResult = await runNginxTest(conn, server, nginxInstance);
  } catch (error) {
    const { rolledBack, rollbackError } = await rollbackNginxConfigWrite(conn, rollbackParams);
    throw buildNginxSaveError(error, {
      stage: 'test',
      rolledBack,
      unchanged: skipped,
      reason: String(error?.message || ''),
      backupPath,
      rollbackError,
    });
  }

  // 4. reload，失败同样回滚，并再校验一次恢复后的配置
  let reloadOutput = '';
  if (payload?.reload !== false) {
    try {
      const reloadResult = await reloadNginx(conn, server, nginxInstance);
      reloadOutput = `${reloadResult.stdout || ''}${reloadResult.stderr || ''}`.trim();
    } catch (error) {
      const { rolledBack, rollbackError } = await rollbackNginxConfigWrite(conn, rollbackParams);
      let restoreTestOk = false;
      let restoreTestOutput = '';
      if (rolledBack && !skipped) {
        try {
          const retest = await runNginxTest(conn, server, nginxInstance);
          restoreTestOk = true;
          restoreTestOutput = `${retest.stdout || ''}${retest.stderr || ''}`.trim();
        } catch (retestError) {
          restoreTestOutput = String(retestError?.message || '');
        }
      }
      throw buildNginxSaveError(error, {
        stage: 'reload',
        rolledBack,
        unchanged: skipped,
        reason: String(error?.message || ''),
        backupPath,
        rollbackError,
        restoreTestOk: skipped ? true : restoreTestOk,
        restoreTestOutput,
      });
    }
  }

  return {
    success: true,
    backupPath,
    skipped,
    testOutput: `${testResult.stdout || ''}${testResult.stderr || ''}`.trim(),
    reloadOutput,
  };
}

/**
 * 保存 Nginx 配置文件并可选重载
 * @param {number} targetId - 部署目标 ID
 * @param {Object} payload - 保存参数 { content, reload, expectedSha256, restoredFrom }
 * @returns {Promise<Object>} 保存结果（含新的线上摘要 sha256）
 */
export async function saveNginxConfig(targetId, payload) {
  const deployStartedAt = Date.now();
  const { target, server, nginxInstance } = await getTargetContext(targetId);
  const confPath = requireEditableNginxConfPath(target, nginxInstance);
  const testHooks = getTestHooks();
  const effectiveWithSsh = testHooks?.withSsh || withSsh;
  return withNginxConfigWriteLock(server, () => effectiveWithSsh(server, async (conn) => {
    const result = await performNginxConfigSave(conn, { server, nginxInstance, confPath, payload });
    let snapshotContent = typeof payload?.content === 'string' ? payload.content : '';
    let finalSha256 = computeContentSha256(snapshotContent);
    // 内容相同被跳过时线上文件可能只是换行符不同，按线上实际内容返回摘要，避免下次保存误报 409
    if (result.skipped) {
      const current = await readRemoteTextSafe(conn, {
        filePath: confPath,
        useSudo: resolveNginxConfUseSudo(server, nginxInstance),
        maxBytes: NGINX_CONF_MAX_BYTES,
        allowMissing: true,
      }).catch(() => null);
      if (current?.sha256) {
        snapshotContent = current.content;
        finalSha256 = current.sha256;
      }
    }
    try {
      await upsertNginxConfigSnapshot({
        serverId: server.id,
        instanceId: nginxInstance?.id ?? null,
        targetId: target.id,
        filePath: confPath,
        content: snapshotContent,
        source: 'save',
        operator: getRequestContext()?.accountId || '',
      });
    } catch (snapshotError) {
      console.warn('[nginx-config-snapshot] 保存配置后写入中央快照失败:', snapshotError?.message || snapshotError);
    }
    return { ...result, sha256: finalSha256 };
  }));
}

/**
 * 单独执行 Nginx 配置文件校验
 * @param {number} targetId - 部署目标 ID
 * @returns {Promise<Object>} 校验结果
 */
export async function testTargetNginx(targetId) {
  const { server, nginxInstance } = await getTargetContext(targetId);
  return withSsh(server, async (conn) => {
    const result = await runNginxTest(conn, server, nginxInstance);
    return {
      success: true,
      output: `${result.stdout || ''}${result.stderr || ''}`.trim(),
    };
  });
}

/**
 * 执行独立服务器发布
 * @param {number} targetId - 部署目标 ID
 * @param {Object} payload - 发布参数
 * @param {Object} emit - 进度输出器
 * @returns {Promise<Object>} 发布记录
 */
export async function deployTarget(targetId, payload, emit) {
  // 发布期间持有工作区租约，闲置清理不会删除该目标的构建工作区（#42）
  const record = await withTargetWorkspaceLease(targetId, () => deployTargetInLease(targetId, payload, emit));
  if (record) {
    emitReleaseEffective({ record, requestContext: getRequestContext() });
  }
  return record;
}

/** reload 执行期间租约丢失时写入日志与记录的统一提示。 */
const RELOAD_OUTCOME_UNKNOWN_MESSAGE = 'Nginx reload 执行期间部署租约丢失，reload 结果未知，请人工确认线上版本';

/**
 * 判断 reload 命令失败是否意味着「结果未知」：租约丢失或远端命令被取消时，命令可能已在服务器执行完毕。
 * @param {unknown} error - reload 抛出的错误
 * @returns {boolean} 是否无法确认 reload 结果
 */
export function isReloadOutcomeUnknownError(error) {
  const candidate = /** @type {{ code?: string, name?: string } | null} */ (error);
  return candidate?.code === 'deploy_lease_lost' || candidate?.name === 'AbortError' || candidate?.code === 'ERR_CANCELED';
}

/**
 * 尽力写入发布记录的生效分界状态，失败只记告警，绝不影响发布主流程。
 * @param {number} recordId - 发布记录 ID
 * @param {'effective'|'reload_unknown'} releaseState - 生效分界状态
 * @param {Object} fields - 同步落库的成功字段
 * @param {Function} log - 日志函数
 * @returns {Promise<boolean>} 是否写入成功
 */
async function markReleaseStateSafely(recordId, releaseState, fields, log) {
  try {
    const marked = await markRecordReleaseState(recordId, releaseState, fields);
    if (!marked) log('warn', `未能写入发布记录 #${recordId} 的生效标记（记录不存在或已补记）`, 'cleanup');
    return marked;
  } catch (error) {
    log('warn', `写入发布记录 #${recordId} 的生效标记失败：${error?.message || error}`, 'cleanup');
    return false;
  }
}

/**
 * 任务本身写成功状态失败时，按「已生效」兜底补记成功（不校验租约，只作用于本记录）。
 * @param {number} recordId - 发布记录 ID
 * @param {Object} payload - 成功字段
 * @param {Function} log - 日志函数
 * @returns {Promise<Object|null>} 补记后的记录
 */
async function finalizeEffectiveRecordSafely(recordId, payload, log) {
  // 先记日志再落库：payload.logs 与 log 共用同一数组，补记写入的日志里就包含这条说明
  log('warn', '成功状态改为按「已生效」补记落库（release_state=reconciled），请核对收尾日志', 'cleanup');
  try {
    const finalized = await finalizeEffectiveRecord(recordId, payload);
    if (!finalized) log('warn', '按「已生效」补记成功状态未生效（记录未标记生效或状态已变化），记录将在接管或服务重启时自动收口', 'cleanup');
    return finalized;
  } catch (error) {
    log('warn', `按「已生效」补记成功状态也失败，记录将在接管或服务重启时自动补记：${error?.message || error}`, 'cleanup');
    return null;
  }
}

/**
 * 在工作区租约内执行发布。
 * @param {number} targetId - 部署目标 ID
 * @param {Object} payload - 发布参数
 * @param {Object} emit - 进度回调
 * @returns {Promise<Object>} 发布结果
 */
async function deployTargetInLease(targetId, payload, emit) {
  const deployStartedAt = Date.now();
  const { target, server, nginxInstance } = await getTargetContext(targetId);
  if (target.projectType === 'backend') return deployBackendTarget(targetId, payload, emit);
  const protectedSubDirs = await resolveProtectedSubDirs(target);
  const uploadStrategy = normalizeUploadStrategy(target.uploadStrategy);
  const isOverlayUpload = uploadStrategy === DEPLOY_UPLOAD_STRATEGIES.overlayKeepAssets;
  const deployUseSudo = resolveEffectiveDeploySudo(server, nginxInstance);
  const testHooks = getTestHooks();
  const effectiveWithSsh = testHooks?.withSsh || withSsh;
  const effectiveUpdateRecord = testHooks?.updateRecord || updateRecord;
  const branch = String(payload.branch || target.defaultBranch || '').trim();
  if (!branch) throw new Error('请先选择部署分支');
  const operator = String(payload.operator || '').trim() || '未知操作人';
  const signal = payload.signal;
  const logs = [];
  const log = (level, message, stage = '', source = '', extra = {}) => {
    logs.push({ level, message, stage, ...(source ? { source } : {}), ...(extra?.code ? { code: extra.code } : {}), timestamp: new Date().toISOString() });
    emit?.log(level, message, stage, source, extra);
  };
  const autoSyncNote = String(payload.autoSyncNote || '').trim();
  if (autoSyncNote) {
    // 由上游自动同步触发时写入目标发布记录日志，供 UAT 记录溯源（SSE 事件已由 executePreparedPromotion 提前发出）
    logs.push({ level: 'info', message: autoSyncNote, stage: 'validate', timestamp: new Date().toISOString() });
  }
  log('info', `操作人 ${operator} 发起发布`, 'validate');
  log('info', `保留子目录：${protectedSubDirs.length ? protectedSubDirs.join('、') : '无'}`, 'validate');
  log('info', `资源上传策略：${getUploadStrategyLabel(uploadStrategy)}`, 'validate');
  const previousSuccessRecord = await getLatestSuccessfulRecord(target.id);

  const recordAction = payload.recordAction || 'deploy';
  const promotionMeta = payload.promotionMeta || null;
  const preparedArtifact = payload.preparedArtifact?.artifactPath ? payload.preparedArtifact : null;
  const checkoutCommitSha = String(payload.checkoutCommitSha || '').trim();
  const record = await createRecord({
    targetId: target.id,
    projectId: target.projectId,
    projectName: target.projectName,
    envName: target.envName || '测试',
    branch,
    action: recordAction,
    promotionPipelineId: promotionMeta?.pipelineId || 0,
    promotionFromRecordId: promotionMeta?.fromRecordId || 0,
    promotionFromTargetId: promotionMeta?.fromTargetId || 0,
    promotionMode: promotionMeta?.mode || '',
    status: 'running',
    operator,
    logs,
  });

  const { workspaceRoot, repoDir, metaPath } = resolveDeployWorkspace(target.id, branch);
  const releaseName = createReleaseName();
  let releasePath = target.deployRoot;
  let realRoot = target.deployRoot;
  let backupPath = '';
  let commitSha = '';
  let commitMessage = '';
  let commitAuthor = '';
  let backupRetentionSynced = false;
  let backupPruneOutcome = null;
  let activeStateLayout = null;
  let activeCasSupported = false;
  let backupCreated = false;
  let stagedRetireCreated = false;
  let deployRootRestored = false;
  let releaseEffective = false;
  /** reload 命令是否正在执行（用于识别「租约在 reload 中丢失、结果未知」） */
  let reloadInFlight = false;
  let successRecord = null;
  let existingNames = [];
  let uploadStarted = false;
  let artifactManifestPath = '';
  let artifactTopNames = [];
  let rawArtifactTopNames = [];
  let filteredArtifactTopNames = [];
  let cleanupPlan = null;
  let uploadableFiles = [];
  let deployAccess = { useSudo: deployUseSudo, uploadMode: 'sftp', userWritable: false };
  const transferMetrics = createTransferMetrics({ log, stage: 'upload' });
  if (Array.isArray(preparedArtifact?.transferPhases)) {
    for (const phase of preparedArtifact.transferPhases) {
      transferMetrics.addPhase(phase);
    }
  }
  const transferWallClockOrigin = Number(preparedArtifact?.transferStartedAt) > 0
    ? Number(preparedArtifact.transferStartedAt)
    : deployStartedAt;
  const getTransferWallClockMs = () => Math.max(0, Date.now() - transferWallClockOrigin);
  let transferSummaryLogged = false;
  let currentStage = 'validate';
  let currentPercent = 0;

  const stage = (key, percent, message, detail = '') => {
    currentStage = key;
    currentPercent = percent;
    emit?.stage(key, percent, message, detail);
  };

  try {
    throwIfDeployStopped(signal);
    stage('validate', 5, '参数校验', '检查部署目标、服务器和构建参数');

    // 存量部署目标配置安全性校验
    await assertDeployTargetSafety(target, {
      mode: 'deploy',
      isCleanReplace: uploadStrategy === DEPLOY_UPLOAD_STRATEGIES.cleanReplace,
      isOverlayUpload,
      log,
      nginxInstance,
    });

    if (uploadStrategy === DEPLOY_UPLOAD_STRATEGIES.cleanReplace) {
      const allServerTargets = await listTargets({ serverId: target.serverId });
      const isSharedRoot = isSharedDeployRoot({ target, allServerTargets, nginxInstance });
      const hasExtraCleanup = Array.isArray(payload.extraCleanupNames) && payload.extraCleanupNames.length > 0;
      if (hasExtraCleanup && payload.cleanReplaceConfirmed !== true) {
        throw Object.assign(new Error('额外清理项需要二次确认后才能发布'), {
          code: 'extra_cleanup_confirmation_required',
          cleanupGate: true,
        });
      }
      if (isSharedRoot) {
        if (!target.cleanupConfirmedFingerprint && payload.cleanReplaceConfirmed !== true) {
          throw Object.assign(new Error('该共享根目录此前未确认过清理范围或服务器目录已有变化，请先前往界面确认发布一次'), {
            code: 'first_confirmation_required',
            cleanupGate: true,
          });
        }
      }
    }

    await fs.mkdir(workspaceRoot, { recursive: true });
    await touchWorkspaceUsed(workspaceRoot);
    deployAccess = await effectiveWithSsh(server, async (conn) => resolveDeployRootAccess(conn, server, target, deployUseSudo, log));

    if (preparedArtifact) {
      commitSha = String(preparedArtifact.commitSha || '');
      commitMessage = String(preparedArtifact.commitMessage || '');
      commitAuthor = String(preparedArtifact.commitAuthor || '');
      log(
        'info',
        `复用上游构建产物直推（跳过拉代码与重新构建）：${commitSha ? commitSha.slice(0, 8) : '未知提交'}${commitMessage ? ` ${commitMessage}` : ''}`,
        'validate'
      );
    } else if (testHooks?.skipBuild) {
      commitSha = String(testHooks.commitSha || 'test-sha-123456');
      commitMessage = 'test commit message';
      commitAuthor = 'test-author';
      if (typeof testHooks.prepareArtifacts === 'function') {
        await testHooks.prepareArtifacts({ workspaceRoot, repoDir, target, releaseName });
      }
    } else {
      throwIfDeployStopped(signal);
      stage('clone', 15, '拉取代码', checkoutCommitSha ? `正在拉取 ${target.projectName}@${checkoutCommitSha.slice(0, 8)}` : `正在拉取 ${target.projectName}#${branch}`);
      const cloneUrl = resolveCloneUrl(target.repositoryUrl, payload.gitlabToken || '');
      await syncDeployWorkspace({
        target,
        branch,
        cloneUrl,
        repoDir,
        checkoutCommitSha,
        signal,
        log,
      });
      const rev = await runLocalCommand('git rev-parse HEAD', { cwd: repoDir, label: '获取 commit', signal });
      commitSha = rev.stdout.trim();
      const commitMessageResult = await runLocalCommand('git log -1 --pretty=%s', { cwd: repoDir, label: '获取 commit 信息', signal });
      commitMessage = commitMessageResult.stdout.trim();
      const commitAuthorResult = await runLocalCommand('git log -1 --pretty=%an', { cwd: repoDir, label: '获取 commit 提交人', signal });
      commitAuthor = commitAuthorResult.stdout.trim();
      const gitlabCommitMeta = await fetchGitlabCommitMeta(target.projectId, commitSha, payload.gitlabToken || '', resolveGitlabHost(target.repositoryUrl)).catch(() => null);
      commitMessage = gitlabCommitMeta?.message || commitMessage;
      commitAuthor = gitlabCommitMeta?.author || commitAuthor;
      log('success', `代码拉取完成：${commitSha.slice(0, 8)}${commitMessage ? ` ${commitMessage}` : ''}`, 'clone');
    }

    const expectedCommitSha = String(payload.expectedCommitSha || checkoutCommitSha || '').trim();
    if (!preparedArtifact && expectedCommitSha && !String(commitSha || '').toLowerCase().startsWith(expectedCommitSha.toLowerCase())) {
      const mismatchMessage = `远程分支 ${branch} 当前 HEAD（${String(commitSha || '').slice(0, 8) || '未知'}）与期望 Commit（${expectedCommitSha.slice(0, 8)}）不一致，已中止发布且未进入构建`;
      log('error', mismatchMessage, 'clone', '', { code: 'commit_mismatch' });
      const mismatchError = new Error(mismatchMessage);
      mismatchError.code = 'commit_mismatch';
      mismatchError.statusCode = 409;
      mismatchError.details = {
        expectedCommitSha,
        actualCommitSha: commitSha,
        branch,
      };
      throw mismatchError;
    }
    const isBackend = target.projectType === 'backend';
    const jdkEnv = {};
    if (isBackend && target.jdkId) {
      log('info', `正在获取绑定的 JDK (ID: ${target.jdkId}) 配置...`, 'validate');
      const jdk = await getJdk(target.jdkId);
      if (jdk && jdk.homePath) {
        log('info', `已绑定 JDK: ${jdk.name} -> ${jdk.homePath}`, 'validate');
        jdkEnv.JAVA_HOME = jdk.homePath;
        jdkEnv.PATH = `${jdk.homePath}/bin:${process.env.PATH}`;
      } else {
        log('warn', `未找到绑定的 JDK (ID: ${target.jdkId}) 配置，将沿用宿主机默认 Java 环境`, 'validate');
      }
    }

    let npmConfigEnv = {};
    let installPlan = null;
    if (!isBackend && !preparedArtifact) {
      npmConfigEnv = await prepareRuntimeNpmConfig(repoDir, log);

      throwIfDeployStopped(signal);
      const frontendToolchain = await resolveFrontendToolchain({
        repoDir,
        installCommand: target.installCommand,
        buildCommand: target.buildCommand,
        runtimeEnv: npmConfigEnv,
        log,
        signal,
      });
      if (frontendToolchain?.env && Object.keys(frontendToolchain.env).length > 0) {
        npmConfigEnv = {
          ...npmConfigEnv,
          ...frontendToolchain.env,
        };
      }

      throwIfDeployStopped(signal);
      installPlan = await resolveDependencyInstallPlan({
        repoDir,
        metaPath,
        target,
        branch,
        commitSha,
        forceInstallDependencies: Boolean(payload.forceInstallDependencies),
        env: npmConfigEnv,
        signal,
      });
    }

    const baseBuildEnv = isBackend ? { ...process.env, ...jdkEnv } : npmConfigEnv;
    const initialHeapMb = isBackend
      ? Math.max(DEFAULT_MAVEN_BUILD_MEMORY_MB, Number(target.buildMemoryMb || 0))
      : resolveBuildHeapLimitMb({
          command: target.buildCommand,
          env: npmConfigEnv,
          targetBuildMemoryMb: target.buildMemoryMb,
        });
    const initialReserveMb = isBackend
      ? Math.max(DEFAULT_MAVEN_BUILD_MEMORY_MB, Number(target.buildMemoryMb || 0))
      : resolveBuildMemoryRequirementMb({
          command: target.buildCommand,
          env: npmConfigEnv,
          targetBuildMemoryMb: target.buildMemoryMb,
          targetBuildPeakMb: target.buildPeakMb,
        });

    if (!testHooks?.skipBuild && !preparedArtifact) {
      await executeBuildWithOomRetry({
      initialHeapMb,
      initialReserveMb,
      enableOomRetry: !isBackend,
      targetId: target.id,
      label: `${target.projectName || 'target'}#${target.id}`,
      signal,
      prepareInInitialSlot: async () => {
        if (!isBackend) {
          stage(
            'install',
            30,
            '安装依赖',
            installPlan.shouldInstall ? installPlan.reasons.join('；') || target.installCommand : '依赖缓存命中，跳过安装依赖'
          );
          if (installPlan.shouldInstall) {
            log('info', `依赖缓存未命中：${installPlan.reasons.join('；')}`, 'install');
            await removeDependencyInstallArtifacts(repoDir);
            log('info', '已清理旧依赖目录，准备重新安装依赖', 'install');
            await ensureLegacyHuskyPreparePlaceholder(repoDir, log);
            await executeDependencyInstallWithHealing({
              command: target.installCommand,
              cwd: repoDir,
              env: npmConfigEnv,
              signal,
              log,
            });
            if (installPlan.cacheable) {
              await writeDependencyCacheMeta(metaPath, {
                targetId: target.id,
                projectId: target.projectId,
                projectName: target.projectName,
                branch,
                commitSha,
                dependencyCacheKey: installPlan.dependencyCacheKey,
                installCommand: normalizeInstallCommand(target.installCommand),
                packageManager: installPlan.packageManager,
                packageManagerVersion: installPlan.packageManagerVersion,
                nodeVersion: installPlan.nodeVersion,
                platform: installPlan.platform,
                arch: installPlan.arch,
                inputFileCount: installPlan.inputFileCount,
                updatedAt: new Date().toISOString(),
              });
              log('success', `依赖安装完成，已更新依赖缓存指纹：${installPlan.dependencyCacheKey.slice(0, 12)}`, 'install');
            } else {
              log('success', '依赖安装完成；当前安装命令或锁文件不满足跳过安装条件，本次不写入跳过安装缓存', 'install');
            }
          } else {
            log('success', `依赖缓存命中，跳过安装依赖：${installPlan.dependencyCacheKey.slice(0, 12)}`, 'install');
          }
        } else if (target.installCommand) {
          stage('install', 30, '下载依赖', target.installCommand);
          await runLocalCommandList(target.installCommand, {
            cwd: repoDir,
            env: { ...process.env, ...jdkEnv },
            label: '下载依赖',
            onLog: (level, message, source) => log(level, message, 'install', source),
            signal,
          });
        } else {
          stage('install', 30, '跳过依赖安装', '未配置依赖安装命令，依赖将通过打包命令自动下载');
        }
      },
      runBuild: async (heapMb, isRetry, slotContext) => {
        throwIfDeployStopped(signal);
        if (!isRetry) {
          if (!isBackend) {
            log(
              'info',
              `构建内存预算池已预占 ${initialReserveMb}MB（上次峰值 ${Number(target.buildPeakMb || 0)}MB，子进程堆上限 --max-old-space-size=${heapMb}）`,
              'build'
            );
          }
          stage('build', 48, '构建产物', target.buildCommand);
        } else {
          stage('build', 52, '构建产物（扩容重试）', `${target.buildCommand} (--max-old-space-size=${heapMb})`);
        }
        await runLocalCommandList(target.buildCommand, {
          cwd: repoDir,
          env: baseBuildEnv,
          maxOldSpaceMb: isBackend ? undefined : heapMb,
          label: '构建产物',
          onLog: (level, message, source) => log(level, message, 'build', source),
          onPeakRssMb: (peakMb) => slotContext?.reportPeakRssMb?.(peakMb),
          signal,
        });
      },
      onInitialWait: (waitInfo) => {
        const formatted = formatBuildWaitStage(waitInfo);
        stage(formatted.stageKey, 26, formatted.message, formatted.detail);
        log('info', formatted.logMessage, 'waiting-build-slot');
      },
      onInitialPositionChange: (waitInfo) => {
        const formatted = formatBuildWaitStage(waitInfo);
        stage(formatted.stageKey, 26, formatted.message, formatted.detail);
      },
      onBeforeRetry: (failedHeapMb, retryHeapMb) => {
        throwIfDeployStopped(signal);
        log(
          'warn',
          `检测到构建过程 Node.js 堆内存触及上限（${failedHeapMb}MB），正在释放原预占（${initialReserveMb}MB）并向内存预算池重新申请 ${retryHeapMb}MB (--max-old-space-size=${retryHeapMb}) 重试构建...`,
          'build'
        );
      },
      onRetryWait: (waitInfo) => {
        const formatted = formatBuildWaitStage(waitInfo);
        stage(formatted.stageKey, 50, formatted.message, formatted.detail);
        log('info', formatted.logMessage, 'waiting-build-slot');
      },
      onRetryPositionChange: (waitInfo) => {
        const formatted = formatBuildWaitStage(waitInfo);
        stage(formatted.stageKey, 50, formatted.message, formatted.detail);
      },
      onRetrySuccess: async (retryHeapMb) => {
        await updateTargetBuildMemoryMb(target.id, retryHeapMb);
        target.buildMemoryMb = retryHeapMb;
        log(
          'success',
          `扩容重试构建成功，已将该部署目标的构建预占内存持久化为 ${retryHeapMb}MB（下次部署将按 ${retryHeapMb}MB 预占并注入）`,
          'build'
        );
      },
      onFinally: async ({ peakRssMb, succeeded }) => {
        if (peakRssMb > 0) {
          target.buildPeakMb = await updateTargetBuildPeakMb(target.id, peakRssMb, { succeeded });
        }
      },
    });
    }

    let localJarPath = '';
    let jarFileName = '';
    let artifactPath = '';
    let artifactDir = '';

    if (isBackend) {
      const configured = String(target.artifactDir || '').trim();
      if (!configured) {
        throw new Error('未配置 Jar 产物路径，请检查部署目标的“产物目录”配置项（如：target/app.jar 或 app-starter/target/app-starter-1.0.0.jar）');
      }
      localJarPath = path.resolve(repoDir, configured);
      const fileStat = await fs.stat(localJarPath).catch(() => null);
      if (!fileStat) {
        throw new Error(`未找到 Jar 产物文件，请确认打包命令是否正确执行。检查路径：${localJarPath}`);
      }
      if (!fileStat.isFile()) {
        throw new Error(`配置的产物路径不是文件，必须直接指向 jar 包文件：${localJarPath}`);
      }
      jarFileName = path.basename(localJarPath);
      log('success', `识别到后端构建产物 Jar 包：${jarFileName}`, 'build');
    } else if (preparedArtifact) {
      artifactPath = preparedArtifact.artifactPath;
      artifactDir = preparedArtifact.label || '(上游同步产物)';
      log('success', `已就绪上游同步产物目录：${artifactDir}`, 'extract-artifact');
      uploadableFiles = await collectUploadableArtifactFiles(artifactPath, protectedSubDirs);
      artifactManifestPath = await createArtifactManifestFile(workspaceRoot, releaseName, uploadableFiles, protectedSubDirs);
      log('info', `本次同步产物清单：${uploadableFiles.length} 个文件`, 'extract-artifact');
      const artifactEntries = await fs.readdir(artifactPath).catch(() => []);
      rawArtifactTopNames = artifactEntries.filter(isValidEntryName);
      const manualProtectedNames = parsePreserveSubDirs(target.preserveSubDirs);
      const skippedManual = rawArtifactTopNames.filter((name) => manualProtectedNames.includes(name));
      if (skippedManual.length > 0) {
        log('info', `同步产物项「${skippedManual.join('、')}」命中手填保留目录，已按保留配置跳过上传`, 'extract-artifact');
      }
      artifactTopNames = artifactEntries.filter((name) => isValidEntryName(name) && !protectedSubDirs.includes(name));
    } else {
      log(
        'info',
        target.artifactDir
          ? `产物目录配置：${normalizeArtifactDir(target.artifactDir)}。该路径按仓库根目录计算，不按构建命令 cd 后的目录计算`
          : '产物目录配置为空，将自动识别本次构建生成的静态产物目录',
        'build'
      );
      const resolved = await resolveArtifactPath(repoDir, target.artifactDir);
      artifactPath = resolved.artifactPath;
      artifactDir = resolved.artifactDir;
      log('success', `识别到构建产物目录：${artifactDir}`, 'build');
      uploadableFiles = await collectUploadableArtifactFiles(artifactPath, protectedSubDirs);
      artifactManifestPath = await createArtifactManifestFile(workspaceRoot, releaseName, uploadableFiles, protectedSubDirs);
      log('info', `本次发布产物清单：${uploadableFiles.length} 个文件`, 'build');
      const artifactEntries = await fs.readdir(artifactPath).catch(() => []);
      rawArtifactTopNames = artifactEntries.filter(isValidEntryName);
      const manualProtectedNames = parsePreserveSubDirs(target.preserveSubDirs);
      const skippedManual = rawArtifactTopNames.filter((name) => manualProtectedNames.includes(name));
      if (skippedManual.length > 0) {
        log('info', `构建产物项「${skippedManual.join('、')}」命中手填保留目录，已按保留配置跳过上传`, 'build');
      }
      artifactTopNames = artifactEntries.filter((name) => isValidEntryName(name) && !protectedSubDirs.includes(name));
    }

    throwIfDeployStopped(signal);
    const uploadStageDetail = isBackend ? `上传 Jar 包到 ${server.name}:${target.deployRoot}` : `上传到 ${server.name}:${target.deployRoot}`;
    stage('upload', 66, '上传产物', uploadStageDetail);
    try {
      await effectiveWithSsh(server, async (conn) => {
      await assertPhysicalBackendRootIsolation(conn, target, deployUseSudo, signal);
      await execSsh(conn, buildRemoteMkdirCommand(target.deployRoot, deployUseSudo), {
        label: '创建部署目录',
      });

      // 1. 先做只读探测以获取初始 realRoot，并通过统一锁根函数探测同物理服务器目标以计算最外层 lockRoot
      const initialProbe = await detectDeployRoot(conn, target.deployRoot, deployUseSudo, { ensureDir: false, nginxInstance });
      const currentRealRoot = initialProbe.realRoot || target.deployRoot;
      const { lockRoot, otherRealRootsMap } = await resolveServerLockRoot(conn, {
        currentRoot: currentRealRoot,
        serverId: target.serverId,
        currentTargetId: target.id,
        useSudo: deployUseSudo,
        alreadyResolved: true,
        log,
        logStage: 'upload',
        signal,
      });
      // 同服务器嵌套目录的远程写入在这里排队等待，而不是撞锁失败（#61）；等待期间仍可停止
      const deployRootLock = await acquireDeployRootLocks(conn, {
        server,
        lockRoot,
        useSudo: deployUseSudo,
        recordId: record.id,
        owner: { projectName: target.projectName, targetId: target.id, recordId: record.id, operator, actionLabel: '发布' },
        signal,
        log,
        logStage: 'upload',
        waitHint: '构建已完成，轮到后自动上传',
        onWait: (wait) => stage('waiting-deploy-lock', 64, wait.message, wait.detail),
      });
      if (signal?.aborted) {
        await deployRootLock.release();
        throwIfDeployStopped(signal);
      }
      if (deployRootLock.waited) stage('upload', 66, '上传产物', uploadStageDetail);
      uploadStarted = true;

      try {
        try {
          if (isBackend) {
          throw new Error('后端目标必须使用版本化后端发布流程');
        } else {
          // 拿到锁之后、探测之前，清理过期的暂存与垃圾箱目录（超过 60 分钟）及残留 /tmp 临时部署文件（超过 120 分钟）
          await cleanupExpiredStagingAndTrash(conn, currentRealRoot, deployUseSudo, log);
          await cleanupExpiredRemoteDeployTempFiles(conn, log);

          // 加锁后重新探测部署根目录的真实路径与顶层条目（优先读取固定/外置仓清单，同步传入 otherTargetRoots）
          const probe = await detectDeployRoot(conn, target.deployRoot, deployUseSudo, {
            nginxInstance,
            otherTargetRoots: [...otherRealRootsMap.values()],
            pinnedStateRoot: target.stateRoot || '',
          });
          realRoot = probe.realRoot || target.deployRoot;
          releasePath = realRoot;

          // 解析当前目标生效的状态仓布局（优先固定 stateRoot → 粘性旧仓 → 新仓，首次建仓自动固化落库）
          const stateState = await resolveActiveDeployStateLayout(conn, {
            realRoot,
            nginxInstance,
            useSudo: deployUseSudo,
            log,
            otherTargetRoots: [...otherRealRootsMap.values()],
            target,
          });
          activeStateLayout = stateState.layout;
          activeCasSupported = stateState.casSupported;
          if (activeStateLayout.mode === 'external') {
            log(
              'info',
              `已启用平级外置状态仓：${activeStateLayout.targetStateDir}（对象池去重：${activeCasSupported ? '开启' : '降级复制'}）`,
              'upload'
            );
            await execSsh(
              conn,
              buildWriteTargetStateMetaCommand(
                activeStateLayout,
                {
                  projectName: target.projectName,
                  targetId: target.id,
                  envName: target.envName,
                  uploadStrategy,
                  retention: resolveDeployRetentionPolicy({ ...target, uploadStrategy }),
                },
                deployUseSudo
              ),
              { allowFailure: true, label: '写入外置状态仓目标元信息' }
            ).catch(() => {});
          } else if (activeStateLayout.backupRoot) {
            // 降级内嵌模式下重新发布：清除可能残留的退役标记，避免旧备份被定时任务整份回收
            await execSsh(conn, buildClearRetiredMarkerCommand(activeStateLayout.backupRoot, deployUseSudo), {
              allowFailure: true,
              label: '清除内嵌备份退役标记',
            }).catch(() => {});
          }
          let normConfig = target.deployRoot;
          try { normConfig = normalizeDeployRootPath(target.deployRoot); } catch {}
          let normReal = realRoot;
          try { normReal = normalizeDeployRootPath(realRoot); } catch {}
          if (normReal !== normConfig) {
            log('info', `检测到部署目录为软链接或存在重定向，真实路径为 ${realRoot}（配置路径为 ${target.deployRoot}），后续操作将在真实路径下执行`, 'upload');
          }

          // 在执行备份与清空前，重新计算保留名单（并入构建期间新登记的子应用与 realpath 穿透）
          const currentProtectedDetails = await resolveProtectedEntriesWithDetails(target, {
            currentRealRoot: realRoot,
            realRootsByTargetId: otherRealRootsMap,
            log,
          });
          const currentProtectedSubDirs = currentProtectedDetails.allProtected;
          const currentNestedEntries = currentProtectedDetails.nestedEntries;
          const newProtectedAdded = currentProtectedSubDirs.filter((d) => !protectedSubDirs.includes(d));
          if (newProtectedAdded.length) {
            log('info', `检测到构建期间新增受保护子目录：${newProtectedAdded.join('、')}，已自动并入保留名单`, 'upload');
            protectedSubDirs.push(...newProtectedAdded);
            if (artifactManifestPath && uploadableFiles.length > 0) {
              artifactManifestPath = await createArtifactManifestFile(workspaceRoot, releaseName, uploadableFiles, protectedSubDirs);
            }
          }

          // 重新计算保留名单后，过滤产物顶层名，排除受保护项与系统保留项
          const protectedSet = new Set(protectedSubDirs);
          filteredArtifactTopNames = artifactTopNames.filter(
            (name) => !protectedSet.has(name) && !isReservedDeployEntry(name)
          );

          // 用探测到的真实路径再次执行安全分级校验
          const nginxPaths = resolveNginxPaths(nginxInstance, target);
          const realRootRisk = classifyDeployRootRisk(realRoot, { nginxPaths });
          if (realRootRisk.level === 'block') {
            throw new Error(`探测到的真实部署根目录 ${realRoot} 存在高危风险（${realRootRisk.reason}），发布已中止`);
          }

          existingNames = probe.existingNames || [];
          const lastManifestTops = manifestTopNames(probe.manifestText);
          if (!lastManifestTops.length) {
            log('info', '没有找到上次发布清单，本次只清理产物里出现的顶层项', 'upload');
          }

          // 2. 计算清理范围指纹与门禁判定
          const extraCleanupNames = isOverlayUpload ? [] : (Array.isArray(payload.extraCleanupNames) ? payload.extraCleanupNames : []);
          const replaceOrCleanItems = lastManifestTops.filter(
            (name) => existingNames.includes(name) && !protectedSet.has(name) && !isReservedDeployEntry(name)
          );
          const replaceOrCleanSet = new Set(replaceOrCleanItems);
          const currentUnknown = existingNames.filter(
            (name) => !protectedSet.has(name) && !isReservedDeployEntry(name) && !replaceOrCleanSet.has(name)
          );
          const currentFingerprint = computeCleanupScopeFingerprint(realRoot, protectedSubDirs, currentUnknown);

          let allServerTargets = [];
          try {
            allServerTargets = await listPhysicalServerTargets({ serverId: target.serverId });
          } catch (err) {
            log('warn', `查询物理服务器部署目标失败，降级使用逻辑服务器目标：${err.message || err}`, 'upload');
            allServerTargets = await listTargets({ serverId: target.serverId });
          }
          const isSharedRoot = isSharedDeployRoot({ target, allServerTargets, nginxInstance });

          const publishGateResult = verifyPublishCleanupGate({
            isCleanReplace: uploadStrategy === DEPLOY_UPLOAD_STRATEGIES.cleanReplace,
            isSharedRoot,
            currentFingerprint,
            confirmedFingerprint: payload.confirmedFingerprint || '',
            savedFingerprint: target.cleanupConfirmedFingerprint || '',
            cleanReplaceConfirmed: payload.cleanReplaceConfirmed === true,
            extraCleanupNames,
          });

          if (!publishGateResult.allowed) {
            throw Object.assign(new Error(publishGateResult.reason || '清理范围门禁校验未通过，已中止发布'), {
              code: publishGateResult.code || 'cleanup_gate_blocked',
              cleanupGate: true,
            });
          }

          cleanupPlan = computeCleanupPlan({
            existingNames,
            artifactTopNames: filteredArtifactTopNames,
            manifestTopNames: lastManifestTops,
            protectedNames: protectedSubDirs,
            extraCleanupNames,
            mode: uploadStrategy,
          });

          if (cleanupPlan.rejectedExtra.length) {
            log('warn', `以下勾选的额外清理项已被跳过（仅允许清理当前未识别项）：${cleanupPlan.rejectedExtra.join('、')}`, 'upload');
          }

          // 部署日志记录
          log('info', `部署真实路径：${realRoot}`, 'upload');
          log('info', `保留名单（嵌套目标/手填保留/系统目录）：${[...cleanupPlan.keptProtected, ...cleanupPlan.keptReserved].join('、') || '无'}`, 'upload');
          log('info', `待删除名单：${cleanupPlan.deleteNames.join('、') || '无'}`, 'upload');
          log('info', `未识别已保留名单：${cleanupPlan.keptUnknown.join('、') || '无'}`, 'upload');
          if (extraCleanupNames.length) {
            log('info', `用户确认额外清理项：${extraCleanupNames.join('、')}`, 'upload');
          }
          // 如果实际删除名单里有只因产物同名而删的未识别项，单独记录一行日志
          const replacedByArtifact = cleanupPlan.deleteNames.filter(
            (name) => !lastManifestTops.includes(name) && !extraCleanupNames.includes(name) && filteredArtifactTopNames.includes(name)
          );
          if (replacedByArtifact.length > 0) {
            log('info', `以下项因与本次产物同名而被替换：${replacedByArtifact.join('、')}`, 'upload');
          }

          // 上限保护与子应用重名防御拦截
          assertCleanupSafetyCeiling({
            cleanupPlan,
            rawArtifactTopNames,
            filteredArtifactTopNames,
            nestedNames: currentNestedEntries,
            manifestTopNames: lastManifestTops,
            extraCleanupNames,
          });

          // 3. 计算备份包含的顶层条目（支持扩展带哈希静态目录与外置 CAS 去重）
          const retentionPolicy = resolveDeployRetentionPolicy(target);
          const hashedDirs = retentionPolicy.hashedAssetDirs;
          const useCasBackup = activeStateLayout?.mode === 'external' && activeCasSupported;
          const effectiveBackupRoot = activeStateLayout?.backupRoot || path.posix.join(realRoot, LEGACY_BACKUP_DIR_NAME);
          backupPath = path.posix.join(effectiveBackupRoot, releaseName);
          let backupKind = useCasBackup ? BACKUP_KINDS.casFull : BACKUP_KINDS.full;
          let namesToBackup = [];
          if (isOverlayUpload) {
            if (lastManifestTops.length > 0) {
              backupKind = useCasBackup ? BACKUP_KINDS.casEntryOnly : BACKUP_KINDS.entryOnly;
              const candidateBackup = new Set([...filteredArtifactTopNames, ...lastManifestTops]);
              const hashedSet = new Set(hashedDirs);
              namesToBackup = existingNames.filter(
                (name) => candidateBackup.has(name) && !protectedSubDirs.includes(name) && !isReservedDeployEntry(name) && !hashedSet.has(name)
              );
            } else {
              backupKind = useCasBackup ? BACKUP_KINDS.casFull : BACKUP_KINDS.full;
              const candidateBackup = new Set([...filteredArtifactTopNames, ...lastManifestTops]);
              namesToBackup = existingNames.filter(
                (name) => candidateBackup.has(name) && !protectedSubDirs.includes(name) && !isReservedDeployEntry(name)
              );
            }
          } else {
            backupKind = useCasBackup ? BACKUP_KINDS.casFull : BACKUP_KINDS.full;
            namesToBackup = cleanupPlan.deleteNames;
          }

          // 4. 拆成两次独立执行：备份成功后立刻置 backupCreated = true，再执行暂存/清空
          const endBackupPhase = transferMetrics.startPhase('backup', '备份');
          try {
            if (useCasBackup) {
              const casRes = await execSsh(
                conn,
                buildCasBackupDeployRootCommand({
                  rootPath: realRoot,
                  backupPath,
                  objectsDir: activeStateLayout.objectsDir,
                  manifestDir: activeStateLayout.manifestDir,
                  legacyManifestDir: activeStateLayout.legacyManifestDir,
                  kind: backupKind,
                  protectedSubDirs,
                  namesToBackup,
                  hashedDirs,
                  meta: { releaseName, branch, commitSha },
                  useSudo: deployUseSudo,
                }),
                { label: '执行外置 CAS 去重备份' }
              );
              backupCreated = true;
              const casStats = parseCasBackupOutput(casRes.stdout);
              const logicalMb = (casStats.logicalBytes / (1024 * 1024)).toFixed(2);
              const newMb = (casStats.newObjectBytes / (1024 * 1024)).toFixed(2);
              const savedPct = casStats.logicalBytes > 0
                ? Math.round((casStats.dedupSavedBytes / casStats.logicalBytes) * 100)
                : 0;
              log(
                'info',
                `CAS 备份已完成（类型：${backupKind}，路径：${backupPath}，条目：${namesToBackup.join('、') || '无'}，逻辑体积 ${logicalMb} MB / 新增对象 ${newMb} MB / 去重节省 ${savedPct}%）`,
                'upload'
              );
            } else {
              await execSsh(
                conn,
                [
                  buildRemoteMkdirCommand(backupPath, deployUseSudo),
                  buildBackupDeployRootCommand(realRoot, backupPath, protectedSubDirs, deployUseSudo, {
                    kind: backupKind,
                    namesToBackup,
                    isOverlayUpload,
                    hashedDirs,
                    manifestDir: activeStateLayout?.manifestDir || '',
                  }),
                ].join(' && '),
                {
                  label: '备份部署目录',
                }
              );
              backupCreated = true;
              log('info', `备份已完成（路径：${backupPath}，包含顶层条目：${namesToBackup.join('、') || '无'}）`, 'upload');
            }
          } finally {
            endBackupPhase();
          }

          if (!isOverlayUpload) {
            if (cleanupPlan.deleteNames.length > 0) {
              await execSsh(conn, buildStagedRetireCommand(realRoot, cleanupPlan.deleteNames, releaseName, deployUseSudo), {
                label: '暂存旧版本条目',
              });
              stagedRetireCreated = true;
              log('info', `旧版本条目已安全移入暂存区（.yuyan-retiring-${releaseName}）`, 'cleanup');
            }
            if (isSharedRoot && payload.cleanReplaceConfirmed === true && publishGateResult.requireSaveConfirmation) {
              try {
                await updateTargetCleanupConfirmed(target.id, {
                  fingerprint: currentFingerprint,
                  at: new Date().toISOString(),
                  by: payload.operator || target.createdBy || 'unknown',
                  scope: {
                    protected: [...protectedSubDirs].sort(),
                    unknown: [...currentUnknown].sort(),
                  },
                });
                log('info', `已更新共享根目录清理确认指纹（${currentFingerprint.slice(0, 8)}）与审计记录`, 'cleanup');
              } catch (confirmError) {
                log('warn', `保存清理确认指纹失败：${confirmError.message || confirmError}`, 'cleanup');
              }
            }
          } else {
            log('info', '覆盖上传模式已跳过清空部署目录，旧 hash 静态资源将暂时保留', 'upload');
          }

          const endUploadPhase = transferMetrics.startPhase('upload', '上传');
          let uploaded = 0;
          try {
            const uploadResult = await uploadFrontendArtifact(conn, artifactPath, realRoot, {
              uploadMode: deployAccess.uploadMode,
              archivePath: path.join(workspaceRoot, `artifact-${releaseName}.tar.gz`),
              releaseName,
              protectedSubDirs,
              deferRootFileNames: ['index.html'],
              signal,
              log,
            });
            uploaded = uploadResult.fileCount;
            endUploadPhase({
              files: uploadResult.fileCount,
              bytes: uploadResult.totalBytes,
              ...(uploadResult.archiveBytes > 0 ? { archiveBytes: uploadResult.archiveBytes } : {}),
            });
          } finally {
            endUploadPhase();
          }
          log('success', `产物上传完成，共 ${uploaded} 个文件`, 'upload');

          if (target.enableNginxTest) {
            stage('nginx', 82, '校验 Nginx', `执行 ${getNginxCommandLabel(server, nginxInstance, 'test')}`);
            const endNginxTestPhase = transferMetrics.startPhase('nginxTest', 'Nginx 校验', { stage: 'nginx' });
            try {
              const testResult = await runNginxTest(conn, server, nginxInstance);
              log('success', `${testResult.stderr || testResult.stdout}`.trim() || 'nginx -t 校验通过', 'nginx');
            } finally {
              endNginxTestPhase();
            }
          }

          if (target.enableNginxReload) {
            stage('reload', 92, '重载 Nginx', `执行 ${getNginxCommandLabel(server, nginxInstance, 'reload')}`);
            const endReloadPhase = transferMetrics.startPhase('reload', 'Reload', { stage: 'reload' });
            try {
              reloadInFlight = true;
              await reloadNginx(conn, server, nginxInstance);
              reloadInFlight = false;
              log('success', 'Nginx 重载完成', 'reload');
            } finally {
              endReloadPhase();
            }
          }
          releaseEffective = true;
          transferMetrics.logSummary(undefined, { wallClockMs: getTransferWallClockMs() });
          transferSummaryLogged = true;
          await markReleaseStateSafely(record.id, RECORD_RELEASE_STATES.effective, {
            commitSha,
            commitMessage,
            commitAuthor,
            releasePath,
            backupPath,
            restoredRecordId: record.id,
            backupRecordId: previousSuccessRecord?.id || 0,
          }, log);
        }
        } catch (deployError) {
          if (!transferSummaryLogged) {
            transferMetrics.logSummary('失败前', { wallClockMs: getTransferWallClockMs() });
            transferSummaryLogged = true;
          }
          if (!releaseEffective && reloadInFlight && isReloadOutcomeUnknownError(deployError)) {
            // reload 可能已在服务器执行完毕：不自动恢复目录（租约已失效，恢复会覆盖接管方的操作），只留证据请人工确认
            log('error', `${RELOAD_OUTCOME_UNKNOWN_MESSAGE}；本次不自动恢复部署目录${backupPath ? `，发布前备份保留在：${backupPath}` : ''}`, 'reload');
            await markReleaseStateSafely(record.id, RECORD_RELEASE_STATES.reloadUnknown, { backupPath }, log);
            throw deployError;
          }
          if (!releaseEffective) {
            if (stagedRetireCreated) {
              const restoreStagingRes = await execSsh(
                conn,
                buildRestoreFromStagingCommand(realRoot, releaseName, cleanupPlan?.deleteNames || [], deployUseSudo),
                {
                  allowFailure: true,
                  label: '从暂存区还原旧条目',
                }
              ).catch((err) => ({ code: 1, stderr: err?.message || String(err) }));
              if (restoreStagingRes.code === 0) {
                stagedRetireCreated = false;
                log('info', `发布失败，已成功从暂存区还原旧版本条目（.yuyan-retiring-${releaseName}）`, 'cleanup');

                const candidateNames = (filteredArtifactTopNames || []).filter(
                  (name) => !cleanupPlan?.deleteNames?.includes(name) && !existingNames.includes(name)
                );
                let clearSuccess = true;
                if (candidateNames.length > 0) {
                  const clearRes = await execSsh(
                    conn,
                    buildClearDeployRootCommand(realRoot, candidateNames, deployUseSudo),
                    {
                      allowFailure: true,
                      label: '清理新增条目',
                    }
                  ).catch((err) => ({ code: 1, stderr: err?.message || String(err) }));
                  if (clearRes.code !== 0) {
                    clearSuccess = false;
                    log('warn', `清理本次新增条目失败（${candidateNames.join('、')}），退回备份恢复流程：${clearRes.stderr || '未知错误'}`, 'cleanup');
                  }
                }
                if (clearSuccess) {
                  deployRootRestored = true;
                  log('warn', '发布失败，已从暂存区还原旧版本并移除本次新增条目', 'cleanup');
                }
              } else {
                const stagingPath = path.posix.join(realRoot, `.yuyan-retiring-${releaseName}`);
                log('warn', `发布失败，暂存区还原失败，目录已保留以供排查：${stagingPath}（${restoreStagingRes.stderr || '未知错误'}）`, 'cleanup');
              }
            }

            if (backupCreated && !deployRootRestored) {
              deployRootRestored = await restoreDeployRootFromBackup(
                conn,
                { ...target, deployRoot: realRoot || target.deployRoot },
                backupPath,
                '恢复失败发布前目录',
                protectedSubDirs,
                deployUseSudo,
                { extraRemoveNames: filteredArtifactTopNames, realRoot, log, stateLayout: activeStateLayout }
              ).catch(() => false);
              if (deployRootRestored) {
                log('warn', `发布失败，已恢复部署目录到失败前状态：${backupPath}`, 'cleanup');
              } else {
                log('error', `发布失败，部署目录自动恢复失败，请人工检查备份目录：${backupPath}`, 'cleanup');
              }
            }
          }
          throw deployError;
        }

        // === 以下为生效后收尾阶段（reload 成功后）：任意异常或租约失效只记告警，绝不恢复远端目录 ===
        if (stagedRetireCreated) {
          const purgeResult = await execSsh(conn, buildPurgeStagedRetireCommand(realRoot, releaseName, deployUseSudo), {
            allowFailure: true,
            label: '清理暂存旧版本条目',
          }).catch((err) => ({ code: 1, stderr: err?.message || String(err) }));
          stagedRetireCreated = false;
          if (purgeResult.code !== 0) {
            const stagingPath = path.posix.join(realRoot, `.yuyan-retiring-${releaseName}`);
            log('warn', `清理暂存区失败，目录已保留：${stagingPath}（${purgeResult.stderr || '未知错误'}）`, 'cleanup');
          }
        }

        if (artifactManifestPath) {
          try {
            const remoteManifestPath = await uploadArtifactManifest(
              conn,
              artifactManifestPath,
              { ...target, deployRoot: realRoot },
              releaseName,
              deployUseSudo,
              { manifestDir: activeStateLayout?.manifestDir || '' }
            );
            log('info', `已写入发布产物清单：${remoteManifestPath}`, 'cleanup');
          } catch (manifestError) {
            log('warn', `发布产物清单写入失败，本次发布不回滚：${manifestError.message || manifestError}`, 'cleanup');
          }
        }

        // 1. 先按三维策略清理旧备份（外置仓 + 存量内嵌统一排序淘汰，硬保底留 1 份）并触发轻量对象池 GC
        try {
          backupPruneOutcome = await pruneRemoteBackups(conn, { ...target, deployRoot: realRoot }, log, deployUseSudo, {
            stateLayout: activeStateLayout,
          });
          backupRetentionSynced = Boolean(backupPruneOutcome?.ok);
        } catch (pruneError) {
          log('warn', `远端发布已生效，但清理旧备份失败，本次不再恢复远端目录：${pruneError?.message || pruneError}`, 'cleanup');
        }

        // 2. 再按现存备份目录下的 .manifest.txt（外置+内嵌双扫）以及最近清单清理静态资源，确保所有存活备份依赖的 chunk 绝不误删
        if (artifactManifestPath) {
          try {
            await pruneRemoteArtifactManifests(conn, { ...target, deployRoot: realRoot }, log, deployUseSudo, {
              stateLayout: activeStateLayout,
            });
          } catch (manifestError) {
            log('warn', `旧静态资源清理失败，本次发布不回滚：${manifestError.message || manifestError}`, 'cleanup');
          }
        }

        try {
          const statsTargetBackupRoot = activeStateLayout?.mode === 'external'
            ? activeStateLayout.objectsDir
            : path.posix.join(realRoot, LEGACY_BACKUP_DIR_NAME);
          const statsScript = [
            'root="$1"',
            'backup="$2"',
            'all_backup_dir="$3"',
            'get_size() {',
            '  val=""',
            '  if command -v timeout >/dev/null 2>&1; then',
            '    val=$(timeout 5 du -sh "$1" 2>/dev/null | cut -f1) || true',
            '  else',
            '    val=$(du -sh "$1" 2>/dev/null | cut -f1) || true',
            '  fi',
            '  if [ -n "$val" ]; then echo "$val"; else echo "-"; fi',
            '}',
            'b_size=$(get_size "$backup")',
            'all_b_size=$(get_size "$all_backup_dir")',
            'assets_size=$(get_size "$root/assets")',
            'echo "backup=$b_size all_backups=$all_b_size assets=$assets_size"',
          ].join('\n');
          const statsResult = await execSsh(
            conn,
            buildRemoteShellCommand(statsScript, [realRoot, backupPath, statsTargetBackupRoot], deployUseSudo),
            {
              allowFailure: true,
              label: '采集备份与存储占用统计',
            }
          );
          if (statsResult.code === 0) {
            const out = String(statsResult.stdout || '');
            const bMatch = out.match(/backup=([^\s]+)/);
            const allMatch = out.match(/all_backups=([^\s]+)/);
            const assetsMatch = out.match(/assets=([^\s]+)/);
            const bSize = bMatch ? bMatch[1] : '-';
            const allSize = allMatch ? allMatch[1] : '-';
            const assetsSize = assetsMatch ? assetsMatch[1] : '-';
            const poolLabel = activeStateLayout?.mode === 'external' ? '共享对象池总物理体积' : '备份目录总体积';
            log('info', `存储可观测：本次备份目录 ${bSize}，${poolLabel} ${allSize}，静态资源(assets)体积 ${assetsSize}`, 'cleanup');
          }
        } catch {
          // 可观测性统计采集异常不影响发布主流程
        }
      } finally {
        await deployRootLock.release();
      }
      });
    } catch (sshTailError) {
      if (!releaseEffective) throw sshTailError;
      log('warn', `远端发布已生效，但远端收尾阶段异常，本次不再恢复远端目录：${sshTailError?.message || sshTailError}`, 'cleanup');
    }

    const finishedAt = new Date().toISOString();
    const successPayload = {
      status: 'success',
      commitSha,
      commitMessage,
      commitAuthor,
      releasePath,
      backupPath,
      restoredRecordId: record.id,
      backupRecordId: previousSuccessRecord?.id || 0,
      logs,
      finishedAt,
    };
    let recordPersisted = false;
    try {
      const updated = await effectiveUpdateRecord(record.id, successPayload);
      if (updated) {
        successRecord = updated;
        recordPersisted = true;
      } else {
        log('warn', '远端发布已生效，但未找到对应发布记录，跳过成功状态落库，本次不再恢复远端目录', 'cleanup');
        successRecord = { ...record, ...successPayload };
      }
    } catch (persistError) {
      log(
        'warn',
        `远端发布已生效，但写入成功发布记录失败，本次不再恢复远端目录：${persistError?.message || persistError}`,
        'cleanup'
      );
      successRecord = (await finalizeEffectiveRecordSafely(record.id, successPayload, log))
        || { ...record, ...successPayload, releaseState: RECORD_RELEASE_STATES.effective };
    }

    stage('finish', 100, '发布完成', `${target.projectName} 发布成功`);
    if (recordPersisted) {
      try {
        let shouldSyncLogs = false;
        if (backupRetentionSynced) {
          const backupReferenceResult = await pruneLocalBackupReferences(target.id, log, target, backupPruneOutcome);
          shouldSyncLogs = shouldSyncLogs || backupReferenceResult.clearedRecords > 0;
        }
        const pruneResult = await pruneLocalRecords(target.projectId, log);
        shouldSyncLogs = shouldSyncLogs || pruneResult.deletedRecords > 0;
        if (shouldSyncLogs) {
          successRecord = (await effectiveUpdateRecord(record.id, { logs })) || successRecord;
        }
      } catch (error) {
        log('warn', `操作记录已保存，但清理旧记录失败：${error?.message || error}`, 'cleanup');
      }
    }
    emit?.result(successRecord);
    return successRecord;
  } catch (error) {
    if (successRecord) return successRecord;
    if (releaseEffective) {
      log('warn', `远端发布已生效，后续收尾异常，本次不再恢复远端目录：${error?.message || error}`, 'cleanup');
      const fallbackPayload = {
        status: 'success',
        commitSha,
        commitMessage,
        commitAuthor,
        releasePath,
        backupPath,
        restoredRecordId: record.id,
        backupRecordId: previousSuccessRecord?.id || 0,
        logs,
        finishedAt: new Date().toISOString(),
      };
      const fallbackRecord = (await finalizeEffectiveRecordSafely(record.id, fallbackPayload, log))
        || { ...record, ...fallbackPayload, releaseState: RECORD_RELEASE_STATES.effective };
      emit?.result(fallbackRecord);
      return fallbackRecord;
    }
    if (isDeployStoppedError(error) && !uploadStarted) {
      log('warn', error.message || '发布任务已停止', 'cancel');
      stage(currentStage, currentPercent, '已停止', '发布任务已停止，未进入上传产物阶段');
      const stoppedRecord = await updateRecord(record.id, {
        status: 'stopped',
        commitSha,
        commitMessage,
        commitAuthor,
        releasePath,
        backupPath: '',
        logs,
        finishedAt: new Date().toISOString(),
      });
      emit?.result(stoppedRecord);
      return stoppedRecord;
    }

    logOperationFailure(log, error, 'error');
    if (backupPath) {
      if (!backupCreated || deployRootRestored) {
        await effectiveWithSsh(server, async (conn) => {
          await removeRemotePath(conn, server, backupPath, '清理失败发布备份目录', deployUseSudo);
        }).catch(() => {});
        log('warn', `发布失败，已触发失败备份清理：${backupPath}`, 'cleanup');
      } else {
        log('warn', `发布失败备份暂未清理，便于人工恢复：${backupPath}`, 'cleanup');
      }
    }
    let failedRecord = await updateRecord(record.id, {
      status: 'failed',
      commitSha,
      commitMessage,
      commitAuthor,
      releasePath,
      backupPath: '',
      logs,
      finishedAt: new Date().toISOString(),
    });
    const pruneResult = await pruneLocalRecords(target.projectId, log);
    if (pruneResult.deletedRecords > 0) {
      failedRecord = await updateRecord(record.id, { logs });
    }
    if (error && typeof error === 'object') {
      error.deployRecord = failedRecord;
    }
    const sshExtra = getSshFailureEventExtra(error);
    emit?.error(error instanceof Error ? error.message : String(error), currentStage, {
      ...sshExtra,
      ...(error?.code && !sshExtra?.code ? { code: error.code } : {}),
      ...(failedRecord?.id ? { recordId: Number(failedRecord.id) } : {}),
    });
    throw error;
  } finally {
    await fs.rm(path.join(repoDir, '.yuyan.npmrc'), { force: true }).catch(() => {});
  }
}

/**
 * 构建恢复操作元信息。
 * @param {'rollback'|'undoRollback'} action - 恢复操作类型
 * @returns {Object} 恢复操作配置
 */
function getRestoreActionMeta(action) {
  if (action === 'undoRollback') {
    return {
      action,
      operationText: '撤销回滚',
      branchPrefix: 'undo-rollback',
      progressTitle: '执行撤销回滚',
      finishTitle: '撤销回滚完成',
      successDetail: '已恢复回滚前版本',
      unavailableMessage: '该记录当前不可撤销回滚',
    };
  }
  return {
    action: 'rollback',
    operationText: '回滚',
    branchPrefix: 'rollback',
    progressTitle: '执行回滚',
    finishTitle: '回滚完成',
    successDetail: '已恢复上一版本',
    unavailableMessage: '该记录当前不可回滚',
  };
}

/**
 * 从可恢复记录中复制生效版本提交信息。
 * @param {Object} record - 发布记录
 * @returns {Object} 提交字段快照
 */
function pickRecordCommitSnapshot(record) {
  return {
    commitSha: record?.commitSha || '',
    commitMessage: record?.commitMessage || '',
    commitAuthor: record?.commitAuthor || '',
  };
}

/**
 * 恢复指定发布记录备份目录，并创建审计记录。
 * @param {number} recordId - 来源发布记录 ID
 * @param {Object} payload - 恢复参数
 * @param {Object} emit - 进度输出器
 * @param {'rollback'|'undoRollback'} action - 恢复操作类型
 * @returns {Promise<Object>} 恢复审计记录
 */
async function restoreRecordVersion(recordId, payload, emit, action) {
  const meta = getRestoreActionMeta(action);
  const sourceRecord = await getRecord(recordId);
  if (!sourceRecord) throw new Error('发布记录不存在');
  if (meta.action === 'rollback' && !sourceRecord.canRollback) throw new Error(meta.unavailableMessage);
  if (meta.action === 'undoRollback' && !sourceRecord.canUndoRollback) throw new Error(meta.unavailableMessage);
  if (!sourceRecord.backupPath) throw new Error('该记录没有可恢复的上一版本');
  const restoredRecord = await getRecord(sourceRecord.backupRecordId);
  if (!restoredRecord) throw new Error('可恢复版本记录不存在，无法确认恢复目标');
  const restoredCommit = pickRecordCommitSnapshot(restoredRecord);

  const { target, server, nginxInstance } = await getTargetContext(sourceRecord.targetId);
  const protectedSubDirs = await resolveProtectedSubDirs(target);
  const uploadStrategy = normalizeUploadStrategy(target.uploadStrategy);
  const isOverlayUpload = uploadStrategy === DEPLOY_UPLOAD_STRATEGIES.overlayKeepAssets;
  const deployUseSudo = resolveEffectiveDeploySudo(server, nginxInstance);
  const testHooks = getTestHooks();
  const effectiveWithSsh = testHooks?.withSsh || withSsh;
  const effectiveUpdateRecord = testHooks?.updateRecord || updateRecord;
  const operator = String(payload.operator || '').trim() || '未知操作人';
  let realRoot = target.deployRoot;
  let currentBackup = '';
  let currentBackupCreated = false;
  let targetRestoreNames = [];
  let backupRetentionSynced = false;
  let backupPruneOutcome = null;
  let activeStateLayout = null;
  let activeCasSupported = false;
  let rollbackRootRestored = false;
  let rollbackEffective = false;
  /** 回滚 reload 命令是否正在执行 */
  let reloadInFlight = false;
  let successRecord = null;
  let currentStage = 'rollback';
  const logs = [];
  const log = (level, message, stage = '', source = '', extra = {}) => {
    logs.push({ level, message, stage, ...(source ? { source } : {}), ...(extra?.code ? { code: extra.code } : {}), timestamp: new Date().toISOString() });
    emit?.log(level, message, stage, source, extra);
  };
  log('info', `操作人 ${operator} 发起${meta.operationText}，来源发布记录 #${sourceRecord.id}`, 'rollback');
  log('info', `本次恢复目标：#${restoredRecord.id}${restoredRecord.commitSha ? ` ${restoredRecord.commitSha.slice(0, 8)}` : ''}${restoredRecord.commitMessage ? ` ${restoredRecord.commitMessage}` : ''}`, 'validate');
  log('info', `保留子目录：${protectedSubDirs.length ? protectedSubDirs.join('、') : '无'}`, 'validate');

  // 存量部署目标配置安全性校验
  await assertDeployTargetSafety(target, {
    mode: meta.action,
    isCleanReplace: false,
    log,
    nginxInstance,
  });

  const restoreRecord = await createRecord({
    targetId: target.id,
    projectId: target.projectId,
    projectName: target.projectName,
    envName: target.envName || '测试',
    branch: `${meta.branchPrefix}-${sourceRecord.id}`,
    action: meta.action,
    sourceRecordId: sourceRecord.id,
    restoredRecordId: restoredRecord.id,
    ...restoredCommit,
    status: 'running',
    operator,
    releasePath: target.deployRoot,
    backupPath: '',
    logs,
  });

  try {
    currentStage = 'rollback';
    emit?.stage('rollback', 40, meta.progressTitle, `恢复目录备份 ${sourceRecord.backupPath}`);
    try {
      await effectiveWithSsh(server, async (conn) => {
      await assertPhysicalBackendRootIsolation(conn, target, deployUseSudo, payload.signal);
      await ensureDeployRootOperable(conn, server, target, deployUseSudo);
      const probe = await detectDeployRoot(conn, target.deployRoot, deployUseSudo, { nginxInstance });
      realRoot = probe.realRoot || target.deployRoot;
      if (realRoot !== target.deployRoot) {
        log('info', `检测到部署目录为软链接或存在重定向，真实路径为 ${realRoot}（配置路径为 ${target.deployRoot}），后续操作将在真实路径下执行`, 'validate');
      }

      // 通过统一锁根函数计算 lockRoot 并加锁（需求 6 / #63）
      const { lockRoot, otherRealRootsMap } = await resolveServerLockRoot(conn, {
        currentRoot: realRoot,
        serverId: target.serverId,
        currentTargetId: target.id,
        useSudo: deployUseSudo,
        alreadyResolved: true,
        log,
        logStage: 'rollback',
        signal: payload.signal,
      });
      const deployRootLock = await acquireDeployRootLocks(conn, {
        server,
        lockRoot,
        useSudo: deployUseSudo,
        recordId: restoreRecord.id,
        owner: { projectName: target.projectName, targetId: target.id, recordId: restoreRecord.id, operator, actionLabel: meta.operationText },
        signal: payload.signal,
        log,
        logStage: 'rollback',
        waitHint: `轮到后自动${meta.operationText}`,
        onWait: (wait) => emit?.stage('waiting-deploy-lock', 40, wait.message, wait.detail),
      });
      if (deployRootLock.waited) emit?.stage('rollback', 40, meta.progressTitle, `恢复目录备份 ${sourceRecord.backupPath}`);

      try {
        try {
          // 拿到锁之后、探测之前，清理过期暂存与垃圾箱
        await cleanupExpiredStagingAndTrash(conn, realRoot, deployUseSudo, log);

        // 回滚/撤销回滚对探测到的真实路径做风险分级校验，block 即中止
        const nginxPaths = resolveNginxPaths(nginxInstance, target);
        const realRootRisk = classifyDeployRootRisk(realRoot, { nginxPaths });
        if (realRootRisk.level === 'block') {
          throw new Error(`探测到的真实部署根目录 ${realRoot} 存在高危风险（${realRootRisk.reason}），操作已中止`);
        }

        const retentionPolicy = resolveDeployRetentionPolicy(target);
        const hashedDirs = retentionPolicy.hashedAssetDirs;
        await preflightCheckRollback(conn, { ...target, deployRoot: realRoot }, sourceRecord.backupPath, log, deployUseSudo, hashedDirs, {
          extraInlineRoots: [normalizeDeployRootPath(target.deployRoot)],
        });

        // 解析当前目标生效的状态仓布局（优先固定 stateRoot → 粘性旧仓 → 新仓，首次自动固化落库）
        const stateState = await resolveActiveDeployStateLayout(conn, {
          realRoot,
          nginxInstance,
          useSudo: deployUseSudo,
          log,
          otherTargetRoots: [...otherRealRootsMap.values()],
          target,
        });
        activeStateLayout = stateState.layout;
        activeCasSupported = stateState.casSupported;

        // 先算 restorePlan，再备份待变更项，kind 与 restorePlan.kind 对齐
        const restorePlan = await detectBackupRestorePlan(
          conn,
          { ...target, deployRoot: realRoot },
          sourceRecord.backupPath,
          protectedSubDirs,
          deployUseSudo,
          { realRoot, stateLayout: activeStateLayout, hashedDirs }
        );
        targetRestoreNames = restorePlan.restoreNames || [];
        if (restorePlan.warningMessage) {
          log('warn', restorePlan.warningMessage, 'cleanup');
        }
        if (restorePlan.skippedOldBackupNames?.length) {
          log(
            'info',
            `旧备份里有未识别的项，没有自动恢复，如需要可手动从 ${sourceRecord.backupPath}/${restorePlan.skippedOldBackupNames.join('、')} 拷回`,
            'cleanup'
          );
        }
        log('info', `待恢复条目名单：${restorePlan.restoreNames.join('、') || '无'}`, 'rollback');
        log('info', `待清理旧条目名单：${restorePlan.removeNames.join('、') || '无'}`, 'rollback');

        const existingSet = new Set(probe.existingNames);
        const namesToBackupSet = new Set(restorePlan.removeNames);
        for (const rName of restorePlan.restoreNames) {
          if (existingSet.has(rName)) {
            namesToBackupSet.add(rName);
          }
        }
        const namesToBackup = [...namesToBackupSet].sort();

        const useCasForCurrent = activeStateLayout?.mode === 'external' && activeCasSupported;
        const currentBackupRoot = activeStateLayout?.backupRoot || path.posix.join(realRoot, LEGACY_BACKUP_DIR_NAME);
        const currentReleaseName = `${meta.branchPrefix}-${createReleaseName()}`;
        currentBackup = path.posix.join(currentBackupRoot, currentReleaseName);
        const restoreIsEntryOnly = isEntryOnlyBackupKind(restorePlan.kind);

        if (useCasForCurrent) {
          const currentKind = restoreIsEntryOnly ? BACKUP_KINDS.casEntryOnly : BACKUP_KINDS.casFull;
          await execSsh(
            conn,
            buildCasBackupDeployRootCommand({
              rootPath: realRoot,
              backupPath: currentBackup,
              objectsDir: activeStateLayout.objectsDir,
              manifestDir: activeStateLayout.manifestDir,
              legacyManifestDir: activeStateLayout.legacyManifestDir,
              kind: currentKind,
              protectedSubDirs,
              namesToBackup,
              hashedDirs,
              meta: { releaseName: currentReleaseName, branch: `${meta.branchPrefix}-${sourceRecord.id}` },
              useSudo: deployUseSudo,
            }),
            { label: '执行操作前 CAS 备份' }
          );
        } else {
          await execSsh(conn, buildRemoteMkdirCommand(currentBackup, deployUseSudo), {
            label: '创建操作前备份目录',
          });
          await execSsh(
            conn,
            buildBackupDeployRootCommand(realRoot, currentBackup, protectedSubDirs, deployUseSudo, {
              kind: restoreIsEntryOnly ? BACKUP_KINDS.entryOnly : BACKUP_KINDS.full,
              namesToBackup,
              isOverlayUpload: restoreIsEntryOnly,
              hashedDirs,
              manifestDir: activeStateLayout?.manifestDir || '',
            }),
            { label: '备份当前目录' }
          );
        }
        currentBackupCreated = true;

        const sourceExtInfo = parseExternalBackupPath(sourceRecord.backupPath);
        const sourceObjectsDir = sourceExtInfo.objectsDir || activeStateLayout?.objectsDir || '';
        const targetManifestDir = activeStateLayout?.manifestDir || '';
        const restoreCmd = isCasBackupKind(restorePlan.kind) && sourceObjectsDir
          ? buildCasRestoreDeployRootCommand({
              rootPath: realRoot,
              backupPath: sourceRecord.backupPath,
              objectsDir: sourceObjectsDir,
              manifestDir: targetManifestDir,
              protectedSubDirs,
              restoreNames: restorePlan.restoreNames,
              removeNames: restorePlan.removeNames,
              useSudo: deployUseSudo,
            })
          : buildRestoreDeployRootCommand(realRoot, sourceRecord.backupPath, protectedSubDirs, deployUseSudo, {
              restoreNames: restorePlan.restoreNames,
              removeNames: restorePlan.removeNames,
              isEntryOnly: restoreIsEntryOnly,
              manifestDir: targetManifestDir,
            });
        await execSsh(conn, restoreCmd, {
          label: '恢复目录备份',
        });

        const testResult = await runNginxTest(conn, server, nginxInstance);
        log('success', `${testResult.stderr || testResult.stdout}`.trim() || 'nginx -t 校验通过', 'nginx');
        reloadInFlight = true;
        await reloadNginx(conn, server, nginxInstance);
        reloadInFlight = false;
        log('success', 'Nginx 重载完成', 'reload');
        rollbackEffective = true;
        await markReleaseStateSafely(restoreRecord.id, RECORD_RELEASE_STATES.effective, {
          ...restoredCommit,
          releasePath: target.deployRoot,
          backupPath: currentBackup,
          restoredRecordId: restoredRecord.id,
          backupRecordId: sourceRecord.id,
        }, log);
        } catch (rollbackError) {
          if (!rollbackEffective && reloadInFlight && isReloadOutcomeUnknownError(rollbackError)) {
            log('error', `${RELOAD_OUTCOME_UNKNOWN_MESSAGE}；本次不自动恢复操作前目录${currentBackup ? `，操作前备份保留在：${currentBackup}` : ''}`, 'reload');
            await markReleaseStateSafely(restoreRecord.id, RECORD_RELEASE_STATES.reloadUnknown, { backupPath: currentBackup }, log);
            throw rollbackError;
          }
          if (!rollbackEffective && currentBackupCreated && currentBackup && !rollbackRootRestored) {
            rollbackRootRestored = await restoreDeployRootFromBackup(conn, { ...target, deployRoot: realRoot }, currentBackup, '恢复操作前目录', protectedSubDirs, deployUseSudo, {
              realRoot,
              log,
              extraRemoveNames: targetRestoreNames,
              stateLayout: activeStateLayout,
            }).catch(() => false);
            if (rollbackRootRestored) {
              log('warn', `${meta.operationText}失败，已恢复部署目录到操作前状态：${currentBackup}`, 'cleanup');
              await removeRemotePath(conn, server, currentBackup, `清理失败${meta.operationText}备份目录`, deployUseSudo).catch(() => {});
              log('warn', `${meta.operationText}失败，已触发失败备份清理：${currentBackup}`, 'cleanup');
            } else {
              log('error', `${meta.operationText}失败，部署目录自动恢复失败，请人工检查备份目录：${currentBackup}`, 'cleanup');
            }
          }
          throw rollbackError;
        }

        // === 以下为生效后收尾阶段（reload 成功后）：任意异常或租约失效只记告警，绝不恢复操作前目录 ===
        try {
          backupPruneOutcome = await pruneRemoteBackups(conn, { ...target, deployRoot: realRoot }, log, deployUseSudo, {
            stateLayout: activeStateLayout,
          });
          backupRetentionSynced = Boolean(backupPruneOutcome?.ok);
        } catch (pruneError) {
          log('warn', `远端${meta.operationText}已生效，但清理旧备份失败，本次不再恢复操作前目录：${pruneError?.message || pruneError}`, 'cleanup');
        }
      } finally {
        await deployRootLock.release();
      }
      });
    } catch (sshTailError) {
      if (!rollbackEffective) throw sshTailError;
      log('warn', `远端${meta.operationText}已生效，但远端收尾阶段异常，本次不再恢复操作前目录：${sshTailError?.message || sshTailError}`, 'cleanup');
    }

    const finishedAt = new Date().toISOString();
    const successPayload = {
      status: 'success',
      ...restoredCommit,
      releasePath: target.deployRoot,
      backupPath: currentBackup,
      restoredRecordId: restoredRecord.id,
      backupRecordId: sourceRecord.id,
      logs,
      finishedAt,
    };
    let recordPersisted = false;
    try {
      const updated = await effectiveUpdateRecord(restoreRecord.id, successPayload);
      if (updated) {
        successRecord = updated;
        recordPersisted = true;
      } else {
        log('warn', `远端${meta.operationText}已生效，但未找到对应恢复记录，跳过成功状态落库，本次不再恢复操作前目录`, 'cleanup');
        successRecord = { ...restoreRecord, ...successPayload };
      }
    } catch (persistError) {
      log(
        'warn',
        `远端${meta.operationText}已生效，但写入成功记录失败，本次不再恢复操作前目录：${persistError?.message || persistError}`,
        'cleanup'
      );
      successRecord = (await finalizeEffectiveRecordSafely(restoreRecord.id, successPayload, log))
        || { ...restoreRecord, ...successPayload, releaseState: RECORD_RELEASE_STATES.effective };
    }

    currentStage = 'finish';
    emit?.stage('finish', 100, meta.finishTitle, meta.successDetail);
    if (recordPersisted) {
      try {
        let shouldSyncLogs = false;
        if (backupRetentionSynced) {
          const backupReferenceResult = await pruneLocalBackupReferences(target.id, log, target, backupPruneOutcome);
          shouldSyncLogs = shouldSyncLogs || backupReferenceResult.clearedRecords > 0;
        }
        const pruneResult = await pruneLocalRecords(target.projectId, log);
        shouldSyncLogs = shouldSyncLogs || pruneResult.deletedRecords > 0;
        if (shouldSyncLogs) {
          successRecord = (await effectiveUpdateRecord(restoreRecord.id, { logs })) || successRecord;
        }
      } catch (error) {
        log('warn', `操作记录已保存，但清理旧记录失败：${error?.message || error}`, 'cleanup');
      }
    }
    emit?.result(successRecord);
    return successRecord;
  } catch (error) {
    if (successRecord) return successRecord;
    if (rollbackEffective) {
      log('warn', `远端${meta.operationText}已生效，后续收尾异常，本次不再恢复操作前目录：${error?.message || error}`, 'cleanup');
      const fallbackPayload = {
        status: 'success',
        ...restoredCommit,
        releasePath: target.deployRoot,
        backupPath: currentBackup,
        restoredRecordId: restoredRecord.id,
        backupRecordId: sourceRecord.id,
        logs,
        finishedAt: new Date().toISOString(),
      };
      const fallbackRecord = (await finalizeEffectiveRecordSafely(restoreRecord.id, fallbackPayload, log))
        || { ...restoreRecord, ...fallbackPayload, releaseState: RECORD_RELEASE_STATES.effective };
      emit?.result(fallbackRecord);
      return fallbackRecord;
    }
    logOperationFailure(log, error, 'error');
    if (!currentBackupCreated && currentBackup) {
      await effectiveWithSsh(server, async (conn) => {
        await removeRemotePath(conn, server, currentBackup, `清理未创建完成的${meta.operationText}备份目录`, deployUseSudo);
      }).catch(() => {});
    }
    let failedRecord = await updateRecord(restoreRecord.id, {
      status: 'failed',
      backupPath: '',
      logs,
      finishedAt: new Date().toISOString(),
    });
    const pruneResult = await pruneLocalRecords(target.projectId, log);
    if (pruneResult.deletedRecords > 0) {
      failedRecord = await updateRecord(restoreRecord.id, { logs });
    }
    emit?.error(error instanceof Error ? error.message : String(error), currentStage, getSshFailureEventExtra(error));
    throw error;
  }
}

/**
 * 回滚发布记录
 * @param {number} recordId - 发布记录 ID
 * @param {Object} payload - 回滚参数
 * @param {Object} emit - 进度输出器
 * @returns {Promise<Object>} 回滚记录
 */
export async function rollbackRecord(recordId, payload, emit) {
  const sourceRecord = await getRecord(recordId);
  const target = sourceRecord ? await getTarget(sourceRecord.targetId) : null;
  if (target?.projectType === 'backend') return restoreBackendRecord(recordId, payload, emit, 'rollback');
  return restoreRecordVersion(recordId, payload, emit, 'rollback');
}

/**
 * 撤销回滚发布记录
 * @param {number} recordId - 回滚记录 ID
 * @param {Object} payload - 撤销参数
 * @param {Object} emit - 进度输出器
 * @returns {Promise<Object>} 撤销回滚记录
 */
export async function undoRollbackRecord(recordId, payload, emit) {
  const sourceRecord = await getRecord(recordId);
  const target = sourceRecord ? await getTarget(sourceRecord.targetId) : null;
  if (target?.projectType === 'backend') return restoreBackendRecord(recordId, payload, emit, 'undoRollback');
  return restoreRecordVersion(recordId, payload, emit, 'undoRollback');
}
