/**
 * 回归：发布目标列表切换「服务器 / 实例」等本地筛选后，新可见行必须重新确认运行态。
 * 此前下拉切换只做 0ms 本地过滤（targets.value = 子集），不会请求运行态，
 * 新行不在 confirmedRuntimeTargetIds 中，永远显示「待确认」且发布按钮被禁用。
 */
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { nextTick, ref } from 'vue';
import test from 'node:test';
import type { DeployTarget } from '@/api/deploy';

register('./support/runtimeHarnessLoader.mjs', import.meta.url);
/** hook 在组件外调用，Vue 会对 onMounted 等生命周期告警，与本测试无关。 */
const originalWarn = console.warn;
console.warn = (...args: unknown[]) => {
  if (String(args[0]).includes('no active component instance')) return;
  originalWarn(...args);
};
(globalThis as any).window = globalThis;
(globalThis as any).document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };

const { useTargetRuntime } = await import('../useTargetRuntime.ts');
const { filterDeployTargets } = await import('../targetFilterPolicy.ts');
const { control } = await import('./support/deployApiStub.ts');

const makeTarget = (id: number, serverId: number, extra: Partial<DeployTarget> = {}) =>
  ({ id, serverId, projectType: 'frontend', projectName: `app-${id}`, projectPath: `g/app-${id}`, projectDescription: '', defaultBranch: 'main', nginxInstanceId: serverId * 10, ...extra }) as unknown as DeployTarget;

const ALL = [makeTarget(1, 1), makeTarget(2, 1), makeTarget(3, 2), makeTarget(4, 2), makeTarget(5, 3)];
const byServer = (serverId: number) => filterDeployTargets(ALL, { serverId });
const ids = (set: ReadonlySet<number>) => [...set].sort((a, b) => a - b);

/** 让 Vue 调度器与已完成的 Promise 全部落定。 */
const settle = async () => {
  for (let i = 0; i < 6; i += 1) {
    await nextTick();
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const running = (targetId: number) => ({ targetId, running: true, action: 'deploy', operator: 'u', startedAt: '', currentStage: 'build' });

/** 创建运行态 hook，并像进入页面后首次加载列表那样确认初始可见行。 */
async function setup(initial: DeployTarget[], t: { after: (fn: () => void) => void }) {
  control.batchCalls.length = 0;
  control.handler = async () => ({ items: [] });
  const targets = ref<DeployTarget[]>(initial);
  const runtime = useTargetRuntime(targets);
  runtime.startTargetRuntimePolling();
  await runtime.refreshTargetRuntimeSnapshots(initial);
  await settle();
  t.after(() => runtime.stopTargetRuntimePolling());
  return { targets, runtime };
}

/** 模拟 axios：收到 abort 即 reject，且请求只在被手动 release 后才返回。 */
function deferredBatch() {
  const pending: Array<{ resolve: (items: any[]) => void; reject: (e: unknown) => void }> = [];
  control.handler = (call) => new Promise((resolve, reject) => {
    pending.push({ resolve: (items) => resolve({ items }), reject });
    call.signal?.addEventListener('abort', () => reject(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' })));
  });
  return pending;
}

test('首次进入：初始可见行完成确认', async (t) => {
  const { runtime } = await setup(byServer(1), t);
  assert.deepEqual(ids(runtime.confirmedRuntimeTargetIds.value), [1, 2]);
  assert.equal(control.batchCalls.length, 1);
});

test('切换服务器后新可见行重新请求并确认，不再停留在「待确认」', async (t) => {
  const { targets, runtime } = await setup(byServer(1), t);
  control.handler = async () => ({ items: [running(3)] });
  targets.value = byServer(2);
  await settle();
  assert.equal(control.batchCalls.length, 2, '切换服务器必须触发一次运行态请求');
  assert.deepEqual(ids(runtime.confirmedRuntimeTargetIds.value), [3, 4]);
  assert.deepEqual(Object.keys(runtime.targetRuntimeSnapshots.value), ['3']);
});

test('切换实例（同一服务器的子集变化）同样重新确认', async (t) => {
  const { targets, runtime } = await setup(byServer(1), t);
  targets.value = ALL; // 清空服务器筛选 → 全部行
  await settle();
  assert.deepEqual(ids(runtime.confirmedRuntimeTargetIds.value), [1, 2, 3, 4, 5]);
  assert.equal(control.batchCalls.length, 2);
});

test('切回原来的服务器：重新确认，且不残留另一台服务器的运行态', async (t) => {
  const { targets, runtime } = await setup(byServer(1), t);
  control.handler = async () => ({ items: [running(3)] });
  targets.value = byServer(2);
  await settle();
  control.handler = async () => ({ items: [running(1)] });
  targets.value = byServer(1);
  await settle();
  assert.deepEqual(ids(runtime.confirmedRuntimeTargetIds.value), [1, 2]);
  assert.deepEqual(Object.keys(runtime.targetRuntimeSnapshots.value), ['1']);
  assert.equal(control.batchCalls.length, 3);
});

test('快速连续切换 A→B→C：只确认最终可见行，B 的在途请求被取消', async (t) => {
  const { targets, runtime } = await setup(byServer(1), t);
  deferredBatch(); // B 的请求挂起，直到被取消
  targets.value = byServer(2);
  await settle();
  const requestForB = control.batchCalls[control.batchCalls.length - 1];
  control.handler = async () => ({ items: [running(5)] });
  targets.value = byServer(3);
  await settle();
  assert.equal(requestForB.signal?.aborted, true, '切走后 B 的在途请求应被取消');
  assert.deepEqual(ids(runtime.confirmedRuntimeTargetIds.value), [5]);
  assert.deepEqual(Object.keys(runtime.targetRuntimeSnapshots.value), ['5']);
});

test('旧请求晚到（未响应 abort）不会覆盖新结果', async (t) => {
  const { targets, runtime } = await setup(byServer(1), t);
  let releaseOld: (items: any[]) => void = () => {};
  control.handler = () => new Promise((resolve) => { releaseOld = (items) => resolve({ items }); });
  targets.value = byServer(2);
  await settle();
  control.handler = async () => ({ items: [running(4)] });
  targets.value = byServer(3);
  await settle();
  releaseOld([running(3), running(4)]); // server 2 的旧响应此时才到
  await settle();
  assert.deepEqual(ids(runtime.confirmedRuntimeTargetIds.value), [5]);
  assert.deepEqual(runtime.targetRuntimeSnapshots.value, {}, 'server 3 无运行任务，不能残留旧响应里的 3/4');
});

test('筛选结果为空：不请求，不抛错；再切回有数据的服务器会重新确认', async (t) => {
  const { targets, runtime } = await setup(byServer(1), t);
  const before = control.batchCalls.length;
  targets.value = filterDeployTargets(ALL, { serverId: 99 });
  await settle();
  assert.equal(control.batchCalls.length, before, '空结果无可确认行，不应发请求');
  targets.value = byServer(1);
  await settle();
  assert.deepEqual(ids(runtime.confirmedRuntimeTargetIds.value), [1, 2]);
});

test('可见集合未变（仅排序不同或重复赋值）不重复请求', async (t) => {
  const { targets } = await setup(byServer(1), t);
  const before = control.batchCalls.length;
  targets.value = [...byServer(1)].reverse();
  await settle();
  targets.value = byServer(1);
  await settle();
  assert.equal(control.batchCalls.length, before);
});

test('已由 refreshTargetList 主动请求的同一批目标，不会被 watcher 重复请求', async (t) => {
  const { targets, runtime } = await setup(byServer(1), t);
  const before = control.batchCalls.length;
  const next = byServer(2);
  targets.value = next;
  void runtime.refreshTargetRuntimeSnapshots(next); // 与 refreshTargetList 的写法一致
  await settle();
  assert.equal(control.batchCalls.length, before + 1);
});

test('页面已停用（离开 tab）时切换筛选不发请求', async (t) => {
  const { targets, runtime } = await setup(byServer(1), t);
  runtime.stopTargetRuntimePolling();
  const before = control.batchCalls.length;
  targets.value = byServer(2);
  await settle();
  assert.equal(control.batchCalls.length, before);
});
