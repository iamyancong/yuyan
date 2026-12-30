/**
 * 服务配置常量
 * @description 集中管理所有环境变量和应用配置
 */

import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

/** 服务配置目录 */
const __dirnameResolved = path.dirname(new URL(import.meta.url).pathname);

/** 项目根目录 */
export const PROJECT_ROOT = path.resolve(path.join(__dirnameResolved, '..', '..'));

/**
 * 加载本地环境变量文件
 * @description 仅用于本地开发；系统环境变量优先级最高
 */
function loadLocalEnv() {
  const envFiles = [path.join(PROJECT_ROOT, '.env'), path.join(PROJECT_ROOT, '.env.local')];
  for (const filePath of envFiles) {
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const index = trimmed.indexOf('=');
      if (index <= 0) continue;
      const key = trimmed.slice(0, index).trim();
      const rawValue = trimmed.slice(index + 1).trim();
      if (process.env[key]) continue;
      process.env[key] = rawValue.replace(/^['"]|['"]$/g, '');
    }
  }
}

loadLocalEnv();

/** 服务端口号 */
export const PORT = process.env.PORT ? Number(process.env.PORT) : 3100;

/** 独立服务器部署数据目录 */
export const DEPLOY_DATA_DIR = process.env.DEPLOY_DATA_DIR || path.join(PROJECT_ROOT, '.yuyan-deploy');

/** 模板仓库本地路径（YSS UI v1 存量默认轨） */
export const TEMPLATE_REPO_PATH =
  process.env.TEMPLATE_REPO_PATH || path.join(DEPLOY_DATA_DIR, 'template');

/** 模板仓库远程 URL（YSS UI v1 存量默认轨） */
export const TEMPLATE_REPO_URL =
  (process.env.TEMPLATE_REPO_URL && process.env.TEMPLATE_REPO_URL.trim()) ||
  'https://github.com/iamyancong/microapp-template-vue3.git';

/** 模板仓库分支名（YSS UI v1 存量默认轨） */
export const TEMPLATE_BRANCH =
  (process.env.TEMPLATE_BRANCH && process.env.TEMPLATE_BRANCH.trim()) || 'main';

/** Keel UI v4 微应用模板仓库远程 URL */
export const KEEL_TEMPLATE_REPO_URL =
  (process.env.KEEL_TEMPLATE_REPO_URL && process.env.KEEL_TEMPLATE_REPO_URL.trim()) ||
  'https://github.com/keel-ui/vue3-template.git';

/** Keel UI v4 微应用模板分支名 */
export const KEEL_TEMPLATE_BRANCH =
  (process.env.KEEL_TEMPLATE_BRANCH && process.env.KEEL_TEMPLATE_BRANCH.trim()) || 'v4';

/** Keel UI v4 离线/直链 Tarball 归档路径（可选，优先用于纯内网断网兜底） */
export const KEEL_TEMPLATE_TARBALL =
  (process.env.KEEL_TEMPLATE_TARBALL && process.env.KEEL_TEMPLATE_TARBALL.trim()) || '';

/** Keel UI v4 模板供给通道策略（auto | npm | git） */
export const KEEL_TEMPLATE_SOURCE =
  (process.env.KEEL_TEMPLATE_SOURCE && process.env.KEEL_TEMPLATE_SOURCE.trim().toLowerCase()) || 'auto';

/** GitLab 服务地址 */
export const GITLAB_HOST = process.env.GITLAB_HOST || '';

/** GitLab 访问 Token */
export const GITLAB_TOKEN = process.env.GITLAB_TOKEN || '';

/** Git 用户名 */
export const GIT_USER_NAME = process.env.GIT_USER_NAME || '';

/** Git 用户邮箱 */
export const GIT_USER_EMAIL = process.env.GIT_USER_EMAIL || '';

/** 独立服务器部署 SQLite 数据库路径 */
export const DEPLOY_DB_PATH = process.env.DEPLOY_DB_PATH || path.join(DEPLOY_DATA_DIR, 'deploy.sqlite');

/**
 * SQLite 日志模式：默认 WAL，读写互不阻塞，适合多人并发访问中央服务。
 * 数据目录位于 NFS 等网络文件系统时（WAL 依赖共享内存，不支持网络盘），设置为 delete 回退传统回滚日志。
 */
export const SQLITE_JOURNAL_MODE = String(process.env.YUYAN_SQLITE_JOURNAL_MODE || 'wal').trim().toLowerCase();

/** AI 控制平面 SQLite 数据库路径。 */
export const AGENT_DB_PATH = process.env.YUYAN_AGENT_DB_PATH || path.join(DEPLOY_DATA_DIR, 'agent.sqlite');

/** Tauri 每次启动注入的 Agent Gateway 会话令牌。 */
export const AGENT_SESSION_TOKEN = String(process.env.YUYAN_AGENT_SESSION_TOKEN || '').trim();

/** 当前雨燕可执行文件路径，供 MCP 客户端安装器使用。 */
export const YUYAN_APP_EXECUTABLE = String(process.env.YUYAN_APP_EXECUTABLE || '').trim();

/** 独立服务器部署日志目录 */
export const DEPLOY_LOG_DIR = process.env.DEPLOY_LOG_DIR || path.join(DEPLOY_DATA_DIR, 'logs');

/** OpenAPI 生成产物目录 */
export const DEPLOY_OPENAPI_DIR = process.env.DEPLOY_OPENAPI_DIR || path.join(DEPLOY_DATA_DIR, 'openapi');

/** 桌面端更新静态资源根目录。 */
export const APP_UPDATE_DIR = process.env.APP_UPDATE_DIR || path.join(DEPLOY_DATA_DIR, 'app-updates');

/** GitHub Release 安装包内网缓存目录。 */
export const APP_UPDATE_CACHE_DIR = process.env.APP_UPDATE_CACHE_DIR
  || path.join(DEPLOY_DATA_DIR, 'app-update-cache');

/** 雨燕桌面端 GitHub 托管仓库名。 */
export const APP_UPDATE_GITHUB_REPO = String(process.env.GITHUB_REPOSITORY || 'iamyancong/yuyan').trim()
  || 'iamyancong/yuyan';

/** 未显式配置时默认启用的 GitHub 加速镜像前缀（公开仓库回源加速）。 */
const DEFAULT_APP_UPDATE_MIRROR_URLS = ['https://gh-proxy.org/'];

/**
 * 解析服务端更新回源加速镜像前缀列表。
 * @description 显式设为 none/off/direct 时禁用镜像；仅接受 https:// 前缀并自动补齐尾斜杠与去重。
 * @param {string | undefined} raw - 环境变量原始值
 * @returns {string[]} 规范化后的 HTTPS 镜像前缀列表
 */
export function parseAppUpdateMirrorUrls(raw) {
  const normalizedRaw = String(raw ?? '').trim();
  if (!normalizedRaw) return [...DEFAULT_APP_UPDATE_MIRROR_URLS];
  if (['none', 'off', 'direct'].includes(normalizedRaw.toLowerCase())) return [];

  const result = [];
  for (const entry of normalizedRaw.split(/[,;\n]/)) {
    const trimmed = entry.trim();
    if (!trimmed || !trimmed.startsWith('https://')) continue;
    const candidate = trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'https:') continue;
    } catch {
      continue;
    }
    if (!result.includes(candidate)) result.push(candidate);
  }
  return result;
}

/** 服务端回源 GitHub Release 资源时的加速镜像前缀列表。 */
export const APP_UPDATE_MIRROR_URLS = parseAppUpdateMirrorUrls(process.env.APP_UPDATE_MIRROR_URLS);

/** GitHub Releases 元数据内存短缓存有效期（毫秒）。 */
export const APP_UPDATE_RELEASES_CACHE_TTL_MS = Math.max(
  5_000,
  Number(process.env.APP_UPDATE_RELEASES_CACHE_TTL_MS) || 60_000
);

/** 服务端主动预热更新包的最大并发数（避免多大包同时挤占出口带宽）。 */
export const APP_UPDATE_PRELOAD_CONCURRENCY = Math.min(
  4,
  Math.max(1, Number(process.env.APP_UPDATE_PRELOAD_CONCURRENCY) || 2)
);

/** 服务端回源建连与响应头超时（毫秒）。 */
export const APP_UPDATE_UPSTREAM_CONNECT_TIMEOUT_MS = Math.max(
  3_000,
  Number(process.env.APP_UPDATE_UPSTREAM_CONNECT_TIMEOUT_MS) || 15_000
);

/** 服务端流式回源数据空闲（Stall）断流超时（毫秒）。 */
export const APP_UPDATE_UPSTREAM_STALL_TIMEOUT_MS = Math.max(
  10_000,
  Number(process.env.APP_UPDATE_UPSTREAM_STALL_TIMEOUT_MS) || 45_000
);

/** 主动检查并预热 GitHub Release 的间隔。 */
export const APP_UPDATE_PRELOAD_INTERVAL_MS = Math.max(
  60_000,
  Number(process.env.APP_UPDATE_PRELOAD_INTERVAL_MS) || 5 * 60_000
);

/** 服务启动后首次主动预热更新包的延迟。 */
export const APP_UPDATE_PRELOAD_INITIAL_DELAY_MS = Math.max(
  0,
  Number(process.env.APP_UPDATE_PRELOAD_INITIAL_DELAY_MS) || 2_000
);

/**
 * 解析部署凭据加密密钥。
 * @description 桌面端由 Rust 从系统钥匙串注入；非本机中央服务必须由部署环境显式提供。
 */
function resolveDeploySecretKey() {
  const configured = String(process.env.DEPLOY_SECRET_KEY || '').trim();
  if (configured) return configured;
  const bindHost = String(process.env.HOST || '127.0.0.1').trim().toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1'].includes(bindHost)) {
    throw new Error('非本机中央服务必须显式配置随机 DEPLOY_SECRET_KEY，禁止使用共享默认密钥');
  }
  fs.mkdirSync(DEPLOY_DATA_DIR, { recursive: true, mode: 0o700 });
  const keyPath = path.join(DEPLOY_DATA_DIR, '.local-master-key');
  if (fs.existsSync(keyPath)) return fs.readFileSync(keyPath, 'utf8').trim();
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(keyPath, generated, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return generated;
  } catch (error) {
    if (error?.code === 'EEXIST') return fs.readFileSync(keyPath, 'utf8').trim();
    throw error;
  }
}

/** 部署凭据与中央审计使用的设备/环境独立密钥。 */
export const DEPLOY_SECRET_KEY = resolveDeploySecretKey();

/** Agent 审计哈希链密钥，仅用于本机完整性校验。 */
export const AGENT_AUDIT_KEY = String(process.env.YUYAN_AGENT_AUDIT_KEY || DEPLOY_SECRET_KEY).trim();

/** 非本机部署 API 访问令牌 */
export const DEPLOY_API_TOKEN = String(process.env.DEPLOY_API_TOKEN || '').trim();

/** 非本机模式允许的跨域来源 */
export const DEPLOY_ALLOWED_ORIGINS = String(process.env.DEPLOY_ALLOWED_ORIGINS || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

/** 服务监听地址，默认仅本机；服务器部署必须显式配置 HOST=0.0.0.0 */
export const DEPLOY_BIND_HOST = String(process.env.HOST || '127.0.0.1').trim();

/** 每个项目保留的发布记录数 */
export const DEPLOY_RECORD_KEEP_PER_PROJECT = process.env.DEPLOY_RECORD_KEEP_PER_PROJECT ? Number(process.env.DEPLOY_RECORD_KEEP_PER_PROJECT) : 20;

/**
 * 每个部署目标保留的远程备份版本数（历史全局覆盖项）
 * @description 未显式配置时返回 null，由分层默认策略（full=3 / entry-only=6）接管；显式配置时作为全局兜底份数。
 */
export const DEPLOY_BACKUP_KEEP_PER_TARGET = process.env.DEPLOY_BACKUP_KEEP_PER_TARGET
  ? Math.max(1, Number(process.env.DEPLOY_BACKUP_KEEP_PER_TARGET))
  : null;

/** 清空后替换（full 备份）默认保留份数 */
export const DEPLOY_BACKUP_KEEP_FULL = process.env.DEPLOY_BACKUP_KEEP_FULL
  ? Math.max(1, Number(process.env.DEPLOY_BACKUP_KEEP_FULL))
  : 3;

/** 覆盖保留旧资源（entry-only 备份）默认保留份数 */
export const DEPLOY_BACKUP_KEEP_ENTRY = process.env.DEPLOY_BACKUP_KEEP_ENTRY
  ? Math.max(1, Number(process.env.DEPLOY_BACKUP_KEEP_ENTRY))
  : 6;

/** 单部署目标备份默认空间上限（MB，0 表示不限） */
export const DEPLOY_BACKUP_MAX_SIZE_MB = process.env.DEPLOY_BACKUP_MAX_SIZE_MB !== undefined && process.env.DEPLOY_BACKUP_MAX_SIZE_MB !== ''
  ? Math.max(0, Number(process.env.DEPLOY_BACKUP_MAX_SIZE_MB))
  : 200;

/** 单部署目标备份默认保留天数 TTL（天，0 表示不限） */
export const DEPLOY_BACKUP_TTL_DAYS = process.env.DEPLOY_BACKUP_TTL_DAYS !== undefined && process.env.DEPLOY_BACKUP_TTL_DAYS !== ''
  ? Math.max(0, Number(process.env.DEPLOY_BACKUP_TTL_DAYS))
  : 14;

/** 无主历史静态资源清理默认安全宽限天数（天） */
export const DEPLOY_ORPHAN_ASSET_MIN_AGE_DAYS = process.env.DEPLOY_ORPHAN_ASSET_MIN_AGE_DAYS !== undefined && process.env.DEPLOY_ORPHAN_ASSET_MIN_AGE_DAYS !== ''
  ? Math.max(1, Number(process.env.DEPLOY_ORPHAN_ASSET_MIN_AGE_DAYS))
  : 7;

/** 内置 Nginx 运行时资源总目录（包含多个变体子目录） */
export const NGINX_RUNTIME_ASSET_DIR = process.env.NGINX_RUNTIME_ASSET_DIR || path.join(PROJECT_ROOT, 'server', 'assets', 'nginx-runtime');

/** 内置 Nginx 运行时变体注册表路径 */
export const NGINX_RUNTIME_REGISTRY_PATH = process.env.NGINX_RUNTIME_REGISTRY_PATH || path.join(NGINX_RUNTIME_ASSET_DIR, 'registry.json');

/** 前端构建目录（相对于 server 目录）*/
export const CLIENT_DIST = path.resolve(path.join(__dirnameResolved, '..', '..', 'dist'));

/** 临时文件清理间隔（毫秒）*/
export const CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // 1小时

/** 临时文件过期时间（毫秒）*/
export const TEMP_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24小时
