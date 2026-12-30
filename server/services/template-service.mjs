/**
 * 模板仓库管理服务
 * @description 负责拉取和更新前端模板仓库（支持跨进程互斥锁、GitHub 公开镜像容灾回退与 AbortSignal 取消）。
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import {
  APP_UPDATE_MIRROR_URLS,
  GITLAB_HOST,
  GITLAB_TOKEN,
  TEMPLATE_BRANCH,
  TEMPLATE_REPO_PATH,
  TEMPLATE_REPO_URL,
} from '../config/constants.mjs';
import { withHiddenWindow } from '../utils/child-process.mjs';
import { ensureDir } from '../utils/file-utils.mjs';

const execFile = promisify(execFileCb);

/** 进程内同目录互斥锁集合。 */
const ACTIVE_LOCKS = new Set();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isPidDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

/**
 * 为指定模板目录获取跨进程独占互斥锁，防止并发创建请求同时 `git reset --hard` / 删除目录导致文件树撕裂。
 * @param {string} repoPath - 模板本地路径
 * @param {() => Promise<T>} fn - 持锁期间执行的异步操作
 * @param {{ waitTimeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<T>}
 * @template T
 */
export async function withTemplateRepoLock(repoPath, fn, { waitTimeoutMs = 60_000, signal } = {}) {
  const normalized = path.resolve(repoPath);
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 20);
  const lockPath = path.join(os.tmpdir(), `yuyan-template-repo-${hash}.lock`);
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const payload = JSON.stringify({ pid: process.pid, repoPath: normalized, token, createdAt: Date.now() });
  const deadline = Date.now() + waitTimeoutMs;

  let acquired = false;
  while (!acquired) {
    if (signal?.aborted) {
      throw new Error('等待模板仓库锁时操作已取消');
    }
    if (!ACTIVE_LOCKS.has(lockPath)) {
      ACTIVE_LOCKS.add(lockPath);
      try {
        const handle = await fs.open(lockPath, 'wx', 0o600);
        try {
          await handle.writeFile(payload, 'utf8');
        } finally {
          await handle.close();
        }
        acquired = true;
        break;
      } catch (error) {
        ACTIVE_LOCKS.delete(lockPath);
        if (error?.code !== 'EEXIST') throw error;
        try {
          const raw = await fs.readFile(lockPath, 'utf8');
          const parsed = JSON.parse(raw);
          if (isPidDead(parsed?.pid)) {
            await fs.rm(lockPath, { force: true }).catch(() => {});
            continue;
          }
        } catch {
          // 锁文件正在写入或损坏，稍后重试
        }
      }
    }

    if (Date.now() >= deadline) {
      throw new Error(`等待模板缓存锁超时（可能有其他微应用正在并发创建）：${normalized}`);
    }
    await sleep(150);
  }

  try {
    return await fn();
  } finally {
    try {
      const raw = await fs.readFile(lockPath, 'utf8').catch(() => '');
      if (raw && JSON.parse(raw)?.token === token) {
        await fs.rm(lockPath, { force: true }).catch(() => {});
      }
    } catch {
      // 忽略清理异常
    } finally {
      ACTIVE_LOCKS.delete(lockPath);
    }
  }
}

/**
 * 判断是否应该为模板仓库 URL 注入 GitLab Token
 * @param {string} repoUrl 模板仓库 URL
 * @param {string} [gitlabHost] 配置的 GitLab 基础地址
 * @returns {boolean} 是否需要注入认证信息
 */
export function shouldAttachGitLabToken(repoUrl, gitlabHost = '') {
  if (!repoUrl) return false;
  try {
    const repoObj = new URL(repoUrl);
    const repoHostname = repoObj.hostname.toLowerCase();

    // 明确公开的第三方开源代码托管平台，严禁携带内网 GitLab Token
    if (
      repoHostname === 'github.com' ||
      repoHostname.endsWith('.github.com') ||
      repoHostname === 'gitee.com' ||
      repoHostname.endsWith('.gitee.com') ||
      repoHostname === 'gitlab.com'
    ) {
      return false;
    }

    // 若配置了 gitlabHost，且主机名匹配
    if (gitlabHost) {
      try {
        const gitlabHostObj = new URL(gitlabHost);
        if (repoHostname === gitlabHostObj.hostname.toLowerCase()) {
          return true;
        }
      } catch {
        // 忽略非标准 gitlabHost 解析异常
      }
    }

    // 纯内网 IPv4 地址或内部域名，且不是通用公网
    if (/^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(repoHostname)) {
      return true;
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * 构建模板仓库 Clone/Fetch URL（防御性注入 GitLab Token）
 * @param {string} repoUrl 原始仓库 URL
 * @param {string} [token] 访问 Token
 * @param {string} [gitlabHost] GitLab Host
 * @returns {string} 可用的 Git URL
 */
export function buildAuthenticatedRepoUrl(repoUrl, token = '', gitlabHost = '') {
  if (!repoUrl || !token) return repoUrl;
  if (!shouldAttachGitLabToken(repoUrl, gitlabHost)) {
    return repoUrl;
  }
  try {
    const urlObj = new URL(repoUrl);
    urlObj.username = 'oauth2';
    urlObj.password = token;
    return urlObj.toString();
  } catch {
    return repoUrl;
  }
}

/** 为无凭据公开 GitHub HTTPS 仓库构造镜像回源地址。 */
export function buildPublicGithubMirrorUrl(repoUrl, mirrorPrefix) {
  if (!repoUrl || !mirrorPrefix) return '';
  try {
    const parsed = new URL(repoUrl);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com' || parsed.username || parsed.password) {
      return '';
    }
    const normalizedPrefix = mirrorPrefix.endsWith('/') ? mirrorPrefix : `${mirrorPrefix}/`;
    return `${normalizedPrefix}${repoUrl}`;
  } catch {
    return '';
  }
}

/**
 * 无窗口执行 Git 命令，避免 Windows 额外启动 cmd.exe。
 * @param {string[]} args Git 参数
 * @param {Record<string, unknown>} [options] 子进程选项
 * @returns {Promise<{stdout: string, stderr: string}>} Git 输出
 */
function runGit(args, options = {}) {
  return execFile(
    'git',
    ['-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=30', ...args],
    withHiddenWindow({
      timeout: 120_000,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
      },
      ...options,
    })
  );
}

/**
 * 签出指定分支并包含 main 分支兜底机制
 * @param {string} targetBranch 期望分支名
 * @param {string} cwd 工作目录
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>} 最终签出的分支名
 */
async function checkoutBranchWithFallback(targetBranch, cwd, signal) {
  try {
    await runGit(['checkout', '-B', targetBranch, `origin/${targetBranch}`], { cwd, signal });
    return targetBranch;
  } catch (err) {
    if (signal?.aborted) throw err;
    if (targetBranch !== 'main') {
      console.warn(`[template-service] 签出分支 ${targetBranch} 失败，尝试回退到 main 分支...`);
      await runGit(['checkout', '-B', 'main', 'origin/main'], { cwd, signal });
      return 'main';
    }
    throw err;
  }
}

/**
 * 在镜像列表容灾保护下执行克隆或拉取。
 * @param {{
 *   mode: 'clone' | 'fetch',
 *   repoUrl: string,
 *   repoPath: string,
 *   signal?: AbortSignal,
 *   onLog?: (level: string, message: string) => void,
 * }} params
 */
async function runGitNetworkWithMirrorFallback({ mode, repoUrl, repoPath, signal, onLog }) {
  const targetUrl = buildAuthenticatedRepoUrl(repoUrl, GITLAB_TOKEN, GITLAB_HOST);
  const tryExec = async (urlToUse) => {
    if (mode === 'clone') {
      await runGit(['clone', urlToUse, repoPath], { signal });
      if (urlToUse !== targetUrl) {
        await runGit(['remote', 'set-url', 'origin', targetUrl], { cwd: repoPath, signal });
      }
      return;
    }
    if (urlToUse === targetUrl) {
      await runGit(['fetch', 'origin'], { cwd: repoPath, signal });
    } else {
      await runGit(['fetch', urlToUse, '+refs/heads/*:refs/remotes/origin/*'], { cwd: repoPath, signal });
    }
  };

  try {
    await tryExec(targetUrl);
    return { usedMirror: '' };
  } catch (directError) {
    if (signal?.aborted) throw directError;
    const errText = String(directError?.stderr || directError?.message || '');
    const isAuthOrMissing = /Authentication failed|Access denied|401|403|Repository not found|404/i.test(errText);
    if (isAuthOrMissing || !APP_UPDATE_MIRROR_URLS.length) {
      throw directError;
    }

    for (const mirrorPrefix of APP_UPDATE_MIRROR_URLS) {
      const mirroredUrl = buildPublicGithubMirrorUrl(targetUrl, mirrorPrefix);
      if (!mirroredUrl) continue;
      onLog?.('warn', `直连模板仓库失败，尝试通过加速镜像回源 (${mirrorPrefix})...`);
      if (mode === 'clone') {
        await fs.rm(repoPath, { recursive: true, force: true }).catch(() => {});
      }
      try {
        await tryExec(mirroredUrl);
        return { usedMirror: mirrorPrefix };
      } catch {
        // 尝试下一个镜像
      }
    }
    throw directError;
  }
}

/**
 * 更新已存在的模板仓库（调用方需已持有模板锁）。
 */
async function updateExistingTemplate({ repoPath, repoUrl, branch, signal, onLog }) {
  console.log(`[template-service] 更新模板仓库: ${repoPath}`);
  const targetUrl = buildAuthenticatedRepoUrl(repoUrl, GITLAB_TOKEN, GITLAB_HOST);

  try {
    const { stdout: currentRemote } = await runGit(['remote', 'get-url', 'origin'], { cwd: repoPath, signal }).catch(() => ({ stdout: '' }));
    if (currentRemote.trim() !== targetUrl) {
      await runGit(['remote', 'set-url', 'origin', targetUrl], { cwd: repoPath, signal }).catch(async () => {
        await runGit(['remote', 'remove', 'origin'], { cwd: repoPath, signal }).catch(() => {});
        await runGit(['remote', 'add', 'origin', targetUrl], { cwd: repoPath, signal });
      });
      console.log('[template-service] 已更新 git remote origin URL');
    }
  } catch (urlError) {
    if (signal?.aborted) throw urlError;
    console.warn('[template-service] 无法更新 remote URL，尝试重置:', urlError.message);
    await runGit(['remote', 'remove', 'origin'], { cwd: repoPath, signal }).catch(() => {});
    await runGit(['remote', 'add', 'origin', targetUrl], { cwd: repoPath, signal });
  }

  await runGitNetworkWithMirrorFallback({ mode: 'fetch', repoUrl, repoPath, signal, onLog });
  const activeBranch = await checkoutBranchWithFallback(branch, repoPath, signal);

  await runGit(['reset', '--hard', `origin/${activeBranch}`], { cwd: repoPath, signal });
  await runGit(['clean', '-fd'], { cwd: repoPath, signal });

  console.log('[template-service] ✅ 模板更新成功');
  return true;
}

/**
 * 克隆模板仓库（调用方需已持有模板锁）。
 */
async function cloneTemplate({ repoPath, repoUrl, branch, signal, onLog }) {
  console.log(`[template-service] 克隆模板仓库到: ${repoPath}`);
  await ensureDir(path.dirname(repoPath));

  await runGitNetworkWithMirrorFallback({ mode: 'clone', repoUrl, repoPath, signal, onLog });
  const activeBranch = await checkoutBranchWithFallback(branch, repoPath, signal);
  await runGit(['reset', '--hard', `origin/${activeBranch}`], { cwd: repoPath, signal });

  console.log('[template-service] ✅ 模板克隆成功');
  return true;
}

/**
 * 无锁内部实现：拉取或更新模板仓库（支持已持锁调用方直接复用，避免重入死锁）。
 */
export async function pullLatestTemplateUnlocked({
  repoPath = TEMPLATE_REPO_PATH,
  repoUrl = TEMPLATE_REPO_URL,
  branch = TEMPLATE_BRANCH,
  signal,
  onLog,
} = {}) {
  if (!repoUrl) {
    console.warn('[template-service] TEMPLATE_REPO_URL 未配置，跳过模板仓库更新/克隆。');
    return false;
  }
  try {
    let exists = false;
    try {
      await fs.stat(repoPath);
      exists = true;
    } catch {
      exists = false;
    }

    if (exists) {
      try {
        return await updateExistingTemplate({ repoPath, repoUrl, branch, signal, onLog });
      } catch (updateError) {
        if (signal?.aborted) throw updateError;
        console.warn('[template-service] 更新已有模板失败，清理并重新克隆:', updateError.message);
        await fs.rm(repoPath, { recursive: true, force: true });
        return await cloneTemplate({ repoPath, repoUrl, branch, signal, onLog });
      }
    }
    return await cloneTemplate({ repoPath, repoUrl, branch, signal, onLog });
  } catch (e) {
    if (signal?.aborted) throw e;
    console.error('[template-service] 模板更新/克隆失败:', e);
    console.error('[template-service] 将使用现有模板（如果存在）');
    onLog?.('warn', `模板拉取失败，尝试使用本地已有缓存：${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/**
 * 拉取或更新模板仓库（带跨进程互斥锁保护）。
 * @param {{ repoPath?: string, repoUrl?: string, branch?: string, signal?: AbortSignal, onLog?: Function }} [options]
 * @returns {Promise<boolean>} 是否成功
 */
export async function pullLatestTemplate(options = {}) {
  const repoPath = options.repoPath || TEMPLATE_REPO_PATH;
  return withTemplateRepoLock(
    repoPath,
    () => pullLatestTemplateUnlocked({ ...options, repoPath }),
    { signal: options.signal }
  );
}

/**
 * 验证模板脚本是否存在
 * @param {string} [repoPath=TEMPLATE_REPO_PATH]
 * @returns {Promise<boolean>} 脚本是否存在
 */
export async function validateTemplate(repoPath = TEMPLATE_REPO_PATH) {
  const scriptPath = path.join(repoPath, 'scripts', 'create-microapp.mjs');
  try {
    await fs.stat(scriptPath);
    console.log('[template-service] ✓ 模板脚本已就绪:', scriptPath);
    return true;
  } catch {
    console.error('[template-service] ✗ 模板脚本不存在:', scriptPath);
    return false;
  }
}

/**
 * 获取模板脚本路径
 * @param {string} [repoPath=TEMPLATE_REPO_PATH]
 * @returns {string} 脚本绝对路径
 */
export function getTemplateScriptPath(repoPath = TEMPLATE_REPO_PATH) {
  return path.join(repoPath, 'scripts', 'create-microapp.mjs');
}
