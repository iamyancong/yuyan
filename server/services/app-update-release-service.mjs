import axios from 'axios';
import {
  APP_UPDATE_GITHUB_REPO,
  APP_UPDATE_MIRROR_URLS,
  APP_UPDATE_PRELOAD_CONCURRENCY,
  APP_UPDATE_PRELOAD_INITIAL_DELAY_MS,
  APP_UPDATE_PRELOAD_INTERVAL_MS,
  APP_UPDATE_RELEASES_CACHE_TTL_MS,
} from '../config/constants.mjs';
import {
  resolveCompatibleUpdaterAsset,
  selectLatestCompatibleRelease,
} from './app-update-service.mjs';
import { updateAssetCacheManager } from './app-update-cache-service.mjs';

/** 仅允许对官方 GitHub 域名拼装加速镜像前缀。 */
const GITHUB_ORIGIN_PREFIX = 'https://github.com/';

/** 加速镜像拉取 latest.json 的超时（毫秒）。 */
const MANIFEST_MIRROR_TIMEOUT_MS = 8_000;

/** 官方 GitHub API 拉取 latest.json 的超时（毫秒）。 */
const MANIFEST_DIRECT_TIMEOUT_MS = 20_000;

/** 需要主动预热的桌面端平台。 */
const APP_UPDATE_PRELOAD_TARGETS = [
  { platform: 'darwin', arch: 'aarch64' },
  { platform: 'darwin', arch: 'x86_64' },
  { platform: 'windows', arch: 'x86_64' },
];

/** 当前并发 GitHub Releases 查询。 */
let activeReleaseRequest = null;

/** GitHub Releases 元数据内存短缓存（支持 ETag/304 与异常 stale 降级）。 */
let releasesCache = {
  releases: null,
  etag: '',
  fetchedAt: 0,
};

/** 已读取的不可变 GitHub updater manifest。 */
const updaterManifestCache = new Map();

/** 正在读取的 GitHub updater manifest 请求。 */
const updaterManifestRequests = new Map();

/** 当前主动预热定时器。 */
let preloadInterval = null;

/** 当前首次主动预热定时器。 */
let preloadInitialTimer = null;

/**
 * 构建 GitHub API 请求头。
 * @returns {Record<string, string>} 请求头
 */
function getGithubApiHeaders() {
  const token = String(process.env.GITHUB_TOKEN || '').trim();
  const headers = {
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'yuyan-app',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/**
 * 重置 Releases 与 Manifest 内存缓存（仅用于单元测试隔离）。
 */
export function resetAppUpdateReleaseCaches() {
  activeReleaseRequest = null;
  releasesCache = { releases: null, etag: '', fetchedAt: 0 };
  updaterManifestCache.clear();
  updaterManifestRequests.clear();
}

/**
 * 以有界并发度执行一组异步任务。
 * @template T, R
 * @param {T[]} items - 待执行元素
 * @param {number} concurrency - 最大并发数
 * @param {(item: T) => Promise<R>} worker - 任务执行器
 * @returns {Promise<R[]>} 按输入顺序返回的结果列表
 */
async function runWithConcurrency(items, concurrency, worker) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const limit = Math.min(Math.max(1, concurrency), items.length);
  const results = new Array(items.length);
  let cursor = 0;

  await Promise.all(Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index]);
    }
  }));
  return results;
}

/**
 * 查询 GitHub Releases，支持短 TTL 缓存、ETag/304 条件请求、并发共享与异常 stale 降级。
 * @param {{
 *   forceRefresh?: boolean,
 *   cacheTtlMs?: number,
 *   repo?: string,
 *   httpGet?: typeof axios.get,
 *   now?: () => number,
 * }} [options] - 查询选项
 * @returns {Promise<object[]>} Release 列表
 */
export async function fetchGithubAppReleases(options = {}) {
  const {
    forceRefresh = false,
    cacheTtlMs = APP_UPDATE_RELEASES_CACHE_TTL_MS,
    repo = APP_UPDATE_GITHUB_REPO,
    httpGet = axios.get,
    now = () => Date.now(),
  } = options;

  const currentTime = now();
  if (
    !forceRefresh
    && Array.isArray(releasesCache.releases)
    && currentTime - releasesCache.fetchedAt < cacheTtlMs
  ) {
    return releasesCache.releases;
  }

  if (activeReleaseRequest) return activeReleaseRequest;

  const headers = getGithubApiHeaders();
  if (releasesCache.etag && Array.isArray(releasesCache.releases)) {
    headers['If-None-Match'] = releasesCache.etag;
  }

  activeReleaseRequest = httpGet(`https://api.github.com/repos/${repo}/releases`, {
    headers,
    params: { per_page: 100 },
    timeout: 12_000,
    validateStatus: (status) => status === 200 || status === 304,
  }).then((response) => {
    if (response.status === 304 && Array.isArray(releasesCache.releases)) {
      releasesCache = {
        ...releasesCache,
        fetchedAt: now(),
      };
      return releasesCache.releases;
    }
    const list = Array.isArray(response.data) ? response.data : [];
    const nextEtag = String(response.headers?.etag || '').trim();
    releasesCache = {
      releases: list,
      etag: nextEtag || releasesCache.etag,
      fetchedAt: now(),
    };
    return list;
  }).catch((error) => {
    if (Array.isArray(releasesCache.releases) && releasesCache.releases.length > 0) {
      console.warn(
        '[Update Proxy] 查询 GitHub Releases 失败，已降级返回最近一次有效缓存:',
        error?.message || error
      );
      return releasesCache.releases;
    }
    throw error;
  }).finally(() => {
    activeReleaseRequest = null;
  });
  return activeReleaseRequest;
}

/**
 * 解析并校验 latest.json 文本或对象。
 * @param {unknown} rawData - 原始响应数据
 * @returns {object} 合法 updater manifest
 */
function parseUpdaterManifestData(rawData) {
  const manifest = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
  if (!manifest?.version || !manifest?.platforms || typeof manifest.platforms !== 'object') {
    throw new Error('GitHub latest.json 缺少 version 或 platforms');
  }
  return manifest;
}

/**
 * 读取指定 Release 中的 latest.json，支持加速镜像优先（不带 Token）+ GitHub API 直连兜底。
 * @param {object} release - GitHub Release
 * @param {{
 *   repo?: string,
 *   mirrorPrefixes?: string[],
 *   httpGet?: typeof axios.get,
 * }} [options] - 请求选项
 * @returns {Promise<object | null>} updater manifest
 */
export async function fetchGithubUpdaterManifest(release, options = {}) {
  const manifestAsset = (release?.assets || []).find((asset) => asset?.name === 'latest.json');
  if (!manifestAsset?.id) return null;
  const cacheKey = String(manifestAsset.id);
  if (updaterManifestCache.has(cacheKey)) return updaterManifestCache.get(cacheKey);
  if (updaterManifestRequests.has(cacheKey)) return updaterManifestRequests.get(cacheKey);

  const {
    repo = APP_UPDATE_GITHUB_REPO,
    mirrorPrefixes = APP_UPDATE_MIRROR_URLS,
    httpGet = axios.get,
  } = options;

  const request = (async () => {
    const errors = [];
    const browserDownloadUrl = String(manifestAsset.browser_download_url || '').trim();
    if (browserDownloadUrl.startsWith(GITHUB_ORIGIN_PREFIX) && Array.isArray(mirrorPrefixes)) {
      for (const mirror of mirrorPrefixes) {
        const candidateUrl = `${mirror}${browserDownloadUrl}`;
        try {
          const response = await httpGet(candidateUrl, {
            headers: {
              'Accept': 'application/json, text/plain, */*',
              'User-Agent': 'yuyan-app',
              'Cache-Control': 'no-cache',
            },
            responseType: 'text',
            maxContentLength: 1024 * 1024,
            timeout: MANIFEST_MIRROR_TIMEOUT_MS,
          });
          const manifest = parseUpdaterManifestData(response.data);
          updaterManifestCache.set(cacheKey, manifest);
          return manifest;
        } catch (error) {
          errors.push(`mirror(${mirror}) -> ${error?.message || error}`);
        }
      }
    }

    try {
      const response = await httpGet(
        `https://api.github.com/repos/${repo}/releases/assets/${manifestAsset.id}`,
        {
          headers: {
            ...getGithubApiHeaders(),
            'Accept': 'application/octet-stream',
          },
          responseType: 'text',
          maxContentLength: 1024 * 1024,
          timeout: MANIFEST_DIRECT_TIMEOUT_MS,
        }
      );
      const manifest = parseUpdaterManifestData(response.data);
      updaterManifestCache.set(cacheKey, manifest);
      return manifest;
    } catch (error) {
      errors.push(`direct(api.github.com) -> ${error?.message || error}`);
      throw new Error(`读取 latest.json 失败: ${errors.join('；')}`);
    }
  })().finally(() => {
    updaterManifestRequests.delete(cacheKey);
  });

  updaterManifestRequests.set(cacheKey, request);
  return request;
}

/**
 * 解析指定 Release 的签名 updater 资产。
 * @param {object} release - GitHub Release
 * @param {string} platform - 客户端平台
 * @param {string} arch - CPU 架构
 * @param {object} [options] - 请求选项
 * @returns {Promise<{ asset: object, signature: string } | null>} 签名资产
 */
export async function fetchGithubReleaseUpdater(release, platform, arch, options = {}) {
  const manifest = await fetchGithubUpdaterManifest(release, options);
  return resolveCompatibleUpdaterAsset(release, manifest, platform, arch);
}

/**
 * 将 GitHub Asset 转换为缓存服务元数据。
 * @param {object} asset - GitHub Release Asset
 * @returns {object} 缓存资源元数据
 */
export function mapGithubAssetToCacheAsset(asset) {
  const browserDownloadUrl = String(asset?.browser_download_url || '').trim();
  return {
    assetId: String(asset?.id || ''),
    filename: String(asset?.name || ''),
    size: Number(asset?.size || 0),
    sha256: String(asset?.digest || '').replace(/^sha256:/i, ''),
    etag: '',
    ...(browserDownloadUrl.startsWith(GITHUB_ORIGIN_PREFIX) ? { browserDownloadUrl } : {}),
  };
}

/**
 * 主动预热最新 Release 中全部受支持平台安装包：
 * P0 优先预热 3 平台签名 Updater 资产（应用内自动更新核心），完成后再预热 P1 首次安装包（同 SHA-256 秒复用）。
 * @param {{
 *   cacheManager?: typeof updateAssetCacheManager,
 *   fetchReleases?: typeof fetchGithubAppReleases,
 *   fetchUpdater?: typeof fetchGithubReleaseUpdater,
 *   concurrency?: number,
 *   waitForP0?: boolean,
 * }} [options] - 预热选项
 * @returns {Promise<object[]>} 各资源预热后的缓存状态
 */
export async function preloadLatestAppUpdateAssets(options = {}) {
  const {
    cacheManager = updateAssetCacheManager,
    fetchReleases = fetchGithubAppReleases,
    fetchUpdater = fetchGithubReleaseUpdater,
    concurrency = APP_UPDATE_PRELOAD_CONCURRENCY,
    waitForP0 = true,
  } = options;

  const token = String(process.env.GITHUB_TOKEN || '').trim();
  if (!token) {
    console.log('[Update Preload] 未配置 GITHUB_TOKEN，将以公开仓库镜像/匿名模式执行中央更新包预热');
  }

  const releases = await fetchReleases({ forceRefresh: true });
  const p0Assets = new Map();
  const p1Assets = new Map();

  for (const target of APP_UPDATE_PRELOAD_TARGETS) {
    const compatible = selectLatestCompatibleRelease(releases, target.platform, target.arch);
    if (!compatible?.asset?.id) continue;
    const installerAsset = mapGithubAssetToCacheAsset(compatible.asset);
    p1Assets.set(installerAsset.assetId, installerAsset);
    try {
      const updater = await fetchUpdater(
        compatible.release,
        target.platform,
        target.arch
      );
      if (updater?.asset?.id) {
        const updaterAsset = mapGithubAssetToCacheAsset(updater.asset);
        p0Assets.set(updaterAsset.assetId, updaterAsset);
        p1Assets.delete(updaterAsset.assetId);
      }
    } catch (error) {
      console.warn(
        `[Update Preload] ${target.platform}-${target.arch} 签名资源解析失败:`,
        error.message || error
      );
    }
  }

  /** 执行单个资产预热并等待落盘，确保同 SHA-256 资产随后可直接复用。 */
  const preloadAsset = async (asset) => {
    const status = await cacheManager.ensureCached(asset);
    if (waitForP0 && status.status === 'preparing') {
      return await cacheManager.waitForAsset(asset, 10 * 60_000);
    }
    return status;
  };

  const p0Statuses = await runWithConcurrency(Array.from(p0Assets.values()), concurrency, preloadAsset);
  const p1Statuses = await runWithConcurrency(Array.from(p1Assets.values()), concurrency, preloadAsset);
  const statuses = [...p0Statuses, ...p1Statuses];

  const keepAssetIds = new Set([...p0Assets.keys(), ...p1Assets.keys()]);
  // 最新 Release 的资源集合确定后，删掉旧版本安装包缓存；清理失败不影响预热（#42）
  try {
    await cacheManager.pruneCache(keepAssetIds);
  } catch (error) {
    console.warn('[Update Preload] 清理旧版本缓存失败:', error.message || error);
  }
  if (statuses.length > 0) {
    const summary = statuses
      .map((status) => `${status.filename}:${status.status}${status.upstreamSource ? `(${status.upstreamSource})` : ''}`)
      .join(', ');
    console.log(`[Update Preload] 最新安装包与签名更新资源预热状态: ${summary}`);
  }
  return statuses;
}

/**
 * 安全执行一次主动预热，不让后台异常中断服务进程。
 * @returns {Promise<void>} 执行完成
 */
async function runScheduledPreload() {
  try {
    await preloadLatestAppUpdateAssets();
  } catch (error) {
    console.error('[Update Preload] 主动预热失败:', error.message || error);
  }
}

/**
 * 启动中央 API 的更新包主动预热调度器。
 * @returns {() => void} 停止调度器函数
 */
export function startAppUpdatePreloadScheduler() {
  if (preloadInterval || preloadInitialTimer) {
    return stopAppUpdatePreloadScheduler;
  }
  preloadInitialTimer = setTimeout(() => {
    preloadInitialTimer = null;
    void runScheduledPreload();
  }, APP_UPDATE_PRELOAD_INITIAL_DELAY_MS);
  preloadInitialTimer.unref?.();

  preloadInterval = setInterval(() => {
    void runScheduledPreload();
  }, APP_UPDATE_PRELOAD_INTERVAL_MS);
  preloadInterval.unref?.();
  console.log(`[Update Preload] 已启动主动预热调度，间隔 ${APP_UPDATE_PRELOAD_INTERVAL_MS}ms`);
  return stopAppUpdatePreloadScheduler;
}

/** 停止中央 API 的更新包主动预热调度器。 */
export function stopAppUpdatePreloadScheduler() {
  if (preloadInitialTimer) {
    clearTimeout(preloadInitialTimer);
    preloadInitialTimer = null;
  }
  if (preloadInterval) {
    clearInterval(preloadInterval);
    preloadInterval = null;
  }
}
