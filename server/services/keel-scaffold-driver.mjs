/**
 * Keel UI v4 微应用创建驱动引擎
 * @description 统一复用 `@keel-ui/create` 官方内核（优先加载已安装的 `@keel-ui/create/core`，
 * 未安装时无缝回退至同构内置 `server/vendor/keel-create-core.bundle.mjs`），
 * 保障雨燕平台与命令行 `npx @keel-ui/create` 产出 100% 字节级一致的 Keel v4 微应用。
 */

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { APP_UPDATE_MIRROR_URLS } from '../config/constants.mjs';
import { resolveFrontendToolchain } from './frontend-toolchain-service.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 内置零依赖同构内核路径（由 keel-ui/scripts/quality/build-create-skill-bundle.mjs 构建）。 */
export const VENDOR_KEEL_CREATE_CORE_PATH = path.resolve(__dirname, '..', 'vendor', 'keel-create-core.bundle.mjs');

let cachedCoreModulePromise = null;

/**
 * 动态加载 Keel 脚手架核心模块（支持注入自定义 loader 便于单元测试）。
 * 默认使用随 `server/vendor/` 一同打包的零依赖同构内核，避免内嵌服务声明额外外部依赖；
 * 若部署环境显式通过 `YUYAN_KEEL_CREATE_CORE_MODULE` 指定已安装的 `@keel-ui/create/core` 路径或模块名，则优先加载。
 * @param {() => Promise<Record<string, any>>} [customLoader] - 可选单测注入加载器
 * @returns {Promise<Record<string, any>>} 核心导出对象
 */
export async function loadKeelCreateCore(customLoader) {
  if (typeof customLoader === 'function') {
    return customLoader();
  }
  if (!cachedCoreModulePromise) {
    cachedCoreModulePromise = (async () => {
      const overrideModule = String(process.env.YUYAN_KEEL_CREATE_CORE_MODULE || '').trim();
      if (overrideModule) {
        try {
          const target = path.isAbsolute(overrideModule) ? pathToFileURL(overrideModule).href : overrideModule;
          return await import(target);
        } catch {
          // 显式覆写加载失败时回退内置同构内核
        }
      }
      return import(pathToFileURL(VENDOR_KEEL_CREATE_CORE_PATH).href);
    })();
  }
  return cachedCoreModulePromise;
}

/**
 * 为 Keel v4 脚手架子进程组装安全受管环境变量：
 * 1. 将当前受管 Node 所在 bin 目录前置到 PATH（解决 macOS/Windows GUI 启动丢失 PATH 问题）；
 * 2. 通过 `frontend-toolchain-service` 接入预置/缓存 `pnpm@12.28.0` 并关闭 pnpm 自下载。
 * @param {{ template: Record<string, any>, signal?: AbortSignal, emit?: any }} params
 * @returns {Promise<Record<string, string | undefined>>}
 */
async function buildManagedKeelEnv({ template, signal, emit }) {
  const nodeBinDir = path.dirname(process.execPath);
  const pathDelimiter = process.platform === 'win32' ? ';' : ':';
  const rawPath = String(process.env.PATH ?? process.env.Path ?? '').trim();
  const basePath = rawPath ? `${nodeBinDir}${pathDelimiter}${rawPath}` : nodeBinDir;

  let toolchainEnv = {
    PATH: basePath,
    npm_config_manage_package_manager_versions: 'false',
  };

  try {
    const toolchain = await resolveFrontendToolchain({
      repoDir: '',
      installCommand: 'pnpm install --lockfile-only',
      defaultPnpmVersion: template.recommendedPnpm || '12.28.0',
      basePath,
      signal,
      log: (level, message) => emit?.log(level, message, 'generate'),
    });
    if (toolchain?.env && Object.keys(toolchain.env).length > 0) {
      toolchainEnv = {
        ...toolchainEnv,
        ...toolchain.env,
      };
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    emit?.log('warn', `准备 pnpm@${template.recommendedPnpm || '12.28.0'} 工具链失败，将沿用默认环境：${error?.message || error}`, 'generate');
  }

  return {
    ...process.env,
    ...toolchainEnv,
    // 禁用子进程内任何交互式提示与冗余升级探测
    CI: '1',
    KEEL_CREATE_NO_UPDATE_CHECK: '1',
  };
}

/**
 * 使用 Keel 官方内核执行 Keel UI v4 微应用生成全流程。
 *
 * @param {{
 *   template: Record<string, any>,
 *   appName: string,
 *   appNameZh: string,
 *   description?: string,
 *   port: number,
 *   activeRule: string,
 *   apiBase: string,
 *   proxyTarget: string,
 *   openapiUrl?: string,
 *   clean?: boolean,
 *   workRoot: string,
 *   signal?: AbortSignal,
 *   emit?: { stage?: Function, log?: Function },
 *   loadCoreFn?: () => Promise<Record<string, any>>,
 * }} params
 * @returns {Promise<{
 *   projectDir: string,
 *   fullActiveRule: string,
 *   templateCommit: string,
 *   provisionSource: string,
 *   dependencyUpdates: any[],
 *   lockfile: string,
 *   skills: string,
 *   warnings: string[],
 * }>}
 */
export async function generateKeelMicroApp({
  template,
  appName,
  appNameZh,
  description = '',
  port = 8081,
  activeRule = '',
  apiBase = '',
  proxyTarget = 'http://127.0.0.1:3000',
  openapiUrl = '',
  clean = false,
  workRoot,
  signal,
  emit,
  loadCoreFn,
}) {
  const core = await loadKeelCreateCore(loadCoreFn);
  const managedEnv = await buildManagedKeelEnv({ template, signal, emit });

  // 缓存目录必须遵循 @keel-ui/create 的 tmpdir + keel-frontend-template 前缀安全校验
  const safeCacheDir = path.join(os.tmpdir(), 'keel-frontend-template-yuyan-v4-cache');

  emit?.stage?.('pull-template', 18, '拉取 Keel v4 模板', '准备通过多通道源同步最新 Keel UI v4 模板');

  const resolveInput = {
    name: appName,
    nameZh: appNameZh || appName,
    description,
    port,
    activeRule: activeRule || undefined,
    apiBase: apiBase || undefined,
    proxyTarget: proxyTarget || 'http://127.0.0.1:3000',
    targetDir: workRoot,
    openapiUrl: openapiUrl || undefined,
    uiGeneration: 'v4',
    templateUrl: template.repoUrl,
    templateBranch: template.branch || 'v4',
    templateTarball: template.tarballSource || undefined,
    templateSource: template.templateSource || 'auto',
    templateMirrors: APP_UPDATE_MIRROR_URLS,
    cacheDir: safeCacheDir,
    clean: Boolean(clean),
    // 服务端创建保持项目可移植：不读取服务端宿主 ~/.cursor，项目内置 @keel-ui/mcp 供成员按需执行 pnpm mcp:setup
    mcp: 'none',
    offline: Boolean(template.tarballSource && !/^https?:\/\//i.test(template.tarballSource)),
  };

  const { resolved, warnings: resolveWarnings } = await core.resolveOptions(resolveInput, {
    probePort: false,
  });

  for (const warn of resolveWarnings || []) {
    emit?.log?.('warn', warn, 'validate');
  }

  let currentStage = 'pull-template';
  const genResult = await core.generate(resolved, {
    signal,
    env: managedEnv,
    cwd: workRoot,
    allowGitPrompt: false,
    scaffoldStdout: 'stderr',
    onProgress: (msg) => {
      const text = String(msg || '').trim();
      if (!text) return;
      if (/模板骨架生成|去模板化|实例化/.test(text) && currentStage === 'pull-template') {
        currentStage = 'generate';
        emit?.stage?.('generate', 42, '生成与去模板化', text);
      } else if (/依赖|pnpm-lock|Skills|AI Skills/.test(text) && currentStage !== 'install-sync-skills') {
        currentStage = 'install-sync-skills';
        emit?.stage?.('install-sync-skills', 72, '对齐依赖与 AI Skills', text);
      }
      emit?.log?.('info', text, currentStage);
    },
  });

  for (const dep of genResult.dependencyUpdates || []) {
    if (dep.status === 'updated') {
      emit?.log?.('success', `${dep.name} 已对齐最新兼容版本：${dep.from} -> ${dep.to}`, 'install-sync-skills');
    }
  }
  for (const warn of genResult.warnings || []) {
    emit?.log?.('warn', warn, currentStage);
  }

  emit?.log?.(
    'success',
    `Keel UI v4 微应用生成完成（通道：${genResult.templateProvisionSource || 'git'}，模板提交：${String(genResult.templateCommit || '').slice(0, 8)}）`,
    'install-sync-skills'
  );

  return {
    projectDir: genResult.targetPath,
    fullActiveRule: genResult.fullActiveRule,
    templateCommit: genResult.templateCommit || '',
    provisionSource: genResult.templateProvisionSource || 'git',
    dependencyUpdates: genResult.dependencyUpdates || [],
    lockfile: genResult.lockfile || 'unchanged',
    skills: genResult.skills || 'skipped',
    warnings: genResult.warnings || [],
  };
}
