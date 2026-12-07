import assert from 'node:assert/strict';
import test from 'node:test';
import {
  areRuntimeSnapshotsEqual,
  buildSeedBranchFromTarget,
  buildSeedProjectFromTarget,
  isServerListFresh,
  SERVER_LIST_FRESH_TTL_MS,
  shouldAcceptTargetFormEcho,
} from '../targetEditModalPolicy.ts';

test('isServerListFresh：按数量与 TTL 窗口判断服务器缓存是否可直接复用', () => {
  const now = 1_700_000_000_000;
  assert.equal(isServerListFresh(0, now - 1000, now), false);
  assert.equal(isServerListFresh(3, 0, now), false);
  assert.equal(isServerListFresh(3, now - (SERVER_LIST_FRESH_TTL_MS - 1), now), true);
  assert.equal(isServerListFresh(3, now - SERVER_LIST_FRESH_TTL_MS, now), false);
});

test('buildSeedProjectFromTarget 与 buildSeedBranchFromTarget：秒开编辑时从目标行构造轻量种子对象', () => {
  assert.equal(buildSeedProjectFromTarget(null), null);
  assert.equal(buildSeedProjectFromTarget({ projectId: 0 } as any), null);

  const opsSeed = buildSeedProjectFromTarget({
    projectId: 88,
    projectName: 'rbc-filing',
    projectDescription: 'RBC 填报模块',
    projectPath: 'group/rbc-filing',
    repositoryUrl: 'http://git.local/group/rbc-filing.git',
    defaultBranch: 'dev',
    projectSource: 'ops',
  });
  assert.ok(opsSeed);
  assert.equal(opsSeed.id, 88);
  assert.equal(opsSeed.name, 'rbc-filing');
  assert.equal(opsSeed.path_with_namespace, 'group/rbc-filing');
  assert.equal(opsSeed.http_url_to_repo, 'http://git.local/group/rbc-filing.git');
  assert.deepEqual(opsSeed.topics, ['yuyan-ops']);

  assert.equal(buildSeedBranchFromTarget('  '), null);
  assert.deepEqual(buildSeedBranchFromTarget(' dev-guoshou '), { name: 'dev-guoshou', default: false });
});

test('areRuntimeSnapshotsEqual：空闲空字典与无变化快照跳过响应式写入，状态变化时准确感知', () => {
  assert.equal(areRuntimeSnapshotsEqual({}, {}), true);

  const runningA: any = {
    1: {
      taskId: 't-1',
      targetId: 1,
      running: true,
      action: 'deploy',
      operator: 'alice',
      startedAt: '2026-01-01T00:00:00Z',
      currentStage: 'build',
      queued: false,
      queuePosition: 0,
      events: [{ type: 'stage', stage: 'build', percent: 48, message: '构建中' }],
    },
  };
  const runningAClone: any = {
    1: {
      ...runningA[1],
      events: [{ type: 'stage', stage: 'build', percent: 48, message: '构建中' }],
    },
  };
  const runningB: any = {
    1: {
      ...runningA[1],
      currentStage: 'upload',
      events: [{ type: 'stage', stage: 'upload', percent: 66, message: '上传产物' }],
    },
  };

  assert.equal(areRuntimeSnapshotsEqual(runningA, runningAClone), true);
  assert.equal(areRuntimeSnapshotsEqual(runningA, runningB), false);
  assert.equal(areRuntimeSnapshotsEqual(runningA, {}), false);
});

test('shouldAcceptTargetFormEcho：隐藏预热、初始化填充与程序化同步期间必须屏蔽 Formily 回流，仅在开窗可交互态放行', () => {
  // 隐藏预热态（forceRender=true, open=false）：严禁回写默认表单值
  assert.equal(
    shouldAcceptTargetFormEcho({ modalOpen: false, initializing: false, suppressDepth: 0 }),
    false
  );
  // 首次点击编辑或切换目标初始化期间：屏蔽 display='none' 或初始挂载触发的回流
  assert.equal(
    shouldAcceptTargetFormEcho({ modalOpen: true, initializing: true, suppressDepth: 0 }),
    false
  );
  // 程序化同步 Formily（setFieldState / setValues）期间：支持嵌套计数抑制
  assert.equal(
    shouldAcceptTargetFormEcho({ modalOpen: true, initializing: false, suppressDepth: 1 }),
    false
  );
  assert.equal(
    shouldAcceptTargetFormEcho({ modalOpen: true, initializing: false, suppressDepth: 2 }),
    false
  );
  // 弹窗打开、初始化完成且无程序化同步抑制：正常接收用户输入
  assert.equal(
    shouldAcceptTargetFormEcho({ modalOpen: true, initializing: false, suppressDepth: 0 }),
    true
  );
});
