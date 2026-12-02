import type { Component } from 'vue';
import {
  CloudDownloadOutlined,
  LoadingOutlined,
  ThunderboltOutlined,
  WarningOutlined,
} from '@ant-design/icons-vue';
import type { UpdateStatus } from './updatePolicy';

export type { UpdateStatus } from './updatePolicy';
export {
  AUTO_CHECK_INTERVAL_MS,
  CACHE_STATUS_MAX_ERRORS,
  CACHE_STATUS_POLL_INTERVAL_MS,
  CACHE_STATUS_TIMEOUT_MS,
  INITIAL_CHECK_DELAY_MS,
  INSTALL_REVALIDATION_FRESH_MS,
  INSTALL_SOFT_REVALIDATION_TIMEOUT_MS,
  INTRANET_CHECK_TIMEOUT_MS,
  NATIVE_TASK_RELEASE_INTERVAL_MS,
  NATIVE_TASK_RELEASE_MAX_ATTEMPTS,
  ONLINE_RECOVERY_CHECK_COOLDOWN_MS,
  PROGRESS_POLL_INTERVAL_MS,
  PUBLIC_CHECK_TIMEOUT_MS,
  SILENT_RETRY_DELAYS_MS,
  UPDATE_CHECK_TIMEOUT_MS,
  WAKE_CHECK_COOLDOWN_MS,
  buildPublicFallbackDownloadUrl,
  formatCapsuleProgressLabel,
  formatTransferSpeed,
  formatVersion,
  parseInstallErrorKind,
  shouldShowUpdateCapsule,
  shouldSkipInstallRevalidation,
} from './updatePolicy';

/** 更新状态详情 */
export interface UpdateState {
  /** 当前状态 */
  status: UpdateStatus;
  /** 下载或准备进度 (0-100) */
  progress: number;
  /** 错误信息 */
  error: string | null;
  /** 已下载字节数 */
  downloadedBytes: number;
  /** 文件总字节数 */
  totalBytes: number | null;
  /** 当前下载速率（字节/秒） */
  bytesPerSecond: number;
  /** 预计剩余秒数 */
  remainingSeconds: number | null;
  /** 当前服务是否支持断点续传 */
  resumable: boolean;
  /** 已自动重试次数 */
  retryCount: number;
  /** 当前传输来源标识（内网/镜像/直链） */
  source?: string | null;
}

/** 各状态下的胶囊展示配置 */
export interface CapsuleConfig {
  /** 状态图标组件 */
  icon: Component;
  /** 默认显示文案 */
  label: string;
  /** 是否可点击 */
  clickable: boolean;
  /** CSS 修饰类名 */
  className: string;
}

/** 状态映射：胶囊展示配置表 */
export const STATUS_CONFIG_MAP: Record<UpdateStatus, CapsuleConfig> = {
  idle: {
    icon: CloudDownloadOutlined,
    label: '更新',
    clickable: true,
    className: 'status-idle',
  },
  preparing: {
    icon: LoadingOutlined,
    label: '服务器正在准备更新包...',
    clickable: false,
    className: 'status-preparing',
  },
  downloading: {
    icon: CloudDownloadOutlined,
    label: '正在下载...',
    clickable: false,
    className: 'status-downloading',
  },
  paused: {
    icon: CloudDownloadOutlined,
    label: '继续更新',
    clickable: true,
    className: 'status-idle',
  },
  completed: {
    icon: ThunderboltOutlined,
    label: '新版本已就绪，点击安装',
    clickable: true,
    className: 'status-completed',
  },
  installing: {
    icon: LoadingOutlined,
    label: '正在安装更新...',
    clickable: false,
    className: 'status-installing',
  },
  error: {
    icon: WarningOutlined,
    label: '更新下载失败，点击重试',
    clickable: true,
    className: 'status-error',
  },
};
