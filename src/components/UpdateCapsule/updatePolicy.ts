/** 更新状态枚举 */
export type UpdateStatus = 'idle' | 'preparing' | 'downloading' | 'paused' | 'completed' | 'installing' | 'error';

/** 公开仓库 Release 资产官方直链前缀 */
export const PUBLIC_RELEASE_DOWNLOAD_BASE = 'https://github.com/iamyancong/yuyan/releases/download';

/** 自动更新检测兜底轮询间隔（60 分钟，配合前台唤醒与断网补检） */
export const AUTO_CHECK_INTERVAL_MS = 60 * 60 * 1000;

/** 首次启动延迟检测（2 秒） */
export const INITIAL_CHECK_DELAY_MS = 2000;

/** 窗口聚焦或由后台切回前台时的更新检测节流冷却期（30 分钟） */
export const WAKE_CHECK_COOLDOWN_MS = 30 * 60 * 1000;

/** 断网恢复或连上内网 VPN 后的最短补检冷却期（60 秒） */
export const ONLINE_RECOVERY_CHECK_COOLDOWN_MS = 60 * 1000;

/** 内网更新检测短超时（8 秒，避免未连内网时长时间阻塞公网降级） */
export const INTRANET_CHECK_TIMEOUT_MS = 8_000;

/** 公网多源更新清单检测超时（12 秒） */
export const PUBLIC_CHECK_TIMEOUT_MS = 12_000;

/** 检查更新整体看门狗超时时间（22 秒，覆盖内网探测 + 公网降级） */
export const UPDATE_CHECK_TIMEOUT_MS = 22_000;

/** 原生下载状态兜底轮询间隔（2 秒；主通道为 Rust 原生实时事件推送） */
export const PROGRESS_POLL_INTERVAL_MS = 2000;

/** 内网更新缓存状态轮询间隔（2 秒） */
export const CACHE_STATUS_POLL_INTERVAL_MS = 2000;

/** 单次服务器缓存准备的最长静默等待时间（10 分钟） */
export const CACHE_STATUS_TIMEOUT_MS = 10 * 60 * 1000;

/** 缓存状态接口连续失败上限（达到后自动降级公网多源下载） */
export const CACHE_STATUS_MAX_ERRORS = 4;

/** 等待旧原生下载任务释放的轮询间隔（100 毫秒） */
export const NATIVE_TASK_RELEASE_INTERVAL_MS = 100;

/** 等待旧原生下载任务释放的最大次数 */
export const NATIVE_TASK_RELEASE_MAX_ATTEMPTS = 100;

/** 已验签安装包在此时间窗口内点击安装可跳过远端复核（30 分钟） */
export const INSTALL_REVALIDATION_FRESH_MS = 30 * 60 * 1000;

/** 超过新鲜窗口时点击安装的短超时软复核上限（3.5 秒） */
export const INSTALL_SOFT_REVALIDATION_TIMEOUT_MS = 3500;

/** 静默预热或下载失败后的阶梯退避重试间隔（1 / 5 / 15 分钟） */
export const SILENT_RETRY_DELAYS_MS = [
  60 * 1000,
  5 * 60 * 1000,
  15 * 60 * 1000,
] as const;

/** 为界面与提示统一补齐版本号的 `v` 前缀，防止重复拼接 `vv`。 */
export const formatVersion = (version: string): string => {
  const trimmed = String(version || '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
};

/** 将字节速率格式化为简洁的可读字符串（KB/s 或 MB/s）。 */
export const formatTransferSpeed = (bytesPerSecond: number): string => {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '';
  if (bytesPerSecond >= 1024 * 1024) {
    return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  return `${Math.max(1, Math.round(bytesPerSecond / 1024))} KB/s`;
};

/**
 * 构造公开 GitHub Release 官方下载直链，供 Rust 原生下载器在内网失败时自动展开多源回退。
 * @param version - 目标语义版本号
 * @param filename - 签名更新包文件名
 * @returns 官方直链；参数无效时返回空字符串
 */
export const buildPublicFallbackDownloadUrl = (version: string, filename: string): string => {
  const cleanVersion = String(version || '').trim().replace(/^v/, '');
  const cleanFilename = String(filename || '').trim();
  if (!cleanVersion || !cleanFilename || cleanFilename.includes('/') || cleanFilename.includes('\\')) {
    return '';
  }
  return `${PUBLIC_RELEASE_DOWNLOAD_BASE}/v${encodeURIComponent(cleanVersion)}/${encodeURIComponent(cleanFilename)}`;
};

/**
 * 判断顶部更新胶囊是否应该展示。
 * @description 就绪态始终展示；准备中/下载中/失败态仅在用户手动触发检查更新后展示，保持自动流程低打扰。
 */
export const shouldShowUpdateCapsule = (
  hasUpdate: boolean,
  showProgressCapsule: boolean,
  status: UpdateStatus
): boolean => {
  if (hasUpdate) return true;
  if (!showProgressCapsule) return false;
  return status === 'preparing' || status === 'downloading' || status === 'error';
};

/**
 * 判断点击「立即安装」时是否处于 30 分钟新鲜度窗口内，可跳过远端联网复核秒进安装。
 */
export const shouldSkipInstallRevalidation = (
  lastValidatedAt: number,
  now = Date.now()
): boolean => {
  return lastValidatedAt > 0 && now >= lastValidatedAt && now - lastValidatedAt <= INSTALL_REVALIDATION_FRESH_MS;
};

/** 格式化准备/下载/就绪态胶囊展示文案。 */
export const formatCapsuleProgressLabel = (
  status: UpdateStatus,
  version: string,
  progress: number,
  bytesPerSecond: number,
  fallbackLabel: string
): string => {
  const versionLabel = formatVersion(version);
  if (status === 'completed' && versionLabel) {
    return `${versionLabel} 已就绪，点击安装`;
  }
  if (status === 'preparing' || status === 'downloading') {
    const action = status === 'preparing' ? '准备' : '下载';
    const speed = formatTransferSpeed(bytesPerSecond);
    if (progress > 0) {
      return speed
        ? `${action} ${versionLabel} · ${progress}% · ${speed}`
        : `${action} ${versionLabel} · ${progress}%`;
    }
    if (!versionLabel) return fallbackLabel;
    return status === 'preparing' ? `服务器正在准备 ${versionLabel}...` : `正在下载 ${versionLabel}...`;
  }
  return fallbackLabel;
};

/**
 * 解析 Rust 安装命令返回的业务控制前缀，区分「已撤回」「已有更新版」与普通安装失败。
 */
export const parseInstallErrorKind = (
  rawMessage: string
): { kind: 'revoked' | 'superseded' | 'failed'; message: string } => {
  const text = String(rawMessage || '更新安装失败').trim();
  if (text.startsWith('UPDATE_REVOKED:')) {
    return {
      kind: 'revoked',
      message: text.slice('UPDATE_REVOKED:'.length).trim() || '该更新版本已撤回或不再适用',
    };
  }
  if (text.startsWith('UPDATE_SUPERSEDED:')) {
    return {
      kind: 'superseded',
      message: text.slice('UPDATE_SUPERSEDED:'.length).trim() || '检测到更新版本，正在重新准备安装包',
    };
  }
  return { kind: 'failed', message: text };
};
