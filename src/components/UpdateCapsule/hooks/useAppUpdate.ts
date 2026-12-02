import { computed, onMounted, onUnmounted, ref } from 'vue';
import { message } from 'ant-design-vue';
import {
  checkAppUpdateFromServer,
  getAppUpdateCacheStatus,
  type AppUpdateCacheStatus,
  type AppUpdateCheckResult,
} from '@/api/deploy';
import { isTauri } from '@/utils/env';
import type { UpdateState } from '../constant';
import {
  AUTO_CHECK_INTERVAL_MS,
  CACHE_STATUS_MAX_ERRORS,
  CACHE_STATUS_POLL_INTERVAL_MS,
  CACHE_STATUS_TIMEOUT_MS,
  INITIAL_CHECK_DELAY_MS,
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
  formatVersion,
  parseInstallErrorKind,
  shouldShowUpdateCapsule,
  shouldSkipInstallRevalidation,
} from '../constant';
import {
  useNativeAppUpdate,
  type NativeAppUpdateStatus,
} from './useNativeAppUpdate';

type UpdateAssetMetadata = Pick<
  AppUpdateCheckResult,
  'assetId' | 'etag' | 'filename' | 'sha256' | 'signature' | 'size' | 'source' | 'target'
>;

const nativeAppUpdate = useNativeAppUpdate();

/** 创建无更新任务时的初始状态。 */
const createIdleUpdateState = (): UpdateState => ({
  status: 'idle',
  progress: 0,
  error: null,
  downloadedBytes: 0,
  totalBytes: null,
  bytesPerSecond: 0,
  remainingSeconds: null,
  resumable: false,
  retryCount: 0,
  source: null,
});

/** 是否展示已完成验签、可由用户安装的更新胶囊。 */
const hasUpdate = ref(false);
/** 用户手动触发检查更新后，是否在顶部胶囊展示准备/下载进度与失败重试入口。 */
const showProgressCapsule = ref(false);
/** 是否已经检测到远程新版本。 */
const detectedUpdate = ref(false);
const checkingUpdate = ref(false);
const currentAppVersion = ref('1.0.0');
const latestVersion = ref('');
const updateLogs = ref('');
const downloadUrl = ref('');
const cacheStatusUrl = ref('');
const updateAsset = ref<UpdateAssetMetadata>({});
const updateState = ref<UpdateState>(createIdleUpdateState());

const updatePercent = computed(() => updateState.value.progress);
/** 顶部胶囊是否可见：就绪态始终展示；准备/下载/失败态仅在用户手动触发后展示。 */
const capsuleVisible = computed(() =>
  shouldShowUpdateCapsule(hasUpdate.value, showProgressCapsule.value, updateState.value.status)
);

let progressInterval: ReturnType<typeof setInterval> | null = null;
let cacheStatusInterval: ReturnType<typeof setInterval> | null = null;
let autoUpdateInterval: ReturnType<typeof setInterval> | null = null;
let initialCheckTimer: ReturnType<typeof setTimeout> | null = null;
let silentRetryTimer: ReturnType<typeof setTimeout> | null = null;
let unlistenMenuCheckUpdate: (() => void) | null = null;
let unlistenNativeStatus: (() => void) | null = null;
let instanceCount = 0;
let pollingCacheStatus = false;
let pollingNativeStatus = false;
let cachePollingGeneration = 0;
let progressPollingGeneration = 0;
let cachePollingStartedAt = 0;
let cachePollingErrorCount = 0;
let cachePollingManual = false;
let notifyDownloadFailure = false;
let silentRetryCount = 0;
let lastValidatedAt = 0;
let lastCheckAttemptAt = 0;
let activeCheckPromise: Promise<AppUpdateCheckResult> | null = null;
let hasManualWaiter = false;

/** 等待指定时长。 */
const delay = (milliseconds: number) => new Promise<void>((resolve) => {
  setTimeout(resolve, milliseconds);
});

/** 规范化接口和原生层使用的版本号。 */
const normalizeVersion = (version: string) => version.replace(/^v/, '');

/** 清除等待中的静默阶梯重试定时器。 */
const clearSilentRetry = () => {
  if (silentRetryTimer) {
    clearTimeout(silentRetryTimer);
    silentRetryTimer = null;
  }
};

/** 安排下一次静默失败阶梯重试（1 / 5 / 15 分钟），自动模式下不弹出错误胶囊。 */
const scheduleSilentRetry = () => {
  const retryDelay = SILENT_RETRY_DELAYS_MS[silentRetryCount];
  if (retryDelay === undefined || !detectedUpdate.value) return;
  silentRetryCount += 1;
  clearSilentRetry();
  silentRetryTimer = setTimeout(() => {
    silentRetryTimer = null;
    if (
      !detectedUpdate.value
      || updateState.value.status === 'completed'
      || updateState.value.status === 'downloading'
      || updateState.value.status === 'installing'
    ) {
      return;
    }
    void checkAppUpdate(false);
  }, retryDelay);
};

/** 获取当前更新资源在客户端的稳定身份。 */
const getCurrentAssetIdentity = () => {
  if (updateAsset.value.assetId) return `github:${updateAsset.value.assetId}`;
  const target = updateAsset.value.target || 'unknown';
  return `manifest:${normalizeVersion(latestVersion.value)}:${target}:${updateAsset.value.filename || 'unknown'}`;
};

/** 判断原生状态是否属于当前检测到的更新资源（兼容内网与公网降级同签名包）。 */
const isCurrentNativeAsset = (status: NativeAppUpdateStatus) => {
  if (!latestVersion.value || !updateAsset.value.filename || !updateAsset.value.signature) {
    return false;
  }
  const versionMatched = normalizeVersion(status.version) === normalizeVersion(latestVersion.value);
  const filenameMatched = status.filename === updateAsset.value.filename;
  const signatureMatched = status.expectedSignature === updateAsset.value.signature;
  const identityMatched = status.assetId === getCurrentAssetIdentity();
  return versionMatched && filenameMatched && signatureMatched && (identityMatched || Boolean(signatureMatched));
};

/** 判断原生状态中是否包含可清理的历史资源。 */
const hasNativeAssetMetadata = (status: NativeAppUpdateStatus) => {
  return Boolean(status.version || status.assetId || status.filename);
};

/** 将原生下载状态同步到 Vue 响应式状态并处理终态反馈。 */
const applyNativeUpdateStatus = (status: NativeAppUpdateStatus) => {
  const isCurrent = isCurrentNativeAsset(status);
  if (detectedUpdate.value && !isCurrent && status.status !== 'idle') {
    return;
  }
  updateState.value = {
    status: status.status,
    progress: status.progress,
    error: status.error,
    downloadedBytes: status.downloadedBytes,
    totalBytes: status.totalBytes,
    bytesPerSecond: status.bytesPerSecond,
    remainingSeconds: status.remainingSeconds,
    resumable: status.resumable,
    retryCount: status.retryCount,
    source: status.source ?? null,
  };
  const ready = detectedUpdate.value && status.status === 'completed' && isCurrent;
  hasUpdate.value = ready;
  if (ready) {
    lastValidatedAt = Date.now();
    silentRetryCount = 0;
    clearSilentRetry();
    clearProgressPolling();
    showProgressCapsule.value = false;
    if (notifyDownloadFailure) {
      message.success(`新版本 ${formatVersion(latestVersion.value)} 已准备完成，请点击顶部胶囊安装`);
    }
    notifyDownloadFailure = false;
  } else if (status.status === 'error' || status.status === 'paused') {
    clearProgressPolling();
    hasUpdate.value = false;
    if (notifyDownloadFailure) {
      const reason = status.error || (status.status === 'paused' ? '下载已暂停' : '下载失败');
      message.error(`更新包准备失败：${reason}`);
    }
    notifyDownloadFailure = false;
    if (status.status === 'error') {
      scheduleSilentRetry();
    }
  }
};

/** 初始化本地应用版本号。 */
const initLocalVersion = async () => {
  if (currentAppVersion.value !== '1.0.0' || !isTauri()) return;
  try {
    const { getVersion } = await import('@tauri-apps/api/app');
    currentAppVersion.value = await getVersion();
  } catch (error) {
    console.warn('[Update] 获取本地版本号失败，使用默认配置:', error);
  }
};

/** 清除原生下载进度兜底轮询。 */
const clearProgressPolling = () => {
  if (progressInterval) {
    clearInterval(progressInterval);
    progressInterval = null;
  }
  progressPollingGeneration += 1;
};

/** 清除服务器更新包缓存状态轮询。 */
const clearCacheStatusPolling = () => {
  if (cacheStatusInterval) {
    clearInterval(cacheStatusInterval);
    cacheStatusInterval = null;
  }
  cachePollingGeneration += 1;
  cachePollingStartedAt = 0;
  cachePollingErrorCount = 0;
  cachePollingManual = false;
};

/** 将服务器缓存状态映射为内部状态（自动流程保持隐藏，手动触发实时可见）。 */
const applyCacheStatus = (status: AppUpdateCacheStatus) => {
  const mappedStatus = status.status === 'ready'
    ? 'idle'
    : status.status === 'failed'
      ? 'error'
      : 'preparing';
  updateState.value = {
    status: mappedStatus,
    progress: status.status === 'ready' ? 0 : status.progress,
    error: status.error,
    downloadedBytes: status.status === 'ready' ? 0 : status.downloadedBytes,
    totalBytes: status.totalBytes,
    bytesPerSecond: status.status === 'ready' ? 0 : status.bytesPerSecond,
    remainingSeconds: status.status === 'ready' ? null : status.remainingSeconds,
    resumable: status.downloadedBytes > 0,
    retryCount: status.retryCount,
    source: status.upstreamSource || 'intranet-cache',
  };
  hasUpdate.value = false;
};

/** 等待并清理仍在退出中的旧原生下载任务。 */
const discardNativeUpdate = async () => {
  for (let attempt = 0; attempt < NATIVE_TASK_RELEASE_MAX_ATTEMPTS; attempt += 1) {
    const result = await nativeAppUpdate.discard();
    if (result.success) return;
    await delay(NATIVE_TASK_RELEASE_INTERVAL_MS);
  }
  throw new Error('旧版本更新任务尚未释放，请稍后重试');
};

/** 安装用户已经明确点击确认的就绪更新（30m 内零联网秒装，超 30m 单次 3.5s 软复核）。 */
const installReadyUpdate = async () => {
  if (updateState.value.status !== 'completed') return;
  const skipRemoteCheck = shouldSkipInstallRevalidation(lastValidatedAt);
  try {
    updateState.value.status = 'installing';
    updateState.value.error = null;
    hasUpdate.value = false;
    showProgressCapsule.value = false;

    message.loading({
      content: skipRemoteCheck
        ? `正在停止本地服务并安装 ${formatVersion(latestVersion.value)}，完成后将自动重启...`
        : `正在快速确认并安装 ${formatVersion(latestVersion.value)}，完成后将自动重启...`,
      duration: 0,
      key: 'app-update-install',
    });

    const result = await nativeAppUpdate.install({
      skipRemoteCheck,
      revalidationTimeoutMs: INSTALL_SOFT_REVALIDATION_TIMEOUT_MS,
      usePublicFallback: true,
    });
    if (!result.success) throw new Error(result.message || '更新安装失败');
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error || '更新安装失败');
    const parsed = parseInstallErrorKind(rawMessage);

    if (parsed.kind === 'revoked') {
      await discardNativeUpdate().catch(() => undefined);
      detectedUpdate.value = false;
      hasUpdate.value = false;
      showProgressCapsule.value = false;
      lastValidatedAt = 0;
      updateState.value = createIdleUpdateState();
      message.warning({
        content: parsed.message,
        key: 'app-update-install',
        duration: 5,
      });
      return;
    }

    if (parsed.kind === 'superseded') {
      hasUpdate.value = false;
      showProgressCapsule.value = true;
      lastValidatedAt = 0;
      message.info({
        content: parsed.message,
        key: 'app-update-install',
        duration: 4,
      });
      void checkAppUpdate(true);
      return;
    }

    const nativeStatus = await nativeAppUpdate.getStatus().catch(() => null);
    if (nativeStatus?.status === 'completed' && isCurrentNativeAsset(nativeStatus)) {
      updateState.value = {
        ...updateState.value,
        status: 'completed',
        progress: 100,
        error: parsed.message,
      };
      hasUpdate.value = true;
    } else {
      hasUpdate.value = false;
      updateState.value.status = 'error';
      updateState.value.error = parsed.message;
    }
    message.error({
      content: `更新安装失败：${parsed.message}`,
      key: 'app-update-install',
      duration: 6,
    });
  }
};

/**
 * 查询一次原生下载状态（仅作原生实时事件推送的兜底同步）。
 * @param generation 当前下载轮询代次，过期结果会被丢弃
 */
const syncNativeDownloadStatus = async (generation: number) => {
  if (generation !== progressPollingGeneration || pollingNativeStatus) return;
  pollingNativeStatus = true;
  try {
    const status = await nativeAppUpdate.getStatus();
    if (generation !== progressPollingGeneration) return;
    applyNativeUpdateStatus(status);
  } catch (error) {
    console.warn('[Update] 查询原生下载状态失败:', error);
  } finally {
    pollingNativeStatus = false;
  }
};

/** 启动原生下载状态兜底轮询。 */
const startProgressPolling = (manual: boolean) => {
  clearProgressPolling();
  const generation = progressPollingGeneration;
  notifyDownloadFailure = notifyDownloadFailure || manual;
  void syncNativeDownloadStatus(generation);
  progressInterval = setInterval(() => {
    void syncNativeDownloadStatus(generation);
  }, PROGRESS_POLL_INTERVAL_MS);
};

/** 启动原生多源断点下载（内网主源自动附加同版本公网官方直链作为多源回退）。 */
const triggerUpdateDownload = async (manual = false, overridePrimaryUrl?: string) => {
  const targetUrl = overridePrimaryUrl || downloadUrl.value;
  if (!targetUrl || !latestVersion.value || !updateAsset.value.filename) return;
  if (manual) {
    silentRetryCount = 0;
    showProgressCapsule.value = true;
  }
  clearSilentRetry();
  hasUpdate.value = false;

  const publicFallbackUrl = buildPublicFallbackDownloadUrl(
    latestVersion.value,
    updateAsset.value.filename
  );
  const fallbackUrls = publicFallbackUrl && publicFallbackUrl !== targetUrl
    ? [publicFallbackUrl]
    : [];

  try {
    updateState.value.status = 'downloading';
    updateState.value.error = null;
    const result = await nativeAppUpdate.startDownload(
      targetUrl,
      updateAsset.value.filename,
      {
        version: normalizeVersion(latestVersion.value),
        assetId: getCurrentAssetIdentity(),
        expectedSize: updateAsset.value.size,
        sha256: updateAsset.value.sha256,
        etag: updateAsset.value.etag,
        signature: updateAsset.value.signature,
        fallbackUrls,
      }
    );
    if (!result.success) throw new Error(result.message || '启动下载失败');
    startProgressPolling(manual);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error || '启动下载失败');
    updateState.value.status = 'error';
    updateState.value.error = errorMessage;
    hasUpdate.value = false;
    console.warn('[Update] 静默下载启动失败:', error);
    if (manual) message.error(`更新包准备失败：${errorMessage}`);
    scheduleSilentRetry();
  }
};

/** 当内网服务器缓存预热失败或超时时，无感切换至公网多源（加速镜像优先 + GitHub 直链兜底）下载。 */
const fallbackToPublicDownload = async (manual: boolean, reason: string): Promise<boolean> => {
  const publicUrl = buildPublicFallbackDownloadUrl(
    latestVersion.value,
    updateAsset.value.filename || ''
  );
  if (!publicUrl || !updateAsset.value.signature) return false;
  console.warn(`[Update] 内网预热异常（${reason}），已自动切换公网多源下载: ${publicUrl}`);
  if (manual) {
    showProgressCapsule.value = true;
    message.info({
      content: `内网缓存暂未就绪，已自动切换加速通道下载 ${formatVersion(latestVersion.value)}`,
      key: 'app-update-fallback',
      duration: 3,
    });
  }
  updateAsset.value.source = 'public-fallback';
  downloadUrl.value = publicUrl;
  cacheStatusUrl.value = '';
  await triggerUpdateDownload(manual, publicUrl);
  return true;
};

/**
 * 查询一次服务器更新包缓存状态。
 * @param generation 当前缓存轮询代次，过期结果会被丢弃
 * @param retry 是否请求服务端清除失败冷却立即重试
 */
const pollCacheStatus = async (generation = cachePollingGeneration, retry = false) => {
  if (
    generation !== cachePollingGeneration
    || !cacheStatusUrl.value
    || pollingCacheStatus
  ) return;
  if (
    cachePollingStartedAt > 0
    && Date.now() - cachePollingStartedAt >= CACHE_STATUS_TIMEOUT_MS
  ) {
    const shouldNotify = cachePollingManual;
    clearCacheStatusPolling();
    if (await fallbackToPublicDownload(shouldNotify, '内网准备超时')) return;
    updateState.value.status = 'error';
    updateState.value.error = '服务器准备更新包超时';
    if (shouldNotify) message.warning('更新包准备时间较长，后台稍后会自动重试');
    scheduleSilentRetry();
    return;
  }

  pollingCacheStatus = true;
  try {
    const status = await getAppUpdateCacheStatus(cacheStatusUrl.value, { retry });
    if (generation !== cachePollingGeneration) return;
    cachePollingErrorCount = 0;
    if (status.statusUrl) cacheStatusUrl.value = status.statusUrl;
    if (status.downloadUrl) downloadUrl.value = status.downloadUrl;
    if (status.etag) updateAsset.value.etag = status.etag;
    applyCacheStatus(status);

    if (status.status === 'ready') {
      const shouldNotify = cachePollingManual;
      clearCacheStatusPolling();
      await triggerUpdateDownload(shouldNotify);
    } else if (status.status === 'failed') {
      const shouldNotify = cachePollingManual;
      clearCacheStatusPolling();
      if (await fallbackToPublicDownload(shouldNotify, status.error || '服务端预热失败')) return;
      if (shouldNotify) {
        message.error(`服务器准备更新包失败：${status.error || '稍后将自动重试'}`);
      }
      scheduleSilentRetry();
    } else if (status.status === 'missing') {
      const shouldNotify = cachePollingManual;
      clearCacheStatusPolling();
      void checkAppUpdate(shouldNotify);
    }
  } catch (error) {
    if (generation !== cachePollingGeneration) return;
    cachePollingErrorCount += 1;
    console.warn('[Update] 查询服务器更新包缓存状态失败:', error);
    if (cachePollingErrorCount >= CACHE_STATUS_MAX_ERRORS) {
      const shouldNotify = cachePollingManual;
      clearCacheStatusPolling();
      if (await fallbackToPublicDownload(shouldNotify, '内网状态接口连续不可达')) return;
      updateState.value.status = 'error';
      updateState.value.error = '连接更新服务器失败';
      if (shouldNotify) message.error('连接更新服务器失败，请稍后重试');
      scheduleSilentRetry();
    }
  } finally {
    pollingCacheStatus = false;
  }
};

/** 启动服务器缓存状态轮询。 */
const startCacheStatusPolling = (manual: boolean, immediateRetry = false) => {
  clearCacheStatusPolling();
  const generation = cachePollingGeneration;
  cachePollingStartedAt = Date.now();
  cachePollingManual = manual;
  if (manual) showProgressCapsule.value = true;
  void pollCacheStatus(generation, immediateRetry);
  cacheStatusInterval = setInterval(() => {
    void pollCacheStatus(generation, false);
  }, CACHE_STATUS_POLL_INTERVAL_MS);
};

/** 将远程更新信息写入当前单例状态。 */
const applyUpdateResult = (result: AppUpdateCheckResult) => {
  detectedUpdate.value = true;
  hasUpdate.value = false;
  lastValidatedAt = Date.now();
  latestVersion.value = normalizeVersion(result.latestVersion || result.version || '');
  updateLogs.value = result.updateLogs || result.notes || '无更新内容描述。';
  downloadUrl.value = result.downloadUrl || '';
  cacheStatusUrl.value = result.cache?.statusUrl || '';
  updateAsset.value = {
    assetId: result.assetId,
    etag: result.etag || result.cache?.etag,
    filename: result.filename,
    sha256: result.sha256,
    signature: result.signature,
    size: result.size,
    source: result.source,
    target: result.target,
  };
};

/** 接管当前原生状态，并在服务器缓存就绪后开始下载（内网失败时无缝降级公网多源）。 */
const reconcileUpdate = async (result: AppUpdateCheckResult, manual: boolean) => {
  let nativeStatus = await nativeAppUpdate.getStatus();
  if (hasNativeAssetMetadata(nativeStatus) && !isCurrentNativeAsset(nativeStatus)) {
    await discardNativeUpdate();
    nativeStatus = await nativeAppUpdate.getStatus();
  }

  if (isCurrentNativeAsset(nativeStatus) && nativeStatus.status === 'completed') {
    applyNativeUpdateStatus(nativeStatus);
    if (manual) {
      message.success(`新版本 ${formatVersion(latestVersion.value)} 已准备完成，请点击顶部胶囊安装`);
    }
    return;
  }
  if (isCurrentNativeAsset(nativeStatus) && nativeStatus.status === 'downloading') {
    if (manual) showProgressCapsule.value = true;
    applyNativeUpdateStatus(nativeStatus);
    startProgressPolling(manual);
    if (manual) {
      message.info(`新版本 ${formatVersion(latestVersion.value)} 正在下载，顶部胶囊可查看实时进度`);
    }
    return;
  }

  const cache = result.cache;
  if (!cache || cache.status === 'ready') {
    if (manual) {
      showProgressCapsule.value = true;
      message.info(`发现新版本 ${formatVersion(latestVersion.value)}，正在下载安装包`);
    }
    await triggerUpdateDownload(manual);
    return;
  }

  applyCacheStatus(cache);
  if (cache.status === 'failed') {
    if (await fallbackToPublicDownload(manual, cache.error || '服务端预热失败')) return;
    if (manual) {
      showProgressCapsule.value = true;
      message.error(`服务器准备更新包失败：${cache.error || '请点击胶囊重试'}`);
    }
    scheduleSilentRetry();
    return;
  }
  if (manual) {
    showProgressCapsule.value = true;
    message.info(`发现新版本 ${formatVersion(latestVersion.value)}，服务器正在准备更新包`);
  }
  startCacheStatusPolling(manual);
};

/**
 * 双通道底层检测任务：优先内网中央 API（8s 短超时），不可达或异常时无缝降级公网多源 latest.json。
 */
const runUpdateCheckTask = async (manual: boolean): Promise<AppUpdateCheckResult> => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('检查更新超时，请检查网络或稍后重试'));
    }, UPDATE_CHECK_TIMEOUT_MS);
  });

  const checkPromise = (async (): Promise<AppUpdateCheckResult> => {
    await initLocalVersion();
    const target = await nativeAppUpdate.getTarget();

    try {
      return await checkAppUpdateFromServer(
        currentAppVersion.value,
        target.platform,
        target.arch,
        'stable',
        {
          timeoutMs: INTRANET_CHECK_TIMEOUT_MS,
          forceRefresh: manual,
        }
      );
    } catch (intranetError) {
      console.warn('[Update] 内网更新代理不可达或异常，自动降级至公网多源清单检测:', intranetError);
      const publicResult = await nativeAppUpdate.checkPublicUpdate(PUBLIC_CHECK_TIMEOUT_MS);
      if (!publicResult.hasUpdate) {
        return {
          hasUpdate: false,
          source: 'public-fallback',
          message: '当前已是最新版本',
        };
      }
      return {
        hasUpdate: true,
        version: publicResult.version,
        latestVersion: publicResult.latestVersion,
        notes: publicResult.notes,
        updateLogs: publicResult.notes,
        url: publicResult.downloadUrl,
        downloadUrl: publicResult.downloadUrl,
        filename: publicResult.filename,
        signature: publicResult.signature,
        target: publicResult.target,
        source: 'public-fallback',
        cache: {
          status: 'ready',
          progress: 100,
          downloadedBytes: 0,
          totalBytes: null,
          bytesPerSecond: 0,
          remainingSeconds: null,
          retryCount: 0,
          error: null,
          upstreamSource: publicResult.source,
        },
      };
    }
  })();

  try {
    return await Promise.race([checkPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * 执行更新检测，区分自动静默与手动反馈，并复用同一时刻的并发检测请求。
 * @param manual 是否由用户手动点击触发
 */
const checkAppUpdate = async (manual = false) => {
  if (!isTauri()) return;
  if (manual) {
    hasManualWaiter = true;
    message.loading({
      content: '正在检查更新...',
      duration: 0,
      key: 'app-update-checking',
    });
  }

  if (activeCheckPromise) {
    try {
      await activeCheckPromise;
    } catch {
      // 异常由主任务统一反馈给等待者
    }
    return;
  }

  lastCheckAttemptAt = Date.now();
  checkingUpdate.value = true;
  const currentCheckTask = runUpdateCheckTask(manual);
  activeCheckPromise = currentCheckTask;

  try {
    const result = await currentCheckTask;

    if (result?.hasUpdate && result.downloadUrl) {
      if (!result.signature) {
        throw new Error('服务器未返回签名 Updater 资源，已阻止手工安装包回退');
      }
      clearCacheStatusPolling();
      clearSilentRetry();
      applyUpdateResult(result);
      const isManual = hasManualWaiter;
      hasManualWaiter = false;
      message.destroy('app-update-checking');
      await reconcileUpdate(result, isManual);
      return;
    }

    detectedUpdate.value = false;
    hasUpdate.value = false;
    showProgressCapsule.value = false;
    lastValidatedAt = 0;
    clearSilentRetry();
    clearCacheStatusPolling();
    clearProgressPolling();
    const nativeStatus = await nativeAppUpdate.getStatus();
    if (hasNativeAssetMetadata(nativeStatus)) await discardNativeUpdate();
    updateState.value = createIdleUpdateState();

    if (hasManualWaiter) {
      hasManualWaiter = false;
      message.success({
        content: result?.message || '当前已是最新版本！',
        key: 'app-update-checking',
      });
    }
  } catch (error: any) {
    console.warn('[Update] 更新检测或静默准备失败:', error);
    if (hasManualWaiter) {
      hasManualWaiter = false;
      const errorMessage = error?.response?.data?.error || error?.message || '连接更新服务异常';
      message.error({
        content: `检查更新失败：${errorMessage}`,
        key: 'app-update-checking',
      });
    }
  } finally {
    if (activeCheckPromise === currentCheckTask) {
      activeCheckPromise = null;
    }
    checkingUpdate.value = false;
    hasManualWaiter = false;
  }
};

/** 在窗口切回前台或网络恢复时按冷却期节流触发静默更新检查。 */
const triggerThrottledWakeCheck = (cooldownMs: number) => {
  if (!isTauri()) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  if (checkingUpdate.value) return;
  if (
    updateState.value.status === 'preparing'
    || updateState.value.status === 'downloading'
    || updateState.value.status === 'installing'
  ) {
    return;
  }
  if (Date.now() - lastCheckAttemptAt < cooldownMs) return;
  void checkAppUpdate(false);
};

/** 窗口切回可见时触发节流检测。 */
const handleVisibilityChange = () => {
  if (document.visibilityState === 'visible') {
    triggerThrottledWakeCheck(WAKE_CHECK_COOLDOWN_MS);
  }
};

/** 窗口重新获得焦点时触发节流检测。 */
const handleWindowFocus = () => {
  triggerThrottledWakeCheck(WAKE_CHECK_COOLDOWN_MS);
};

/** 系统网络恢复在线时快速补检一次（受 60 秒冷却保护，适配居家连上内网 VPN）。 */
const handleNetworkOnline = () => {
  triggerThrottledWakeCheck(ONLINE_RECOVERY_CHECK_COOLDOWN_MS);
};

/** 处理用户点击胶囊：就绪态安装，失败态一键重试。 */
const handleCapsuleClick = () => {
  if (updateState.value.status === 'completed') {
    void installReadyUpdate();
    return;
  }
  if (updateState.value.status === 'error') {
    showProgressCapsule.value = true;
    silentRetryCount = 0;
    if (cacheStatusUrl.value) {
      startCacheStatusPolling(true, true);
    } else if (downloadUrl.value && updateAsset.value.filename && updateAsset.value.signature) {
      void triggerUpdateDownload(true);
    } else {
      void checkAppUpdate(true);
    }
    return;
  }
  if (updateState.value.status === 'installing') {
    message.info('正在安装更新并准备重启，请稍候');
  }
};

/** 处理系统菜单、托盘菜单或页面菜单中的「检查更新」。 */
const handleCheckUpdateClick = () => {
  if (hasUpdate.value && updateState.value.status === 'completed') {
    message.success(`新版本 ${formatVersion(latestVersion.value)} 已准备完成，请点击顶部胶囊安装`);
    return;
  }
  if (detectedUpdate.value && updateState.value.status === 'downloading') {
    showProgressCapsule.value = true;
    message.info(`新版本 ${formatVersion(latestVersion.value)} 正在下载，顶部胶囊可查看实时进度`);
    return;
  }
  if (detectedUpdate.value && updateState.value.status === 'preparing') {
    showProgressCapsule.value = true;
    cachePollingManual = true;
    message.info(`新版本 ${formatVersion(latestVersion.value)} 的安装包正在服务器准备，顶部胶囊可查看进度`);
    void pollCacheStatus(cachePollingGeneration, false);
    return;
  }
  if (updateState.value.status === 'installing') {
    message.info('正在安装更新并准备重启，请稍候');
    return;
  }
  void checkAppUpdate(true);
};

/** 清理自动更新生命周期定时器与全局事件监听。 */
const clearUpdateLifecycle = () => {
  clearProgressPolling();
  clearCacheStatusPolling();
  clearSilentRetry();
  if (initialCheckTimer) {
    clearTimeout(initialCheckTimer);
    initialCheckTimer = null;
  }
  if (autoUpdateInterval) {
    clearInterval(autoUpdateInterval);
    autoUpdateInterval = null;
  }
  unlistenMenuCheckUpdate?.();
  unlistenMenuCheckUpdate = null;
  unlistenNativeStatus?.();
  unlistenNativeStatus = null;
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('focus', handleWindowFocus);
    window.removeEventListener('online', handleNetworkOnline);
  }
};

/**
 * 自动更新单例 Composable。
 * @description 内网代理优先 + 公网镜像/直链无缝降级；自动流程静默低打扰，手动触发实时可见进度与失败重试，验签就绪后展示安装入口。
 */
export const useAppUpdate = () => {
  onMounted(() => {
    instanceCount += 1;
    if (instanceCount !== 1 || !isTauri()) return;

    import('@tauri-apps/api/event').then(({ listen }) => {
      listen('menu-check-update', handleCheckUpdateClick).then((unlisten) => {
        unlistenMenuCheckUpdate = unlisten;
      });
    });

    nativeAppUpdate.listenStatus((status) => {
      applyNativeUpdateStatus(status);
    }).then((unlisten) => {
      unlistenNativeStatus = unlisten;
    }).catch((error) => {
      console.warn('[Update] 订阅原生更新进度事件失败，将依赖轮询兜底:', error);
    });

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleWindowFocus);
      window.addEventListener('online', handleNetworkOnline);
    }

    initialCheckTimer = setTimeout(() => {
      initialCheckTimer = null;
      void checkAppUpdate(false);
    }, INITIAL_CHECK_DELAY_MS);

    autoUpdateInterval = setInterval(() => {
      void checkAppUpdate(false);
    }, AUTO_CHECK_INTERVAL_MS);
  });

  onUnmounted(() => {
    instanceCount = Math.max(0, instanceCount - 1);
    if (instanceCount === 0) clearUpdateLifecycle();
  });

  return {
    /** 是否展示已就绪更新确认入口 */
    hasUpdate,
    /** 顶部胶囊是否可见（含手动触发后的准备/下载进度与失败重试态） */
    capsuleVisible,
    /** 当前更新状态 */
    updateState,
    /** 当前进度百分比 */
    updatePercent,
    /** 最新版本号 */
    latestVersion,
    /** 更新日志 */
    updateLogs,
    /** 是否正在检查更新 */
    checkingUpdate,
    /** 手动或自动检查更新 */
    checkAppUpdate,
    /** 点击胶囊执行安装或一键重试 */
    handleCapsuleClick,
    /** 菜单或托盘检查更新 */
    handleCheckUpdateClick,
  };
};
