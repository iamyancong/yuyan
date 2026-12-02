import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAppUpdateMirrorUrls } from '../../config/constants.mjs';
import {
  fetchGithubAppReleases,
  fetchGithubUpdaterManifest,
  preloadLatestAppUpdateAssets,
  resetAppUpdateReleaseCaches,
} from '../app-update-release-service.mjs';

test('parseAppUpdateMirrorUrls 默认启用加速镜像、支持显式关闭并过滤不安全协议', () => {
  assert.deepEqual(parseAppUpdateMirrorUrls(undefined), ['https://gh-proxy.org/']);
  assert.deepEqual(parseAppUpdateMirrorUrls('   '), ['https://gh-proxy.org/']);
  assert.deepEqual(parseAppUpdateMirrorUrls('none'), []);
  assert.deepEqual(parseAppUpdateMirrorUrls('DIRECT'), []);
  assert.deepEqual(
    parseAppUpdateMirrorUrls('https://m1.example.com, http://bad.example.com, https://m1.example.com/, https://m2.example.com/gh'),
    ['https://m1.example.com/', 'https://m2.example.com/gh/']
  );
});

test('fetchGithubAppReleases 支持短 TTL 缓存、ETag/304 条件请求与异常 stale 降级', async () => {
  resetAppUpdateReleaseCaches();
  let nowValue = 1_000_000;
  const requests = [];
  const sampleReleases = [{ tag_name: 'v1.3.29', draft: false, assets: [] }];

  const httpGet = async (url, config) => {
    requests.push({ url, ifNoneMatch: config.headers?.['If-None-Match'] || '' });
    if (requests.length === 1) {
      return { status: 200, headers: { etag: '"rel-etag-1"' }, data: sampleReleases };
    }
    if (requests.length === 2) {
      return { status: 304, headers: {}, data: '' };
    }
    throw new Error('GitHub API temporary timeout');
  };

  // 1. 首次拉取命中 200
  const first = await fetchGithubAppReleases({
    repo: 'iamyancong/yuyan',
    cacheTtlMs: 60_000,
    httpGet,
    now: () => nowValue,
  });
  assert.equal(first.length, 1);
  assert.equal(requests.length, 1);

  // 2. TTL 内直接返回内存缓存，不发请求
  nowValue += 30_000;
  const second = await fetchGithubAppReleases({
    repo: 'iamyancong/yuyan',
    cacheTtlMs: 60_000,
    httpGet,
    now: () => nowValue,
  });
  assert.equal(second.length, 1);
  assert.equal(requests.length, 1);

  // 3. TTL 过期后携带 If-None-Match 命中 304
  nowValue += 40_000;
  const third = await fetchGithubAppReleases({
    repo: 'iamyancong/yuyan',
    cacheTtlMs: 60_000,
    httpGet,
    now: () => nowValue,
  });
  assert.equal(third.length, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].ifNoneMatch, '"rel-etag-1"');

  // 4. forceRefresh 遇到异常时降级返回历史有效缓存，不雪崩
  const fourth = await fetchGithubAppReleases({
    repo: 'iamyancong/yuyan',
    forceRefresh: true,
    httpGet,
    now: () => nowValue,
  });
  assert.equal(fourth.length, 1);
  assert.equal(requests.length, 3);
  resetAppUpdateReleaseCaches();
});

test('fetchGithubUpdaterManifest 优先经加速镜像读取（不带 Token），失败后回退 GitHub API', async () => {
  resetAppUpdateReleaseCaches();
  const calls = [];
  const manifest = {
    version: '1.3.29',
    platforms: {
      'darwin-aarch64': {
        url: 'https://github.com/iamyancong/yuyan/releases/download/v1.3.29/yuyan_1.3.29_darwin-aarch64.app.tar.gz',
        signature: 'sig-abc',
      },
    },
  };
  const release = {
    tag_name: 'v1.3.29',
    assets: [
      {
        id: 9001,
        name: 'latest.json',
        browser_download_url: 'https://github.com/iamyancong/yuyan/releases/download/v1.3.29/latest.json',
      },
    ],
  };

  const result = await fetchGithubUpdaterManifest(release, {
    repo: 'iamyancong/yuyan',
    mirrorPrefixes: ['https://gh-proxy.org/'],
    httpGet: async (url, config) => {
      calls.push({ url, auth: config.headers?.Authorization || '' });
      if (url.startsWith('https://gh-proxy.org/')) {
        throw new Error('mirror timeout');
      }
      return { status: 200, data: JSON.stringify(manifest) };
    },
  });

  assert.equal(result.version, '1.3.29');
  assert.equal(calls.length, 2);
  assert.equal(
    calls[0].url,
    'https://gh-proxy.org/https://github.com/iamyancong/yuyan/releases/download/v1.3.29/latest.json'
  );
  assert.equal(calls[0].auth, '');
  assert.equal(calls[1].url, 'https://api.github.com/repos/iamyancong/yuyan/releases/assets/9001');
  resetAppUpdateReleaseCaches();
});

test('preloadLatestAppUpdateAssets 优先预热 P0 签名 Updater 资产，再预热 P1 首次安装包', async () => {
  const order = [];
  const fakeRelease = {
    tag_name: 'v1.3.29',
    draft: false,
    assets: [
      { id: 11, name: 'yuyan_1.3.29_darwin-aarch64.dmg', size: 2_000_000, digest: 'sha256:' + '1'.repeat(64) },
      { id: 12, name: 'yuyan_1.3.29_darwin-aarch64.app.tar.gz', size: 2_000_000, digest: 'sha256:' + '2'.repeat(64) },
      { id: 13, name: 'yuyan_1.3.29_windows-x86_64-installer.exe', size: 2_000_000, digest: 'sha256:' + '3'.repeat(64) },
      { id: 14, name: 'yuyan_1.3.29_windows-x86_64-setup.exe', size: 2_000_000, digest: 'sha256:' + '3'.repeat(64) },
    ],
  };

  let prunedKeepIds = [];
  const fakeCacheManager = {
    ensureCached: async (asset) => {
      order.push(asset.filename);
      return { status: 'ready', filename: asset.filename, upstreamSource: 'cache' };
    },
    waitForAsset: async (asset) => ({ status: 'ready', filename: asset.filename }),
    pruneCache: async (ids) => {
      prunedKeepIds = Array.from(ids);
    },
  };

  await preloadLatestAppUpdateAssets({
    cacheManager: fakeCacheManager,
    concurrency: 1,
    fetchReleases: async () => [fakeRelease],
    fetchUpdater: async (_release, platform, arch) => {
      if (platform === 'darwin' && arch === 'aarch64') {
        return { asset: fakeRelease.assets[1], signature: 'sig-mac' };
      }
      if (platform === 'windows' && arch === 'x86_64') {
        return { asset: fakeRelease.assets[3], signature: 'sig-win' };
      }
      return null;
    },
  });

  // P0 (app.tar.gz + setup.exe) 必须在 P1 (dmg + installer.exe) 之前开始
  assert.deepEqual(order.slice(0, 2), [
    'yuyan_1.3.29_darwin-aarch64.app.tar.gz',
    'yuyan_1.3.29_windows-x86_64-setup.exe',
  ]);
  assert.deepEqual(order.slice(2), [
    'yuyan_1.3.29_darwin-aarch64.dmg',
    'yuyan_1.3.29_windows-x86_64-installer.exe',
  ]);
  assert.deepEqual(prunedKeepIds.sort(), ['11', '12', '13', '14']);
});
