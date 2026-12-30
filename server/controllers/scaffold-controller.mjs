/**
 * 脚手架创建控制器（V2 双轨架构）
 * @description
 * 1. 支持多轨模板注册表（默认 YSS UI v1 存量轨 + 可选 Keel UI v4 新一代轨）；
 * 2. Keel v4 轨直接复用 `@keel-ui/create` 官方内核（全量去模板化、纯净骨架、依赖/Skills 对齐与零残留自检）；
 * 3. YSS v1 轨在跨进程模板锁保护下调用受管 `process.execPath` 与 `frontend-toolchain-service`，彻底消灭并发撕裂、GUI PATH 丢失与静默推空仓缺陷；
 * 4. 全链路绑定 `AbortSignal` 级联取消与纯 Node 跨平台 ZIP 打包（兼容 Windows/macOS/Linux）。
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { GITLAB_HOST, GITLAB_TOKEN } from '../config/constants.mjs';
import { ensureDir, ensureGitignore, cleanup, normalizeBase } from '../utils/file-utils.mjs';
import { parseGitPushError } from '../utils/error-parser.mjs';
import { withHiddenWindow } from '../utils/child-process.mjs';
import { createZipArchiveFromDir } from '../utils/zip-utils.mjs';
import { createProject, updateProject, deleteProject, checkTokenPermissions } from '../services/gitlab-service.mjs';
import { initAndPushRepo } from '../services/git-service.mjs';
import {
  pullLatestTemplateUnlocked,
  getTemplateScriptPath,
  withTemplateRepoLock,
} from '../services/template-service.mjs';
import {
  listPublicScaffoldTemplates,
  resolveScaffoldTemplate,
} from '../services/scaffold-catalog-service.mjs';
import { generateKeelMicroApp } from '../services/keel-scaffold-driver.mjs';
import { resolveFrontendToolchain } from '../services/frontend-toolchain-service.mjs';
import { redactAgentValue } from '../services/agent-security.mjs';
import { validateScaffoldGitlabConfig } from '../services/scaffold-validation.mjs';
import { isGitlabHostAllowed } from '../services/gitlab-host-policy.mjs';
import { getScaffoldArchivePath, registerScaffoldDownload } from './download-controller.mjs';

/** 默认后端代理目标地址（保持真实本地开发语义，绝不篡改为雨燕平台端口）。 */
const DEFAULT_PROXY_TARGET = 'http://127.0.0.1:3000';

/**
 * 规范化后端代理目标地址。
 * @param {unknown} rawProxyTarget - 请求传入的 proxyTarget
 * @returns {string} 规范化后的代理目标
 */
export function resolveScaffoldProxyTarget(rawProxyTarget) {
  const trimmed = String(rawProxyTarget || '').trim();
  return trimmed || DEFAULT_PROXY_TARGET;
}

function isProgressStreamRequest(req) {
  const streamQuery = String(req.query?.stream || '').toLowerCase();
  if (streamQuery === '1' || streamQuery === 'true') return true;

  const accept = String(req.headers.accept || '');
  const streamHeader = String(req.headers['x-progress-stream'] || '');
  return accept.includes('application/x-ndjson') || accept.includes('text/event-stream') || streamHeader === '1';
}

function splitLines(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function createProgressEmitter(res, streamMode) {
  const write = (payload) => {
    const event = {
      timestamp: new Date().toISOString(),
      ...payload,
    };

    if (streamMode && !res.writableEnded) {
      res.write(`${JSON.stringify(event)}\n`);
    }

    return event;
  };

  return {
    stage(stage, percent, message, detail = '') {
      return write({
        type: 'stage',
        stage,
        percent,
        message,
        detail,
      });
    },
    log(level, message, stage = '') {
      return write({
        type: 'log',
        level,
        stage,
        message,
      });
    },
    result(data) {
      return write({
        type: 'result',
        data,
      });
    },
    error(message, stage = '') {
      return write({
        type: 'error',
        stage,
        message,
      });
    },
  };
}

function runCommand(command, args, { cwd, env, label, signal, shell, onStdout, onStderr } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(`${label || command} 已取消`));
      return;
    }

    const child = spawn(
      command,
      args,
      withHiddenWindow({
        cwd,
        env: env || process.env,
        shell: Boolean(shell),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    );

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {}
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const detach = () => signal?.removeEventListener?.('abort', onAbort);

    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      onStdout?.(text);
    });

    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      onStderr?.(text);
    });

    child.on('error', (error) => {
      detach();
      reject(error);
    });

    child.on('close', (code) => {
      detach();
      if (signal?.aborted) {
        reject(new Error(`${label || command} 已取消`));
        return;
      }
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }

      const suffix = stderr || stdout ? `\n${stderr || stdout}` : '';
      reject(new Error(`${label || command} 执行失败，退出码 ${code}${suffix}`));
    });
  });
}

async function pathExists(targetPath) {
  try {
    await fs.stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readJson(filePath) {
  const content = await fs.readFile(filePath, 'utf8');
  return JSON.parse(content);
}

async function writeJson(filePath, value) {
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function compareStableVersions(a, b) {
  const parse = (version) => String(version).replace(/^v/, '').split('-')[0].split('.').map((part) => Number(part));
  const [aMajor = 0, aMinor = 0, aPatch = 0] = parse(a);
  const [bMajor = 0, bMinor = 0, bPatch = 0] = parse(b);

  if (aMajor !== bMajor) return aMajor - bMajor;
  if (aMinor !== bMinor) return aMinor - bMinor;
  return aPatch - bPatch;
}

async function fetchLatestPackageVersion(packageName, cwd, signal) {
  try {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const { stdout } = await runCommand(npmCmd, ['view', packageName, 'versions', '--json'], {
      cwd,
      signal,
      shell: process.platform === 'win32',
      label: `获取 ${packageName} 版本`,
    });
    const rawVersions = JSON.parse(stdout);
    const versions = (Array.isArray(rawVersions) ? rawVersions : [rawVersions])
      .filter((version) => typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version));

    if (versions.length === 0) {
      return null;
    }

    return versions.sort(compareStableVersions).at(-1);
  } catch {
    return null;
  }
}

/**
 * 为 YSS UI v1 存量模板同步组件库最新版本，并通过受管 frontend-toolchain-service 刷新锁文件。
 */
async function syncLegacyYssDependencyVersions(projectDir, emit, signal) {
  const packageJsonPath = path.join(projectDir, 'packages', 'package.json');
  if (!(await pathExists(packageJsonPath))) {
    emit?.log('warn', '未找到 packages/package.json，跳过组件库版本校正', 'generate');
    return;
  }

  const packageJson = await readJson(packageJsonPath);
  const packagesDir = path.dirname(packageJsonPath);
  const packagesToSync = [
    '@yss-ui/components',
    '@yss-ui/hooks',
    '@yss-ui/utils',
    '@yss-ui/theme',
    '@ycwang-dev/components',
    '@ycwang-dev/hooks',
    '@ycwang-dev/utils',
  ];

  emit?.log('info', '开始校正 YSS UI 存量模板中的组件库依赖版本', 'generate');

  let changed = false;
  for (const packageName of packagesToSync) {
    if (signal?.aborted) throw new Error('创建已取消');
    if (!packageJson.dependencies?.[packageName]) {
      continue;
    }

    const latestVersion = await fetchLatestPackageVersion(packageName, projectDir, signal);
    if (!latestVersion) {
      emit?.log('warn', `${packageName} 最新版本获取失败，保留当前值`, 'generate');
      continue;
    }

    const newRange = `^${latestVersion}`;
    const oldRange = packageJson.dependencies[packageName];
    if (oldRange === newRange) {
      emit?.log('info', `${packageName} 已是最新版本 ${newRange}`, 'generate');
      continue;
    }

    packageJson.dependencies[packageName] = newRange;
    changed = true;
    emit?.log('success', `${packageName} 已更新：${oldRange} -> ${newRange}`, 'generate');
  }

  if (!changed) {
    return;
  }

  await writeJson(packageJsonPath, packageJson);

  try {
    const toolchain = await resolveFrontendToolchain({
      repoDir: projectDir,
      installCommand: 'pnpm install --lockfile-only --ignore-scripts',
      signal,
      log: (level, message) => emit?.log(level, message, 'generate'),
    });
    const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
    const lockTargetDir = (await pathExists(path.join(projectDir, 'pnpm-workspace.yaml'))) ? projectDir : packagesDir;
    emit?.log('info', `正在刷新 ${path.relative(projectDir, lockTargetDir) || '根目录'} pnpm-lock.yaml`, 'generate');
    await runCommand(pnpmCmd, ['install', '--lockfile-only', '--ignore-scripts'], {
      cwd: lockTargetDir,
      env: { ...process.env, ...(toolchain?.env || {}) },
      shell: process.platform === 'win32',
      signal,
      label: '刷新锁文件',
      onStdout: (text) => {
        for (const line of splitLines(text)) {
          emit?.log('info', line, 'generate');
        }
      },
      onStderr: (text) => {
        for (const line of splitLines(text)) {
          emit?.log('warn', line, 'generate');
        }
      },
    });
  } catch (lockError) {
    if (signal?.aborted) throw lockError;
    emit?.log(
      'warn',
      `刷新 pnpm-lock.yaml 失败：${lockError instanceof Error ? lockError.message : String(lockError)}`,
      'generate'
    );
  }
}

/**
 * GET /scaffold-api/templates
 * 返回当前平台支持的微应用模板列表（YSS UI v1 默认 + Keel UI v4 可选）。
 */
export function handleListScaffoldTemplates(_req, res) {
  res.json({
    success: true,
    data: listPublicScaffoldTemplates(),
  });
}

/**
 * 处理脚手架项目创建请求
 * @param {Object} req - Express 请求对象
 * @param {Object} res - Express 响应对象
 */
export async function handleCreateScaffold(req, res) {
  let workRoot = '';
  const abortController = new AbortController();
  const handleDisconnect = () => {
    if (!res.writableEnded && !abortController.signal.aborted) {
      abortController.abort(new Error('客户端已取消或断开连接'));
    }
  };
  req.on('aborted', handleDisconnect);
  res.on('close', handleDisconnect);

  try {
    console.log('[scaffold-controller] 收到创建请求:', JSON.stringify(redactAgentValue(req.body || {}), null, 2));

    // 1. 解析请求参数与目标模板轨道
    const {
      templateId = '',
      framework = '',
      appName,
      appNameZh = '',
      description = '',
      port = 8081,
      activeRule = '',
      apiBase = '/api',
      proxyTarget = DEFAULT_PROXY_TARGET,
      openapiUrl = '',
      clean = false,
      createRepo = false,
      gitlabHost = GITLAB_HOST,
      gitlabToken = GITLAB_TOKEN,
      namespaceId,
      visibility = 'private',
    } = req.body || {};

    // 2. 参数验证
    if (!appName || typeof appName !== 'string') {
      return res.status(400).json({ error: 'appName 必填' });
    }

    let template;
    try {
      template = resolveScaffoldTemplate({ templateId, framework });
    } catch (templateErr) {
      return res.status(400).json({ error: templateErr instanceof Error ? templateErr.message : '无效模板类型' });
    }

    const gitlabConfigError = validateScaffoldGitlabConfig({ createRepo, gitlabHost, gitlabToken, namespaceId });
    if (gitlabConfigError) {
      return res.status(400).json({ error: gitlabConfigError });
    }

    const finalProxyTarget = resolveScaffoldProxyTarget(proxyTarget);

    const streamMode = isProgressStreamRequest(req);
    if (streamMode) {
      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
    }

    const emit = createProgressEmitter(res, streamMode);
    emit.stage('validate', 5, '参数校验', `已选定模板：${template.label}`);
    emit.log('info', `模板轨道：${template.label}（${template.id}）`, 'validate');

    // 3. 创建本次任务独立临时工作目录
    workRoot = path.join(os.tmpdir(), `scaffold-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    await ensureDir(workRoot);
    emit.log('info', `创建临时工作目录：${workRoot}`, 'generate');

    // 4. 按模板驱动执行骨架实例化（任何生成失败立即中止，严禁推空仓！）
    let projectDir = path.join(workRoot, appName);
    let resolvedActiveRule = normalizeBase(activeRule);
    let provisionSource = 'git';
    let templateCommit = '';

    if (template.driver === 'keel-create-core') {
      const keelResult = await generateKeelMicroApp({
        template,
        appName,
        appNameZh: appNameZh || appName,
        description,
        port,
        activeRule,
        apiBase,
        proxyTarget: finalProxyTarget,
        openapiUrl,
        clean: Boolean(clean),
        workRoot,
        signal: abortController.signal,
        emit,
      });
      projectDir = keelResult.projectDir;
      resolvedActiveRule = normalizeBase(keelResult.fullActiveRule || activeRule);
      provisionSource = keelResult.provisionSource;
      templateCommit = keelResult.templateCommit;
    } else {
      // YSS UI v1 存量轨：跨进程模板仓互斥锁保护 + 受管 process.execPath 执行 + 严格失败阻断
      emit.log('info', '开始拉取最新 YSS UI v1 模板仓库', 'pull-template');
      emit.stage('pull-template', 18, '拉取模板', '正在同步最新模板仓库');

      await withTemplateRepoLock(
        template.cachePath,
        async () => {
          await pullLatestTemplateUnlocked({
            repoPath: template.cachePath,
            repoUrl: template.repoUrl,
            branch: template.branch,
            signal: abortController.signal,
            onLog: (level, msg) => emit.log(level, msg, 'pull-template'),
          });

          const scriptPath = getTemplateScriptPath(template.cachePath);
          if (!(await pathExists(scriptPath))) {
            throw new Error(`模板仓库中未找到脚手架脚本：${scriptPath}，请检查网络或模板配置`);
          }
          emit.log('success', '模板仓库已同步完成', 'pull-template');

          emit.stage('generate', 42, '生成项目', '正在写入项目骨架与配置文件');
          emit.stage('install-sync-skills', 72, 'Node 同步 skills', '直接调用本地 skills-cli 写入 .agent/skills');
          emit.log('info', '正在通过受管 Node 运行脚手架并同步最新 skills', 'install-sync-skills');

          await executeLegacyScaffoldScript({
            scriptPath,
            appName,
            workRoot,
            port,
            activeRule,
            apiBase,
            proxyTarget: finalProxyTarget,
            openapiUrl,
            signal: abortController.signal,
            emit,
          });
        },
        { signal: abortController.signal }
      );

      // 强制校验产物非空，杜绝空目录进入 GitLab 推送或 ZIP 打包
      if (!(await pathExists(path.join(projectDir, 'package.json')))) {
        throw new Error('脚手架生成后缺少根 package.json，已中止后续流程以防推送残缺项目');
      }

      await ensureGitignore(projectDir);
      await syncLegacyYssDependencyVersions(projectDir, emit, abortController.signal);
      emit.log('success', '项目目录、.gitignore 与依赖版本已准备完成', 'generate');
    }

    if (abortController.signal.aborted) {
      throw new Error('创建已取消');
    }

    let gitlab = null;
    let downloadPath = null;

    // 5. 根据 createRepo 决定后续交付方式
    if (createRepo) {
      emit.stage('gitlab-create-push', 92, 'GitLab 创建 / 推送', '正在创建远程仓库并推送代码');
      gitlab = await handleGitlabFlow({
        appName,
        description,
        projectDir,
        gitlabHost,
        gitlabToken,
        namespaceId,
        visibility,
        topics: template.gitlabTopics,
        workRoot,
        signal: abortController.signal,
        emit,
      });

      await cleanup(workRoot);
      workRoot = '';
      emit.log('success', '临时工作目录已清理', 'finalize');
    } else {
      const timestamp = Date.now();
      const archivePath = getScaffoldArchivePath(appName, timestamp);
      await ensureDir(path.dirname(archivePath));
      emit.stage('package-download', 92, '下载包准备', '正在打包下载归档');
      emit.log('info', `正在通过内置 ZIP 引擎打包：${path.basename(archivePath)}`, 'package-download');

      const zipStats = await createZipArchiveFromDir(projectDir, archivePath, {
        rootFolderName: appName,
        signal: abortController.signal,
      });

      downloadPath = `/scaffold-api/download/${appName}/${timestamp}?t=${Date.now()}`;
      registerScaffoldDownload({
        appName,
        timestamp,
        tempRoot: workRoot,
        projectDir,
        archivePath,
        expiresAt: Date.now() + 1000 * 60 * 60,
      });
      await cleanup(workRoot);
      workRoot = '';
      emit.log(
        'success',
        `下载压缩包已生成（${zipStats.fileCount} 个文件，${(zipStats.byteSize / 1024).toFixed(1)} KiB），临时目录已清理`,
        'package-download'
      );
      emit.stage('package-download', 92, '下载包准备', '已生成项目下载入口');
    }

    emit.stage('finalize', 100, '完成收口', '正在整理最终结果');

    const responseData = {
      templateId: template.id,
      templateLabel: template.label,
      uiGeneration: template.uiGeneration,
      recommendedNode: template.recommendedNode,
      gitlabTopics: template.gitlabTopics,
      provisionSource,
      templateCommit: templateCommit || null,
      appName,
      appNameZh,
      description,
      activeRule: resolvedActiveRule,
      standaloneBase: normalizeBase(`/${appName}`),
      apiBase,
      proxyTarget: finalProxyTarget,
      openapiUrl: openapiUrl || null,
      clean: Boolean(clean),
      gitlab,
      downloadPath,
    };

    if (streamMode) {
      emit.result(responseData);
      res.end();
      return;
    }

    res.json({
      success: true,
      data: responseData,
    });
  } catch (error) {
    if (workRoot) {
      await cleanup(workRoot);
    }

    if (abortController.signal.aborted && res.writableEnded) {
      return;
    }

    console.error('[scaffold-controller] 创建失败:', error);
    const message = error instanceof Error ? error.message : '创建失败';
    if (isProgressStreamRequest(req) && res.headersSent && !res.writableEnded) {
      res.write(
        `${JSON.stringify({
          timestamp: new Date().toISOString(),
          type: 'error',
          message,
        })}\n`
      );
      res.end();
      return;
    }

    if (!res.headersSent) {
      res.status(500).json({ error: message });
    }
  } finally {
    req.off('aborted', handleDisconnect);
    res.off('close', handleDisconnect);
  }
}

/**
 * 执行 YSS v1 存量模板生成脚本（强制使用受管 `process.execPath`，避免桌面端 GUI PATH 丢失）。
 */
async function executeLegacyScaffoldScript({
  scriptPath,
  appName,
  workRoot,
  port,
  activeRule,
  apiBase,
  proxyTarget,
  openapiUrl,
  signal,
  emit,
}) {
  const scriptArgs = [
    scriptPath,
    '--name',
    appName,
    '--target-dir',
    workRoot,
    '--port',
    String(port),
    '--active-rule',
    activeRule,
    '--api-base',
    apiBase,
    '--proxy-target',
    proxyTarget,
  ];

  if (openapiUrl) {
    scriptArgs.push('--openapi-url', openapiUrl);
  }

  const nodeBinDir = path.dirname(process.execPath);
  const delimiter = process.platform === 'win32' ? ';' : ':';
  const currentPath = String(process.env.PATH ?? process.env.Path ?? '').trim();
  const childEnv = {
    ...process.env,
    PATH: currentPath ? `${nodeBinDir}${delimiter}${currentPath}` : nodeBinDir,
  };

  console.log('[scaffold-controller] 执行存量模板脚本:', process.execPath, scriptArgs.join(' '));
  emit?.log('info', `执行模板脚手架脚本：${path.basename(scriptPath)}`, 'install-sync-skills');

  const { stdout, stderr } = await runCommand(process.execPath, scriptArgs, {
    cwd: path.dirname(path.dirname(scriptPath)),
    env: childEnv,
    signal,
    label: '脚手架生成脚本',
    onStdout: (text) => {
      for (const line of splitLines(text)) {
        emit?.log('info', line, 'install-sync-skills');
      }
    },
    onStderr: (text) => {
      for (const line of splitLines(text)) {
        emit?.log('warn', line, 'install-sync-skills');
      }
    },
  });

  if (stdout) console.log('[scaffold-controller] 脚本输出:', stdout);
  if (stderr) console.error('[scaffold-controller] 脚本错误:', stderr);
}

/**
 * 处理 GitLab 创建和推送流程（含权限预检、代际打标与失败自动回滚删仓）。
 */
async function handleGitlabFlow({
  appName,
  description,
  projectDir,
  gitlabHost,
  gitlabToken,
  namespaceId,
  visibility,
  topics,
  workRoot,
  signal,
  emit,
}) {
  if (!gitlabHost) throw new Error('gitlabHost 不能为空');
  if (!gitlabToken) throw new Error('gitlabToken 不能为空');
  if (signal?.aborted) throw new Error('创建已取消');

  console.log('[scaffold-controller] 检查权限...');
  emit?.log('info', '正在检查 GitLab Token 权限', 'gitlab-create-push');
  const { canDelete, canCreate, userInfo, reason } = await checkTokenPermissions({
    host: gitlabHost,
    token: gitlabToken,
    namespaceId,
  });

  console.log(`[scaffold-controller] 权限检查结果: ${reason}`);
  if (!canDelete || !canCreate) {
    const role = userInfo?.namespaceRole || '未知';
    const username = userInfo?.username || '当前账号';

    let errorMessage = `❌ 权限不足\n\n`;
    errorMessage += `账号：${username}（${role}）\n`;
    const issues = [];
    if (!canDelete) issues.push('Token 缺少 api scope，请在 GitLab → 偏好设置 → 访问令牌 中检查');
    if (!canCreate) issues.push('用户角色不足（需要 Maintainer 或 Owner）');
    errorMessage += `${issues.join('\n')}\n\n请联系项目组管理员授予所需权限`;

    throw new Error(errorMessage);
  }

  let createdProject = null;

  try {
    if (signal?.aborted) throw new Error('创建已取消');

    // 1. 创建 GitLab 项目（附带架构代际 Topics：keel-v4 / yss-v1）
    emit?.log('info', '正在创建 GitLab 项目', 'gitlab-create-push');
    createdProject = await createProject({
      host: gitlabHost,
      token: gitlabToken,
      name: appName,
      namespaceId,
      visibility,
      description,
      topics,
    });

    console.log('[scaffold-controller] GitLab 项目创建成功:', createdProject.name);
    emit?.log('success', `GitLab 项目创建成功：${createdProject.name}`, 'gitlab-create-push');

    // 2. 更新项目信息（强制写入 topics/tags）
    try {
      emit?.log('info', '正在写入 GitLab 项目代际标签', 'gitlab-create-push');
      await updateProject({
        host: gitlabHost,
        token: gitlabToken,
        projectId: createdProject.id,
        description,
        topics,
      });
      emit?.log('success', `GitLab 项目标签已写入（${(topics || ['yuyan-ops']).join(', ')}）`, 'gitlab-create-push');
    } catch (updateError) {
      console.warn('[scaffold-controller] 更新项目信息失败（不阻断流程）:', updateError);
      emit?.log('warn', updateError instanceof Error ? updateError.message : String(updateError), 'gitlab-create-push');
    }

    if (signal?.aborted) {
      throw new Error('客户端已取消创建，正在回滚已建 GitLab 仓库');
    }

    // 3. 初始化本地仓库并推送（智能分支策略：dev → main）
    emit?.log('info', '正在初始化本地仓库并推送代码', 'gitlab-create-push');
    const { branch } = await initAndPushRepo({
      projectDir,
      remoteUrl: createdProject.http_url_to_repo,
      token: gitlabToken,
      onLog: (entry) => {
        emit?.log(entry.level || 'info', entry.message, 'gitlab-create-push');
      },
    });

    console.log(`[scaffold-controller] ✅ GitLab 推送成功 → ${branch} 分支`);
    emit?.log('success', `代码推送成功 → ${branch} 分支`, 'gitlab-create-push');

    return {
      httpUrl: createdProject.http_url_to_repo,
      webUrl: createdProject.web_url,
      id: createdProject.id,
      path_with_namespace: createdProject.path_with_namespace,
      branch,
    };
  } catch (error) {
    console.error('[scaffold-controller] GitLab 流程失败:', error);
    let userFriendlyError = parseGitPushError(error);

    if (createdProject?.id) {
      console.warn(`[scaffold-controller] 检测到 GitLab 项目已创建 (ID: ${createdProject.id})，开始回滚...`);
      try {
        await deleteProject({
          host: gitlabHost,
          token: gitlabToken,
          projectId: createdProject.id,
        });
        console.log(`[scaffold-controller] ✅ 已成功回滚删除 GitLab 项目: ${createdProject.id}`);
      } catch (rollbackError) {
        console.error('[scaffold-controller] ❌ 回滚删除 GitLab 项目失败:', rollbackError);
        userFriendlyError += `\n\n⚠️ 注意：GitLab 上已创建空项目但回滚失败，请手动删除：${createdProject.web_url}`;
      }
    }

    if (workRoot) {
      await cleanup(workRoot);
      emit?.log('info', '本地临时文件已清理', 'gitlab-create-push');
    }

    throw new Error(userFriendlyError);
  }
}

/**
 * 处理批量补标请求（为已有项目添加 yuyan-ops 标签）
 */
export async function handleBackfillTopics(req, res) {
  try {
    const { ids, gitlabHost = GITLAB_HOST, gitlabToken = GITLAB_TOKEN } = req.body || {};

    if (!ids || (Array.isArray(ids) && ids.length === 0)) {
      return res.status(400).json({ error: 'ids 必填，形如 [1354,1327]' });
    }
    if (!gitlabToken) {
      return res.status(400).json({ error: 'gitlabToken 不能为空（可传入或设置环境变量 GITLAB_TOKEN）' });
    }
    if (!isGitlabHostAllowed(gitlabHost)) {
      return res.status(403).json({ error: 'gitlabHost 不在服务端允许的 GitLab 地址列表内', code: 'gitlab_host_not_allowed' });
    }

    const list = Array.isArray(ids)
      ? ids
      : String(ids)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => Number(s));

    const results = [];
    for (const pid of list) {
      try {
        await updateProject({
          host: gitlabHost,
          token: gitlabToken,
          projectId: pid,
          description: undefined,
        });
        results.push({ id: pid, ok: true });
      } catch (e) {
        results.push({
          id: pid,
          ok: false,
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }

    const okCount = results.filter((r) => r.ok).length;
    res.json({
      success: okCount === results.length,
      ok: okCount,
      total: results.length,
      results,
    });
  } catch (error) {
    console.error('[scaffold-controller] 补标失败:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : '补标失败',
    });
  }
}
