import { getDeployApiToken } from '@/api/deploy';
import { isTauri } from '@/utils/env';

/** Tauri 原生更新下载状态。 */
export interface NativeAppUpdateStatus {
  status: 'idle' | 'downloading' | 'paused' | 'completed' | 'error';
  progress: number;
  error: string | null;
  localPath: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  bytesPerSecond: number;
  remainingSeconds: number | null;
  resumable: boolean;
  retryCount: number;
  version: string;
  assetId: string;
  filename: string;
  expectedSha256: string | null;
  expectedEtag: string | null;
  expectedSignature: string | null;
  source?: string | null;
}

/** Tauri 原生更新命令结果。 */
export interface NativeAppUpdateCommandResult {
  success: boolean;
  message: string;
}

/** 公网降级检查更新返回结果。 */
export interface PublicAppUpdateCheckResult {
  hasUpdate: boolean;
  version: string;
  latestVersion: string;
  notes: string;
  date?: string | null;
  downloadUrl: string;
  filename: string;
  signature: string;
  target: string;
  source: string;
}

/** 更新包完整性与回退源元数据。 */
export interface NativeAppUpdateMetadata {
  version: string;
  assetId: string;
  expectedSize?: number;
  sha256?: string;
  etag?: string;
  signature?: string;
  /** 主源失败时的受信任公网回退地址（Rust 将自动展开镜像优先 + GitHub 直链兜底） */
  fallbackUrls?: string[];
}

/** 原生安装命令控制参数。 */
export interface NativeAppUpdateInstallOptions {
  /** 30 分钟新鲜度窗口内跳过远端联网复核 */
  skipRemoteCheck?: boolean;
  /** 超出新鲜度窗口时的单次多源软复核超时（毫秒） */
  revalidationTimeoutMs?: number;
  /** 软复核内网不可达时是否允许探测公网多源清单 */
  usePublicFallback?: boolean;
}

/** 当前客户端更新目标。 */
export interface NativeAppUpdateTarget {
  platform: string;
  arch: string;
}

/** Tauri 原生更新操作集合。 */
export interface NativeAppUpdateActions {
  checkPublicUpdate: (timeoutMs?: number) => Promise<PublicAppUpdateCheckResult>;
  startDownload: (
    url: string,
    filename: string,
    metadata: NativeAppUpdateMetadata
  ) => Promise<NativeAppUpdateCommandResult>;
  cancelDownload: () => Promise<NativeAppUpdateCommandResult>;
  getStatus: () => Promise<NativeAppUpdateStatus>;
  discard: () => Promise<NativeAppUpdateCommandResult>;
  getTarget: () => Promise<NativeAppUpdateTarget>;
  install: (options?: NativeAppUpdateInstallOptions) => Promise<NativeAppUpdateCommandResult>;
  listenStatus: (handler: (status: NativeAppUpdateStatus) => void) => Promise<() => void>;
}

/**
 * 获取 Tauri 原生自动更新操作。
 * @returns 公网降级检测、多源断点下载、实时状态订阅与安装命令
 */
export const useNativeAppUpdate = (): NativeAppUpdateActions => {
  /** 通过公网多源（加速镜像优先 + GitHub 直链兜底）检查最新签名更新清单。 */
  const checkPublicUpdate = async (timeoutMs?: number) => {
    if (!isTauri()) {
      throw new Error('Not in Tauri environment');
    }
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<PublicAppUpdateCheckResult>('check_public_app_update', {
      timeoutMs,
    });
  };

  /**
   * 启动原生后台下载（支持主源 + 可选公网多源回退）。
   * @param url 首选下载地址（内网代理或官方 Release 直链）
   * @param filename 安装包文件名
   * @param metadata 完整性、签名与回退源元数据
   */
  const startDownload = async (url: string, filename: string, metadata: NativeAppUpdateMetadata) => {
    if (!isTauri()) return { success: false, message: 'Not in Tauri environment' };
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<NativeAppUpdateCommandResult>('start_app_update_download', {
      url,
      version: metadata.version,
      assetId: metadata.assetId,
      filename,
      expectedSize: metadata.expectedSize,
      sha256: metadata.sha256,
      etag: metadata.etag,
      signature: metadata.signature,
      deployApiToken: getDeployApiToken() || undefined,
      fallbackUrls: metadata.fallbackUrls?.filter(Boolean),
    });
  };

  /** 暂停当前下载并保留断点。 */
  const cancelDownload = async () => {
    if (!isTauri()) return { success: false, message: 'Not in Tauri environment' };
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<NativeAppUpdateCommandResult>('cancel_app_update_download');
  };

  /** 获取当前原生下载状态。 */
  const getStatus = async () => {
    if (!isTauri()) {
      return {
        status: 'idle',
        progress: 0,
        error: null,
        localPath: null,
        downloadedBytes: 0,
        totalBytes: null,
        bytesPerSecond: 0,
        remainingSeconds: null,
        resumable: false,
        retryCount: 0,
        version: '',
        assetId: '',
        filename: '',
        expectedSha256: null,
        expectedEtag: null,
        expectedSignature: null,
        source: null,
      } as NativeAppUpdateStatus;
    }
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<NativeAppUpdateStatus>('get_app_update_status');
  };

  /** 清理不再需要的本机更新包和断点状态。 */
  const discard = async () => {
    if (!isTauri()) return { success: false, message: 'Not in Tauri environment' };
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<NativeAppUpdateCommandResult>('discard_app_update');
  };

  /** 获取当前系统和 CPU 架构。 */
  const getTarget = async () => {
    if (!isTauri()) return { platform: 'unknown', arch: 'unknown' };
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<NativeAppUpdateTarget>('get_app_update_target');
  };

  /** 验签、按需软复核、清理进程锁、覆盖安装并自动重启应用。 */
  const install = async (options: NativeAppUpdateInstallOptions = {}) => {
    if (!isTauri()) return { success: false, message: 'Not in Tauri environment' };
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<NativeAppUpdateCommandResult>('install_app_update', {
      deployApiToken: getDeployApiToken() || undefined,
      skipRemoteCheck: options.skipRemoteCheck,
      revalidationTimeoutMs: options.revalidationTimeoutMs,
      usePublicFallback: options.usePublicFallback ?? true,
    });
  };

  /** 订阅 Rust 原生下载进度与状态变更实时事件。 */
  const listenStatus = async (handler: (status: NativeAppUpdateStatus) => void) => {
    if (!isTauri()) return () => {};
    const { listen } = await import('@tauri-apps/api/event');
    return listen<NativeAppUpdateStatus>('app-update-status', (event) => {
      if (event.payload) handler(event.payload);
    });
  };

  return {
    checkPublicUpdate,
    startDownload,
    cancelDownload,
    getStatus,
    discard,
    getTarget,
    install,
    listenStatus,
  };
};
