import assert from 'node:assert/strict';
import test from 'node:test';
import { ref } from 'vue';
import { hasAnyVisibleOverlay } from '../constant.ts';
import { OVERLAY_PREFETCH_DELAYS, scheduleAfterFirstPaint } from '../overlayPrefetchPolicy.ts';

test('hasAnyVisibleOverlay: 空状态与全关闭时返回 false', () => {
  assert.equal(hasAnyVisibleOverlay(null), false);
  assert.equal(hasAnyVisibleOverlay(undefined), false);
  assert.equal(hasAnyVisibleOverlay({}), false);
  assert.equal(
    hasAnyVisibleOverlay({
      serverState: { serverModalOpen: false, runtimeDrawerOpen: false, fsDrawerOpen: false },
      targetState: { targetModalOpen: false, nginxTargetId: null },
    }),
    false
  );
});

test('hasAnyVisibleOverlay: 仅打开服务器远程目录浏览 fsDrawerOpen 时正确返回 true', () => {
  // 模拟仅点击“浏览目录”触发 fsDrawerOpen (原生 boolean 与 Ref)
  const plainState = {
    serverState: { fsDrawerOpen: true },
  };
  assert.equal(hasAnyVisibleOverlay(plainState), true);

  const refState = {
    serverState: {
      serverModalOpen: ref(false),
      runtimeDrawerOpen: ref(false),
      fsDrawerOpen: ref(true),
    },
  };
  assert.equal(hasAnyVisibleOverlay(refState), true);
});

test('hasAnyVisibleOverlay: 其他弹层或抽屉独立激活时均能正确判定', () => {
  assert.equal(hasAnyVisibleOverlay({ serverState: { serverModalOpen: true } }), true);
  assert.equal(hasAnyVisibleOverlay({ serverState: { runtimeDrawerOpen: true } }), true);
  assert.equal(hasAnyVisibleOverlay({ serverState: { centralBackupDrawerOpen: true } }), true);
  assert.equal(hasAnyVisibleOverlay({ targetState: { targetModalOpen: true } }), true);
  assert.equal(hasAnyVisibleOverlay({ targetState: { nginxTargetId: 101 } }), true);
  assert.equal(hasAnyVisibleOverlay({ targetState: { serviceLogOpen: true } }), true);
  assert.equal(hasAnyVisibleOverlay({ targetState: { javaManagerOpen: true } }), true);
  assert.equal(hasAnyVisibleOverlay({ targetState: { environmentManagerOpen: true } }), true);
  assert.equal(hasAnyVisibleOverlay({ recordState: { recordLogOpen: true } }), true);
  assert.equal(hasAnyVisibleOverlay({ progressState: { publishConfirmOpen: true } }), true);
  assert.equal(hasAnyVisibleOverlay({ progressState: { rollbackProgressOpen: true } }), true);
  assert.equal(hasAnyVisibleOverlay({ progressState: { rollbackConfirmOpen: true } }), true);
  assert.equal(hasAnyVisibleOverlay({ openApiState: { drawerOpen: true } }), true);
});

test('OVERLAY_PREFETCH_DELAYS: 编辑弹窗优先于通用弹层与重型抽屉分阶段错峰预热', () => {
  assert.ok(OVERLAY_PREFETCH_DELAYS.targetModalMs < OVERLAY_PREFETCH_DELAYS.commonOverlaysMs);
  assert.ok(OVERLAY_PREFETCH_DELAYS.commonOverlaysMs < OVERLAY_PREFETCH_DELAYS.heavyDrawersMs);
});

test('scheduleAfterFirstPaint: 支持正常触发与卸载前取消', async () => {
  let called = 0;
  const cancelled = scheduleAfterFirstPaint(() => {
    called += 1;
  }, 20);
  cancelled.cancel();

  let executed = 0;
  scheduleAfterFirstPaint(() => {
    executed += 1;
  }, 10);

  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(called, 0, '取消后的预热任务不应执行');
  assert.equal(executed, 1, '未取消的预热任务应正常执行一次');
});
