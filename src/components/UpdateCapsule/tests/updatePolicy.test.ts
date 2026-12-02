import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INSTALL_REVALIDATION_FRESH_MS,
  buildPublicFallbackDownloadUrl,
  formatCapsuleProgressLabel,
  formatTransferSpeed,
  formatVersion,
  parseInstallErrorKind,
  shouldShowUpdateCapsule,
  shouldSkipInstallRevalidation,
} from '../updatePolicy.ts';

test('formatVersion 统一补齐单个 v 前缀且不重复拼接', () => {
  assert.equal(formatVersion('1.3.29'), 'v1.3.29');
  assert.equal(formatVersion('v1.3.29'), 'v1.3.29');
  assert.equal(formatVersion(''), '');
});

test('formatTransferSpeed 正确格式化 KB/s 与 MB/s 传输速率', () => {
  assert.equal(formatTransferSpeed(0), '');
  assert.equal(formatTransferSpeed(-100), '');
  assert.equal(formatTransferSpeed(512), '1 KB/s');
  assert.equal(formatTransferSpeed(320 * 1024), '320 KB/s');
  assert.equal(formatTransferSpeed(2.5 * 1024 * 1024), '2.5 MB/s');
});

test('buildPublicFallbackDownloadUrl 生成受信任的官方公开仓库直链并拦截非法路径', () => {
  assert.equal(
    buildPublicFallbackDownloadUrl('1.3.29', 'yuyan_1.3.29_darwin-aarch64.app.tar.gz'),
    'https://github.com/iamyancong/yuyan/releases/download/v1.3.29/yuyan_1.3.29_darwin-aarch64.app.tar.gz'
  );
  assert.equal(
    buildPublicFallbackDownloadUrl('v1.3.29', 'yuyan_1.3.29_windows-x86_64-setup.exe'),
    'https://github.com/iamyancong/yuyan/releases/download/v1.3.29/yuyan_1.3.29_windows-x86_64-setup.exe'
  );
  assert.equal(buildPublicFallbackDownloadUrl('1.3.29', '../evil.exe'), '');
  assert.equal(buildPublicFallbackDownloadUrl('', 'yuyan.exe'), '');
});

test('shouldShowUpdateCapsule 区分自动静默与手动可见进度胶囊策略', () => {
  // 自动模式下 preparing/downloading/error 保持隐藏
  assert.equal(shouldShowUpdateCapsule(false, false, 'preparing'), false);
  assert.equal(shouldShowUpdateCapsule(false, false, 'downloading'), false);
  assert.equal(shouldShowUpdateCapsule(false, false, 'error'), false);

  // 自动模式下载验签完成后始终显示安装胶囊
  assert.equal(shouldShowUpdateCapsule(true, false, 'completed'), true);

  // 手动检查模式下实时展示准备、下载与失败重试胶囊
  assert.equal(shouldShowUpdateCapsule(false, true, 'preparing'), true);
  assert.equal(shouldShowUpdateCapsule(false, true, 'downloading'), true);
  assert.equal(shouldShowUpdateCapsule(false, true, 'error'), true);
  assert.equal(shouldShowUpdateCapsule(false, true, 'idle'), false);
});

test('shouldSkipInstallRevalidation 在 30 分钟新鲜度窗口内免联网复核', () => {
  const now = 10_000_000;
  assert.equal(shouldSkipInstallRevalidation(0, now), false);
  assert.equal(shouldSkipInstallRevalidation(now - 5 * 60 * 1000, now), true);
  assert.equal(shouldSkipInstallRevalidation(now - INSTALL_REVALIDATION_FRESH_MS, now), true);
  assert.equal(shouldSkipInstallRevalidation(now - INSTALL_REVALIDATION_FRESH_MS - 1, now), false);
  assert.equal(shouldSkipInstallRevalidation(now + 1000, now), false);
});

test('parseInstallErrorKind 精准区分撤回、已有更新版与普通安装失败', () => {
  assert.deepEqual(parseInstallErrorKind('UPDATE_REVOKED:该版本已撤回'), {
    kind: 'revoked',
    message: '该版本已撤回',
  });
  assert.deepEqual(parseInstallErrorKind('UPDATE_SUPERSEDED:检测到 1.3.30'), {
    kind: 'superseded',
    message: '检测到 1.3.30',
  });
  assert.deepEqual(parseInstallErrorKind('文件占用导致覆盖失败'), {
    kind: 'failed',
    message: '文件占用导致覆盖失败',
  });
});

test('formatCapsuleProgressLabel 正确生成准备/下载/就绪胶囊文案', () => {
  assert.equal(
    formatCapsuleProgressLabel('completed', '1.3.29', 100, 0, 'fallback'),
    'v1.3.29 已就绪，点击安装'
  );
  assert.equal(
    formatCapsuleProgressLabel('preparing', '1.3.29', 42, 4 * 1024 * 1024, 'fallback'),
    '准备 v1.3.29 · 42% · 4.0 MB/s'
  );
  assert.equal(
    formatCapsuleProgressLabel('downloading', '1.3.29', 0, 0, 'fallback'),
    '正在下载 v1.3.29...'
  );
});
