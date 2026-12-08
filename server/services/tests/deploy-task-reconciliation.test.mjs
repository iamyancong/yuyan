import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { after } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { recoverCentralOperationRead } from '../../utils/central-read-recovery.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-task-reconciliation-'));
process.env.DEPLOY_DATA_DIR = root;
process.env.DEPLOY_DB_PATH = path.join(root, 'deploy.sqlite');
process.env.DEPLOY_SECRET_KEY = 'task-reconciliation-test';
const store = await import('../deploy-store.mjs');
const { getDeployTaskReconciliation } = await import('../deploy-task-reconciliation.mjs');
const { acquireTargetLease } = await import('../central-deploy-guard.mjs');
const { isDeployWorkspaceAdmin, runRequestContext, SHARED_DEPLOY_WORKSPACE_ID, useSharedDeployWorkspace } = await import('../request-context.mjs');
const context = { accountId: 'a', userId: 'a', teamId: 'team-a', role: 'operator' };
const inTeam = (callback) => runRequestContext(context, callback);
after(async () => {
  store.closeDeployDb();
  await fs.rm(root, { recursive: true, force: true });
});

test('任务成功结果跨重启持久化，对账验证目标及团队隔离', async () => {
  const target = await inTeam(async () => {
    const server = await store.createServer({
      name: 'test',
      host: '127.0.0.1',
      port: 22,
      username: 'test',
      authType: 'password',
      password: 'test',
      defaultBackendRoot: '/tmp',
    });
    return store.createTarget({
      projectId: 1,
      projectName: 'test',
      envName: '测试',
      projectPath: 'team/test',
      repositoryUrl: 'https://git.example/test',
      serverId: server.id,
      deployRoot: '/tmp/test',
      projectType: 'backend',
      artifactPattern: 'target/app.jar',
      serverPort: 18080,
      processMode: 'pid',
    });
  });
  const task = await inTeam(() => store.createPersistentDeployTask({ targetId: target.id, action: 'restart', operator: 'test' }));
  const result = { targetId: target.id, status: 'online', checkedAt: new Date().toISOString() };
  await inTeam(() => store.updatePersistentDeployTask(task.id, { status: 'success', result }));
  store.closeDeployDb();
  const snapshot = await inTeam(() => getDeployTaskReconciliation(target.id, task.id));
  assert.equal(snapshot.running, false);
  assert.deepEqual(snapshot.result, result);
  assert.equal(await inTeam(() => getDeployTaskReconciliation(target.id + 100, task.id)), null);
  assert.equal(await runRequestContext({ ...context, teamId: 'team-b' }, () => getDeployTaskReconciliation(target.id, task.id)), null);

  const interrupted = await inTeam(() => store.createPersistentDeployTask({ targetId: target.id, action: 'deploy' }));
  const queuedTask = await inTeam(() => store.createPersistentDeployTask({ targetId: target.id, action: 'deploy' }));
  await inTeam(() => store.updatePersistentDeployTask(queuedTask.id, { status: 'queued', stage: 'queued', percent: 2 }));

  // 模拟进程异常退出前遗留的 central_target_locks 租约锁
  const releaseStale = await acquireTargetLease(context, target.id);
  const dbBeforeRestart = await store.getDeployDb();
  dbBeforeRestart.prepare('UPDATE central_target_locks SET expires_at = ? WHERE target_id = ?').run(new Date(0).toISOString(), target.id);

  // 模拟服务重启：重新打开数据库会触发 reconcileInterruptedDeployExecutions
  store.closeDeployDb();
  const recovered = await inTeam(() => getDeployTaskReconciliation(target.id, interrupted.id));
  assert.equal(recovered.running, false);
  assert.ok(recovered.error);
  assert.equal(recovered.result, null);

  // 验证 queued 状态任务在重启后同样收口为 interrupted，不残留僵尸排队态
  const recoveredQueued = await inTeam(() => getDeployTaskReconciliation(target.id, queuedTask.id));
  assert.equal(recoveredQueued.running, false);
  assert.ok(recoveredQueued.error);

  // 验证重启后 central_target_locks 已清空，目标可立即重新获取租约而不被锁死 2 小时
  const releaseAfterRestart = await acquireTargetLease(context, target.id);
  assert.equal(typeof releaseAfterRestart, 'function');
  releaseStale();
  releaseAfterRestart();

  // 验证 OOM 扩容成功后持久化的 buildMemoryMb 可被记忆并在普通编辑目标时保留
  const rememberedMb = await inTeam(() => store.updateTargetBuildMemoryMb(target.id, 8192));
  assert.equal(rememberedMb, 8192);
  const reloadedTarget = await inTeam(() => store.getTarget(target.id));
  assert.equal(reloadedTarget.buildMemoryMb, 8192);
});

test('Agent 中央查询恢复网络错误且不重试权限错误', async () => {
  let attempts = 0;
  const result = await recoverCentralOperationRead(
    async () => {
      if (++attempts < 3) throw { code: 'central_unavailable' };
      return { status: 'succeeded' };
    },
    { delays: [1, 1] }
  );
  assert.equal(result.status, 'succeeded');
  assert.equal(attempts, 3);
  await assert.rejects(
    recoverCentralOperationRead(async () => {
      throw Object.assign(new Error('权限不足'), { details: { status: 403 } });
    }),
    /权限不足/
  );
  await assert.rejects(
    recoverCentralOperationRead(
      async () => {
        throw { details: { status: 503 } };
      },
      { delays: [] }
    ),
    { code: 'central_result_unconfirmed' }
  );
});

test('目标和 Nginx 租约定期续期，旧持有者不能删除接替者的租约', async (t) => {
  const { withNginxConfigWriteLock } = await import('../deploy-root-lock.mjs');
  const db = await store.getDeployDb();
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const release = await acquireTargetLease(context, 999);
  const getTargetExpiry = () => db.prepare('SELECT expires_at FROM central_target_locks WHERE target_id = 999').get().expires_at;
  const originalExpiry = getTargetExpiry();
  const serving = Promise.withResolvers();
  const held = Promise.withResolvers();
  const writer = withNginxConfigWriteLock({ host: '192.0.2.4' }, () => {
    held.resolve();
    return serving.promise;
  });
  await held.promise;
  const getNginxExpiry = () => db.prepare('SELECT expires_at FROM nginx_write_locks').get()?.expires_at;
  const originalNginxExpiry = getNginxExpiry();
  try {
    t.mock.timers.tick(20_000);
    assert.ok(getTargetExpiry() > originalExpiry);
    assert.ok(getNginxExpiry() > originalNginxExpiry);
    await assert.rejects(() => acquireTargetLease(context, 999), { code: 'target_locked' });
    db.prepare('UPDATE central_target_locks SET expires_at = ? WHERE target_id = 999').run(new Date(0).toISOString());
    const nextRelease = await acquireTargetLease(context, 999);
    try {
      release();
      assert.ok(getTargetExpiry());
    } finally {
      nextRelease();
    }
  } finally {
    release();
    serving.resolve();
    await writer;
  }
  assert.equal(getNginxExpiry(), undefined);
});

test('后台备份和巡检只为成功占用执行槽的请求返回任务 ID', async () => {
  const { handleRunCentralBackup, handleRunNginxConfigPatrol } = await import('../../controllers/deploy-controller.mjs');
  const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } });
  for (const [handle, expectedCode] of [[handleRunCentralBackup, 'central_backup_running'], [handleRunNginxConfigPatrol, 'nginx_patrol_running']]) {
    const req = { query: { background: '1' }, body: {} };
    const first = response();
    const second = response();
    await Promise.all([handle(req, first), handle(req, second)]);
    assert.equal(first.statusCode, 202);
    assert.match(first.body.data.runId, /^[0-9a-f-]{36}$/);
    assert.equal(second.statusCode, 409);
    assert.equal(second.body.code, expectedCode);
    assert.equal(second.body.data, undefined);
  }
});

test('旧进程恢复后拒绝新的 SSH 写入，并关闭失效租约下正在执行的通道', async (t) => {
  const { execSsh } = await import('../ssh-service.mjs');
  const { DEPLOY_LEASE_TTL_MS } = await import('../deploy-lease-heartbeat.mjs');
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const controller = new AbortController();
  const oldLease = await acquireTargetLease(context, 1002, { onLost: (error) => controller.abort(error) });
  const channel = new EventEmitter();
  channel.stderr = new EventEmitter();
  let issued = 0;
  let closed = false;
  channel.close = () => { closed = true; };
  const conn = { exec(_command, callback) { issued += 1; callback(null, channel); } };
  const inFlight = oldLease.run(() => execSsh(conn, 'true'));
  const stopped = assert.rejects(inFlight, { code: 'deploy_lease_lost' });
  t.mock.timers.setTime(Date.now() + DEPLOY_LEASE_TTL_MS + 1);
  const replacement = await acquireTargetLease(context, 1002);
  try {
    assert.throws(() => oldLease.run(() => execSsh(conn, 'true')), { code: 'deploy_lease_lost' });
    await stopped;
    assert.equal(issued, 1);
    assert.equal(closed, true);
    assert.equal(controller.signal.reason.code, 'deploy_lease_lost');
  } finally {
    oldLease();
    replacement();
  }
});

test('只有真正的共享工作区管理员能使用管理员停止权限', () => {
  const roles = [
    { teamId: 'account-personal', role: 'admin', expected: false },
    { teamId: SHARED_DEPLOY_WORKSPACE_ID, role: 'operator', expected: false },
    { teamId: SHARED_DEPLOY_WORKSPACE_ID, role: 'admin', expected: true },
  ];
  for (const { expected, ...identity } of roles) {
    runRequestContext({ ...context, ...identity }, () => {
      useSharedDeployWorkspace({}, {}, () => assert.equal(isDeployWorkspaceAdmin(), expected));
    });
  }
});

test('工作区管理员代停时使用工作区管理员原因', async () => {
  const { handleStopDeployTarget, scheduleBackgroundTargetTask } = await import('../../controllers/deploy-controller.mjs');
  const [target] = await inTeam(() => store.listTargets());
  const { task, promise } = await inTeam(() => scheduleBackgroundTargetTask({
    targetId: target.id,
    action: 'deploy',
    runner: async (signal) => {
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return { status: 'stopped', message: signal.reason.message };
    },
  }));
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json() { return this; } };
  await runRequestContext({ ...context, userId: 'workspace-admin', role: 'admin' }, () =>
    handleStopDeployTarget({ params: { id: target.id }, body: { taskId: task.persistentId } }, res));
  assert.equal(res.statusCode, 200);
  assert.equal((await promise).message, '工作区管理员已停止发布任务');
});

test('中央响应体中断时按读取异常恢复，不把空响应作为执行失败', async () => {
  let attempts = 0;
  const result = await recoverCentralOperationRead(async () => (++attempts === 1 ? null : { status: 'succeeded' }), { delays: [1] });
  assert.equal(result.status, 'succeeded');
  assert.equal(attempts, 2);
});
