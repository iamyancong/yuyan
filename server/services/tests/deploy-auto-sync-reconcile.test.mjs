import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * 在独立子进程中执行重启对账测试脚本（每个子进程即一次独立服务进程/模块实例，共享同一 SQLite 文件）。
 * @param {string} root - 临时数据目录
 * @param {string} source - ESM 脚本源码
 * @param {Record<string, string>} [extraEnv={}] - 额外环境变量
 * @returns {any} 脚本最后一行输出的 JSON 结果
 */
function runSubprocessScript(root, source, extraEnv = {}) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DEPLOY_DATA_DIR: root,
      DEPLOY_DB_PATH: path.join(root, 'deploy.sqlite'),
      DEPLOY_SECRET_KEY: 'test-secret-auto-sync-reconcile',
      YUYAN_ALLOW_TEST_HOOKS: '1',
      ...extraEnv,
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const lastLine = result.stdout.trim().split('\n').filter(Boolean).at(-1);
  return lastLine ? JSON.parse(lastLine) : null;
}

/** 测试共享头部：假时钟、SIT/UAT 夹具与记录构造器。 */
const SHARED_SNIPPET = `
  import fs from 'node:fs/promises';
  import path from 'node:path';
  import { DatabaseSync } from 'node:sqlite';
  const store = await import('./server/services/deploy-store.mjs');
  const pStore = await import('./server/services/deploy-pipeline-store.mjs');
  const runStore = await import('./server/services/deploy-auto-sync-store.mjs');
  const resolver = await import('./server/services/deploy-pipeline-resolver.mjs');
  const autoSync = await import('./server/services/deploy-auto-sync-service.mjs');
  const { DeployTargetBusyError } = await import('./server/services/deploy-task-scheduler.mjs');
  const { acquireTargetLease } = await import('./server/services/central-deploy-guard.mjs');
  const { __setTestHooks, __resetTestHooks } = await import('./server/services/test-hooks.mjs');
  const { runRequestContext } = await import('./server/services/request-context.mjs');

  const ctx = { accountId: 'a1', userId: 'u1', deviceId: 'd1', teamId: 'team-reconcile', role: 'admin', client: 'desktop' };

  function createFakeClock(startMs = Date.now()) {
    let nowMs = startMs;
    let seq = 0;
    const timers = new Map();
    const scheduledDelays = [];
    const runtime = {
      now: () => nowMs,
      setTimeout(fn, ms) {
        const id = ++seq;
        const delay = Math.max(0, Number(ms || 0));
        scheduledDelays.push(delay);
        timers.set(id, { id, fn, runAt: nowMs + delay, delay });
        return { id, unref() {} };
      },
      clearTimeout(handle) {
        if (handle?.id) timers.delete(handle.id);
      },
    };
    const advanceBy = async (ms) => {
      const target = nowMs + ms;
      while (true) {
        const ready = [...timers.values()]
          .filter((t) => t.runAt <= target)
          .sort((a, b) => a.runAt - b.runAt || a.id - b.id);
        if (!ready.length) break;
        const next = ready[0];
        timers.delete(next.id);
        nowMs = next.runAt;
        next.fn();
        await autoSync.__waitForAutoSyncIdleForTests();
      }
      nowMs = target;
    };
    return {
      runtime,
      now: () => nowMs,
      scheduledDelays,
      pendingCount: () => timers.size,
      advanceBy,
    };
  }

  async function seedSitUatFixture({ stageAutoSync = true, stageSyncMode = 'artifactSync', extraMicroCount = 0 } = {}) {
    const sSit = await store.createServer({ name: 'SIT', host: '10.9.0.1', port: 22, username: 'ops', authType: 'password', secret: 'p' });
    const sUat = await store.createServer({ name: 'UAT', host: '10.9.0.2', port: 22, username: 'ops', authType: 'password', secret: 'p' });
    const iSit = await store.createNginxInstance(sSit.id, { name: 'sit-ngx', instanceType: 'external', defaultDeployRoot: '/www/sit', defaultNginxConfPath: '/etc/nginx/sit.conf' });
    const iUat = await store.createNginxInstance(sUat.id, { name: 'uat-ngx', instanceType: 'external', defaultDeployRoot: '/www/uat', defaultNginxConfPath: '/etc/nginx/uat.conf' });

    const tSitMain = await store.createTarget({
      projectId: 100, projectName: 'portal', projectPath: 'fe/portal', repositoryUrl: 'https://git.local/fe/portal.git',
      defaultBranch: 'dev', envName: 'SIT', applicationKind: 'main', serverId: sSit.id, nginxInstanceId: iSit.id,
      deployRoot: '/www/sit/portal', nginxConfPath: '/etc/nginx/sit.conf', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
    });
    const tUatMain = await store.createTarget({
      projectId: 100, projectName: 'portal', projectPath: 'fe/portal', repositoryUrl: 'https://git.local/fe/portal.git',
      defaultBranch: 'uat', envName: 'UAT', applicationKind: 'main', serverId: sUat.id, nginxInstanceId: iUat.id,
      deployRoot: '/www/uat/portal', nginxConfPath: '/etc/nginx/uat.conf', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
    });
    const tSitMicroA = await store.createTarget({
      projectId: 101, projectName: 'micro-a', projectPath: 'fe/micro-a', repositoryUrl: 'https://git.local/fe/micro-a.git',
      defaultBranch: 'dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
      deployRoot: '/www/sit/portal/micro-a', nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
    });
    const tUatMicroA = await store.createTarget({
      projectId: 101, projectName: 'micro-a', projectPath: 'fe/micro-a', repositoryUrl: 'https://git.local/fe/micro-a.git',
      defaultBranch: 'uat', envName: 'UAT', applicationKind: 'micro', serverId: sUat.id, nginxInstanceId: iUat.id,
      deployRoot: '/www/uat/portal/micro-a', nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
    });
    const tSitMicroB = await store.createTarget({
      projectId: 102, projectName: 'micro-b', projectPath: 'fe/micro-b', repositoryUrl: 'https://git.local/fe/micro-b.git',
      defaultBranch: 'dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
      deployRoot: '/www/sit/portal/micro-b', nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
    });
    const tUatMicroB = await store.createTarget({
      projectId: 102, projectName: 'micro-b', projectPath: 'fe/micro-b', repositoryUrl: 'https://git.local/fe/micro-b.git',
      defaultBranch: 'uat', envName: 'UAT', applicationKind: 'micro', serverId: sUat.id, nginxInstanceId: iUat.id,
      deployRoot: '/www/uat/portal/micro-b', nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
    });

    const extraMicros = [];
    for (let i = 0; i < extraMicroCount; i += 1) {
      const idx = i + 1;
      const name = 'micro-x' + idx;
      const sit = await store.createTarget({
        projectId: 200 + idx, projectName: name, projectPath: 'fe/' + name, repositoryUrl: 'https://git.local/fe/' + name + '.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal/' + name, nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
      });
      const uat = await store.createTarget({
        projectId: 200 + idx, projectName: name, projectPath: 'fe/' + name, repositoryUrl: 'https://git.local/fe/' + name + '.git',
        defaultBranch: 'uat', envName: 'UAT', applicationKind: 'micro', serverId: sUat.id, nginxInstanceId: iUat.id,
        deployRoot: '/www/uat/portal/' + name, nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
      });
      extraMicros.push({ sit, uat });
    }

    const pipeline = await pStore.createPipeline({
      name: 'SIT-UAT-自动同步链路',
      stages: [
        { envLabel: 'SIT', serverId: sSit.id, anchorTargetId: tSitMain.id, autoSync: false },
        { envLabel: 'UAT', serverId: sUat.id, anchorTargetId: tUatMain.id, syncMode: stageSyncMode, autoSync: stageAutoSync },
      ],
    });

    return { sSit, sUat, iSit, iUat, tSitMain, tUatMain, tSitMicroA, tUatMicroA, tSitMicroB, tUatMicroB, extraMicros, pipeline };
  }

  async function createRecordWithState(target, { commitSha, action = 'deploy', status = 'success', releaseState = 'effective', operator = 'alice' } = {}) {
    const rec = await store.createRecord({
      targetId: target.id,
      projectId: target.projectId,
      projectName: target.projectName,
      envName: target.envName,
      branch: target.defaultBranch || 'dev',
      action,
      commitSha,
      commitMessage: 'feat: ' + commitSha,
      status,
      operator,
      logs: [{ level: 'info', message: '初始日志', stage: 'validate', timestamp: new Date().toISOString() }],
    });
    const db = await store.getDeployDb();
    if (releaseState !== undefined) {
      db.prepare('UPDATE deploy_records SET release_state = ?, release_state_at = ? WHERE id = ?')
        .run(releaseState || '', releaseState ? new Date().toISOString() : null, rec.id);
    }
    return store.getRecord(rec.id);
  }

  async function setupMockPromotionSsh() {
    const tempDist = path.join(process.env.DEPLOY_DATA_DIR, 'fake-dist-' + Math.random().toString(16).slice(2));
    await fs.mkdir(tempDist, { recursive: true });
    await fs.writeFile(path.join(tempDist, 'index.html'), '<html>ok</html>', 'utf8');
    const mockConn = {
      exec(cmd, cb) {
        const handlers = {};
        const outHandlers = [];
        const stream = {
          on(ev, fn) { if (ev === 'close') handlers.close = fn; if (ev === 'data') outHandlers.push(fn); return stream; },
          stderr: { on() { return stream.stderr; } },
          close() {}, destroy() {},
        };
        cb(null, stream);
        queueMicrotask(() => {
          let stdout = '';
          let code = 0;
          if (cmd.includes('===REAL_ROOT===')) {
            stdout = '===EXISTS===1\\n===REAL_ROOT===\\n/www/uat/portal\\n===ENTRIES===\\n\\n===END_ENTRIES===\\n===MANIFEST===\\n';
          } else if (cmd.includes('__YUYAN_LOCK_ACQUIRED__')) stdout = '__YUYAN_LOCK_ACQUIRED__';
          else if (cmd.includes('__YUYAN_ACCESS__')) stdout = '__YUYAN_ACCESS__=writable';
          else if (cmd.includes('__YUYAN_EXTERNAL_PROBE__')) stdout = 'WRITABLE=0';
          else if (cmd.includes('min_keep') || cmd.includes('SURVIVING')) code = 1;
          if (stdout) outHandlers.forEach((fn) => fn(Buffer.from(stdout)));
          handlers.close?.(code);
        });
      },
      sftp(cb) {
        cb(null, { fastPut(_l, _r, done) { done(null); }, end() {} });
      },
    };
    __setTestHooks({
      withSsh: async (_server, task) => task(mockConn),
      extractRemoteArtifact: async () => ({
        artifactPath: tempDist,
        fileCount: 1,
        archiveBytes: 64,
        realRoot: '/www/sit/portal',
        transferPhases: [],
        transferStartedAt: Date.now(),
        cleanup: async () => {},
      }),
    });
  }
`;

test('场景 1：去抖窗口内重启 → 触发即落库 pending，重启后对账补同步成功、UAT 对齐、操作人文案正确且不级联触发', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-s1-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 进程 1：SIT 发布生效，在 15s 去抖窗口内进程退出（不推进时钟）
  const beforeRestart = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const out = await runRequestContext(ctx, async () => {
      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      autoSync.configureAutoSync({
        scheduleTargetTask: async () => { throw new Error('去抖窗口内不应调度'); },
      });

      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const sitRec = await createRecordWithState(fx.tSitMain, { commitSha: 'sha-s1-v1', operator: '张三' });
      await autoSync.handleReleaseEffective({ record: sitRec, requestContext: ctx });

      // 此时仍在 15s 去抖窗口内（仅前进 5s），验证 DB 已预先写入 pending 行
      await clock.advanceBy(5_000);
      const runs = await runStore.listAutoSyncRuns(fx.pipeline.id);
      return {
        pipelineId: fx.pipeline.id,
        toStageId: fx.pipeline.stages[1].id,
        sitMainId: fx.tSitMain.id,
        uatMainId: fx.tUatMain.id,
        sitRecId: sitRec.id,
        pendingRun: runs[0] || null,
        runsCount: runs.length,
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  assert.equal(beforeRestart.runsCount, 1, '触发后去抖窗口内 DB 必须已有 1 条 pending 行');
  assert.equal(beforeRestart.pendingRun.status, 'pending');
  assert.equal(beforeRestart.pendingRun.triggerKind, '');
  assert.equal(beforeRestart.pendingRun.sourceRecordId, beforeRestart.sitRecId);

  // 进程 2（模拟服务重启）：重新打开 DB 触发启动收口，再执行启动对账并真实执行 promotion runner
  const afterRestart = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const out = await runRequestContext(ctx, async () => {
      await store.getDeployDb();
      const interruptedRun = await runStore.getAutoSyncRun(${beforeRestart.pendingRun.id});

      await setupMockPromotionSsh();
      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);

      const scheduled = [];
      const promises = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          scheduled.push({ targetId: opts.targetId, action: opts.action, operator: opts.body?.operator });
          const emit = { stage() {}, log() {}, result() {}, error() {} };
          const p = opts.runner(new AbortController().signal, emit);
          promises.push(p);
          return {
            task: { persistentId: 'reconcile-' + scheduled.length, queued: false, currentStage: 'validate' },
            promise: p,
          };
        },
      });

      const summary = await autoSync.reconcileAutoSyncOnStartup();
      const runWhileQueued = await runStore.getAutoSyncRun(${beforeRestart.pendingRun.id});

      await clock.advanceBy(15_000);
      await Promise.allSettled(promises);
      await autoSync.__waitForAutoSyncIdleForTests();

      const finalRun = await runStore.getAutoSyncRun(${beforeRestart.pendingRun.id});
      const uatLatest = await store.getLatestSuccessfulRecord(${beforeRestart.uatMainId});
      const sitLogs = (await store.getRecord(${beforeRestart.sitRecId})).logs;
      const matrix = await resolver.buildPipelineMatrix(${beforeRestart.pipelineId});
      const portalRow = matrix.rows.find((r) => r.sourceTarget.id === ${beforeRestart.sitMainId});
      const microARow = matrix.rows.find((r) => r.sourceTarget.id !== ${beforeRestart.sitMainId});

      // 验证对账产生的 UAT promote 记录不会级联触发二次同步
      const countBeforeCascade = scheduled.length;
      await autoSync.handleReleaseEffective({ record: uatLatest, requestContext: ctx });
      await clock.advanceBy(20_000);
      const countAfterCascade = scheduled.length;

      __resetTestHooks();
      autoSync.__resetAutoSyncForTests();
      return {
        interruptedStatus: interruptedRun?.status,
        interruptedPrior: interruptedRun?.priorStatus,
        interruptedCode: interruptedRun?.errorCode,
        summary,
        runWhileQueuedStatus: runWhileQueued?.status,
        runWhileQueuedKind: runWhileQueued?.triggerKind,
        finalStatus: finalRun?.status,
        finalKind: finalRun?.triggerKind,
        scheduled,
        uatAction: uatLatest?.action,
        uatOperator: uatLatest?.operator,
        uatCommit: uatLatest?.commitSha,
        sitAutoSyncMessages: sitLogs.filter((l) => l.stage === 'auto-sync').map((l) => l.message),
        portalRowDiffStatus: portalRow?.diffStatus,
        portalRowAutoSyncLastRun: portalRow?.autoSyncLastRun,
        microARowAutoSyncLastRun: microARow?.autoSyncLastRun,
        stageLastRun: matrix.activeTransition.autoSyncLastRun,
        countBeforeCascade,
        countAfterCascade,
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  assert.equal(afterRestart.interruptedStatus, 'interrupted', '重启收口应先把残留 pending 标为 interrupted');
  assert.equal(afterRestart.interruptedPrior, 'pending', '重启收口应记录 prior_status=pending');
  assert.equal(afterRestart.interruptedCode, 'service_restarted');
  assert.equal(afterRestart.summary.reconciledCount, 1);
  assert.equal(afterRestart.runWhileQueuedStatus, 'pending');
  assert.equal(afterRestart.runWhileQueuedKind, 'reconcile');
  assert.equal(afterRestart.finalStatus, 'success');
  assert.equal(afterRestart.finalKind, 'reconcile');
  assert.equal(afterRestart.scheduled.length, 1);
  assert.equal(afterRestart.scheduled[0].operator, '自动同步（重启补同步）');
  assert.equal(afterRestart.uatAction, 'promote', '补同步下游记录必须仍为 promote');
  assert.equal(afterRestart.uatOperator, '自动同步（重启补同步）');
  assert.equal(afterRestart.uatCommit, 'sha-s1-v1', 'UAT 必须与 SIT 当前版本对齐');
  assert.equal(afterRestart.portalRowDiffStatus, 'aligned');
  assert.equal(afterRestart.portalRowAutoSyncLastRun?.status, 'success');
  assert.equal(afterRestart.portalRowAutoSyncLastRun?.triggerKind, 'reconcile');
  assert.equal(afterRestart.portalRowAutoSyncLastRun?.sourceRecordId, beforeRestart.sitRecId);
  assert.equal(afterRestart.microARowAutoSyncLastRun, null, '无自动同步记录的应用矩阵行 autoSyncLastRun 应为 null');
  assert.equal(afterRestart.stageLastRun?.triggerKind, 'reconcile');
  assert.ok(
    afterRestart.sitAutoSyncMessages.some((m) => m.includes('服务重启后对账') && m.includes('已重新排队自动同步')),
    `SIT 日志应写对账说明：${afterRestart.sitAutoSyncMessages.join(' | ')}`
  );
  assert.equal(afterRestart.countAfterCascade, afterRestart.countBeforeCascade, 'promote 产物不得级联触发自动同步');
});

test('场景 2：v1 同步中、v2 登记 pendingRecheck 后重启 → 重启后仅 v2 补同步成功，v1 保持 interrupted', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-s2-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const beforeRestart = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const out = await runRequestContext(ctx, async () => {
      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      autoSync.configureAutoSync({
        scheduleTargetTask: async () => ({
          task: { persistentId: 'held-v1', queued: false, currentStage: 'upload' },
          promise: new Promise(() => {}), // 保持运行中直到进程退出
        }),
      });

      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const recV1 = await createRecordWithState(fx.tSitMicroA, { commitSha: 's2-v1', operator: '甲' });
      await autoSync.handleReleaseEffective({ record: recV1, requestContext: ctx });
      await clock.advanceBy(15_000); // v1 进入 running

      const recV2 = await createRecordWithState(fx.tSitMicroA, { commitSha: 's2-v2', operator: '乙' });
      await autoSync.handleReleaseEffective({ record: recV2, requestContext: ctx });
      await clock.advanceBy(15_000); // v2 flush 时进入 pendingRecheck，DB 保持 pending

      const runs = await runStore.listAutoSyncRuns(fx.pipeline.id);
      const r1 = runs.find((r) => r.sourceRecordId === recV1.id);
      const r2 = runs.find((r) => r.sourceRecordId === recV2.id);
      return {
        pipelineId: fx.pipeline.id,
        recV1Id: recV1.id,
        recV2Id: recV2.id,
        runV1Id: r1?.id,
        runV2Id: r2?.id,
        runV1Status: r1?.status,
        runV2Status: r2?.status,
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  assert.equal(beforeRestart.runV1Status, 'running');
  assert.equal(beforeRestart.runV2Status, 'pending');

  const afterRestart = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const out = await runRequestContext(ctx, async () => {
      await store.getDeployDb();
      const midV1 = await runStore.getAutoSyncRun(${beforeRestart.runV1Id});
      const midV2 = await runStore.getAutoSyncRun(${beforeRestart.runV2Id});

      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      const dispatched = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          dispatched.push({ targetId: opts.targetId, operator: opts.body?.operator });
          return {
            task: { persistentId: 'ok-' + dispatched.length, queued: false, currentStage: 'validate' },
            promise: Promise.resolve({ id: 8100 + dispatched.length, status: 'success' }),
          };
        },
      });

      const summary = await autoSync.reconcileAutoSyncOnStartup();
      await clock.advanceBy(15_000);

      const finalV1 = await runStore.getAutoSyncRun(${beforeRestart.runV1Id});
      const finalV2 = await runStore.getAutoSyncRun(${beforeRestart.runV2Id});
      autoSync.__resetAutoSyncForTests();
      return {
        midV1: { status: midV1?.status, prior: midV1?.priorStatus },
        midV2: { status: midV2?.status, prior: midV2?.priorStatus },
        summary,
        dispatched,
        finalV1: { status: finalV1?.status, kind: finalV1?.triggerKind },
        finalV2: { status: finalV2?.status, kind: finalV2?.triggerKind },
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  assert.equal(afterRestart.midV1.status, 'interrupted');
  assert.equal(afterRestart.midV1.prior, 'running');
  assert.equal(afterRestart.midV2.status, 'interrupted');
  assert.equal(afterRestart.midV2.prior, 'pending');
  assert.equal(afterRestart.summary.reconciledCount, 1);
  assert.equal(afterRestart.summary.reconciledItems[0].sourceRecordId, beforeRestart.recV2Id);
  assert.equal(afterRestart.dispatched.length, 1);
  assert.equal(afterRestart.dispatched[0].operator, '自动同步（重启补同步）');
  assert.equal(afterRestart.finalV1.status, 'interrupted', '旧版本 v1 应保持 interrupted');
  assert.equal(afterRestart.finalV2.status, 'success', '新版本 v2 必须补同步成功');
  assert.equal(afterRestart.finalV2.kind, 'reconcile');
});

test('场景 3：running 中重启（条件满足重入队 / 已对齐不补）与 retry_wait 中重启恢复执行', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-s3-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const beforeRestart = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const out = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: true });
      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          // micro-a 遇忙进入 retry_wait；portal 与 micro-b 保持 running
          if (opts.targetId === fx.tUatMicroA.id) {
            throw new DeployTargetBusyError(opts.targetId, { action: 'deploy', operator: 'other' });
          }
          return {
            task: { persistentId: 'held-' + opts.targetId, queued: false, currentStage: 'upload' },
            promise: new Promise(() => {}),
          };
        },
      });

      const recMain = await createRecordWithState(fx.tSitMain, { commitSha: 's3-main' });
      const recA = await createRecordWithState(fx.tSitMicroA, { commitSha: 's3-microA' });
      const recB = await createRecordWithState(fx.tSitMicroB, { commitSha: 's3-microB' });
      await autoSync.handleReleaseEffective({ record: recMain, requestContext: ctx });
      await autoSync.handleReleaseEffective({ record: recA, requestContext: ctx });
      await autoSync.handleReleaseEffective({ record: recB, requestContext: ctx });
      await clock.advanceBy(15_000);

      // 模拟 micro-b 在重启前实际已在 UAT 生效对齐（条件不再满足）
      await createRecordWithState(fx.tUatMicroB, { commitSha: 's3-microB', action: 'promote' });

      const runs = await runStore.listAutoSyncRuns(fx.pipeline.id);
      return {
        pipelineId: fx.pipeline.id,
        uatMainId: fx.tUatMain.id,
        uatMicroAId: fx.tUatMicroA.id,
        uatMicroBId: fx.tUatMicroB.id,
        runMain: runs.find((r) => r.sourceRecordId === recMain.id),
        runA: runs.find((r) => r.sourceRecordId === recA.id),
        runB: runs.find((r) => r.sourceRecordId === recB.id),
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  assert.equal(beforeRestart.runMain.status, 'running');
  assert.equal(beforeRestart.runA.status, 'retry_wait');
  assert.equal(beforeRestart.runB.status, 'running');

  const afterRestart = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const out = await runRequestContext(ctx, async () => {
      await store.getDeployDb();
      const midMain = await runStore.getAutoSyncRun(${beforeRestart.runMain.id});
      const midA = await runStore.getAutoSyncRun(${beforeRestart.runA.id});
      const midB = await runStore.getAutoSyncRun(${beforeRestart.runB.id});

      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      const dispatched = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          dispatched.push({ targetId: opts.targetId, operator: opts.body?.operator });
          return {
            task: { persistentId: 's3-ok-' + dispatched.length, queued: false, currentStage: 'validate' },
            promise: Promise.resolve({ id: 8200 + dispatched.length, status: 'success' }),
          };
        },
      });

      const summary = await autoSync.reconcileAutoSyncOnStartup();
      await clock.advanceBy(15_000);

      const finalMain = await runStore.getAutoSyncRun(${beforeRestart.runMain.id});
      const finalA = await runStore.getAutoSyncRun(${beforeRestart.runA.id});
      const finalB = await runStore.getAutoSyncRun(${beforeRestart.runB.id});
      autoSync.__resetAutoSyncForTests();
      return {
        midPriors: [midMain?.priorStatus, midA?.priorStatus, midB?.priorStatus],
        midStatuses: [midMain?.status, midA?.status, midB?.status],
        summary,
        dispatchedTargets: dispatched.map((d) => d.targetId).sort((a, b) => a - b),
        finalMain: { status: finalMain?.status, kind: finalMain?.triggerKind },
        finalA: { status: finalA?.status, kind: finalA?.triggerKind },
        finalB: { status: finalB?.status, kind: finalB?.triggerKind },
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  assert.deepEqual(afterRestart.midStatuses, ['interrupted', 'interrupted', 'interrupted']);
  assert.deepEqual(afterRestart.midPriors, ['running', 'retry_wait', 'running']);
  assert.equal(afterRestart.summary.reconciledCount, 2);
  assert.deepEqual(
    afterRestart.dispatchedTargets,
    [beforeRestart.uatMainId, beforeRestart.uatMicroAId].sort((a, b) => a - b),
    '仅条件仍满足的 portal(原 running) 与 micro-a(原 retry_wait) 应补同步'
  );
  assert.equal(afterRestart.finalMain.status, 'success');
  assert.equal(afterRestart.finalMain.kind, 'reconcile');
  assert.equal(afterRestart.finalA.status, 'success');
  assert.equal(afterRestart.finalA.kind, 'reconcile');
  assert.equal(afterRestart.finalB.status, 'interrupted', '下游已对齐的 micro-b 不应重新入队');
});

test('跳过条件全矩阵：逐一覆盖 16 种跳过场景与 superseded 可补对照', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-skip-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const res = await runRequestContext(ctx, async () => {
      // 13 个额外微应用 + 3 个基础应用 = 16 个源应用，用于单次清晰覆盖所有跳过条件 + 1 个 superseded 可补对照
      const fx = await seedSitUatFixture({ stageAutoSync: true, extraMicroCount: 14 });
      const stageId = fx.pipeline.stages[1].id;
      const app = (idx) => fx.extraMicros[idx];

      // 1. 源已回滚 (action='rollback')
      await createRecordWithState(fx.tSitMain, { commitSha: 'rb-old', action: 'deploy' });
      await createRecordWithState(fx.tSitMain, { commitSha: 'rb-new', action: 'rollback' });

      // 2. 源当前记录是 undoRollback
      await createRecordWithState(fx.tSitMicroA, { commitSha: 'urb-1', action: 'undoRollback' });

      // 3. 源当前记录是 promote
      await createRecordWithState(fx.tSitMicroB, { commitSha: 'prm-1', action: 'promote' });

      // 4. release_state = reload_unknown
      await createRecordWithState(app(0).sit, { commitSha: 'ru-1', action: 'deploy', releaseState: 'reload_unknown' });

      // 5. release_state = '' (未生效)
      await createRecordWithState(app(1).sit, { commitSha: 'empty-rs', action: 'deploy', releaseState: '' });

      // 6. 上次 needs_confirmation
      const recGate = await createRecordWithState(app(2).sit, { commitSha: 'gate-1' });
      await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: app(2).sit.id, sourceRecordId: recGate.id,
        status: 'needs_confirmation', errorCode: 'first_confirmation_required', lastError: '需确认清理范围',
      });

      // 7. 上次 failed（重试耗尽/逻辑失败）
      const recFail = await createRecordWithState(app(3).sit, { commitSha: 'fail-1' });
      await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: app(3).sit.id, sourceRecordId: recFail.id,
        status: 'failed', errorCode: 'sync_failed', lastError: '产物缺失',
      });

      // 8. 上次 stopped (failed + error_code='stopped')
      const recStop = await createRecordWithState(app(4).sit, { commitSha: 'stop-1' });
      await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: app(4).sit.id, sourceRecordId: recStop.id,
        status: 'failed', errorCode: 'stopped', lastError: '任务已停止',
      });

      // 9. rebuildCommit（应用级覆盖模式为 rebuildCommit）
      await pStore.upsertPipelineOverride(fx.pipeline.id, {
        sourceTargetId: app(5).sit.id, toStageId: stageId, syncMode: 'rebuildCommit',
      });
      await createRecordWithState(app(5).sit, { commitSha: 'rb-mode-1' });

      // 10. 应用覆盖 off（边开启）
      await pStore.upsertPipelineOverride(fx.pipeline.id, {
        sourceTargetId: app(6).sit.id, toStageId: stageId, autoSync: 'off',
      });
      await createRecordWithState(app(6).sit, { commitSha: 'ov-off-1' });

      // 11. excluded=true
      await pStore.upsertPipelineOverride(fx.pipeline.id, {
        sourceTargetId: app(7).sit.id, toStageId: stageId, excluded: true,
      });
      await createRecordWithState(app(7).sit, { commitSha: 'exc-1' });

      // 12. 下游映射歧义 (customDeployRoot 与门户冲突 → path_conflict → ambiguous)
      await pStore.upsertPipelineOverride(fx.pipeline.id, {
        sourceTargetId: app(8).sit.id, toStageId: stageId, customDeployRoot: '/www/uat/portal',
      });
      const recAmb = await createRecordWithState(app(8).sit, { commitSha: 'amb-1' });

      // 13. 已对齐（源与下游同 commit）
      await createRecordWithState(app(9).sit, { commitSha: 'aligned-1' });
      await createRecordWithState(app(9).uat, { commitSha: 'aligned-1', action: 'promote' });

      // 14. 上次 success 但下游现在落后（模拟有人手动回滚了 UAT）
      const recSuccBehind = await createRecordWithState(app(10).sit, { commitSha: 'succ-v2' });
      await createRecordWithState(app(10).uat, { commitSha: 'succ-v1', action: 'rollback' });
      await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: app(10).sit.id, sourceRecordId: recSuccBehind.id,
        status: 'success',
      });

      // 15. 上次 skipped(already_aligned) 但下游现在落后
      const recSkipBehind = await createRecordWithState(app(11).sit, { commitSha: 'skip-v2' });
      await createRecordWithState(app(11).uat, { commitSha: 'skip-v1', action: 'rollback' });
      await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: app(11).sit.id, sourceRecordId: recSkipBehind.id,
        status: 'skipped', errorCode: 'already_aligned', lastError: '下游已对齐当前版本',
      });

      // 16. 对照：上次 superseded 且下游落后 → 允许补同步
      const recSupRecover = await createRecordWithState(app(12).sit, { commitSha: 'sup-recover-1' });
      await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: app(12).sit.id, sourceRecordId: recSupRecover.id,
        status: 'superseded', errorCode: 'SOURCE_VERSION_CHANGED',
      });

      // 17. 另外创建一条边关闭且无强制开启的链路 + rebuildCommit 边链路
      const pEdgeOff = await pStore.createPipeline({
        name: '边关闭链路',
        stages: [
          { envLabel: 'SIT', serverId: fx.sSit.id, anchorTargetId: fx.tSitMain.id },
          { envLabel: 'UAT', serverId: fx.sUat.id, anchorTargetId: fx.tUatMain.id, syncMode: 'artifactSync', autoSync: false },
        ],
      });
      const pRebuildEdge = await pStore.createPipeline({
        name: '重建边链路',
        stages: [
          { envLabel: 'SIT', serverId: fx.sSit.id, anchorTargetId: fx.tSitMain.id },
          { envLabel: 'UAT', serverId: fx.sUat.id, anchorTargetId: fx.tUatMain.id, syncMode: 'rebuildCommit', autoSync: true },
        ],
      });
      await createRecordWithState(app(13).sit, { commitSha: 'unused-13' });
      // 在主链路把 app(13) 关闭，避免主链路补同步它
      await pStore.upsertPipelineOverride(fx.pipeline.id, {
        sourceTargetId: app(13).sit.id, toStageId: stageId, autoSync: 'off',
      });

      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      const dispatched = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          dispatched.push({ targetId: opts.targetId, operator: opts.body?.operator });
          return {
            task: { persistentId: 'sk-' + dispatched.length, queued: false, currentStage: 'validate' },
            promise: Promise.resolve({ id: 8300 + dispatched.length, status: 'success' }),
          };
        },
      });

      const summary = await autoSync.reconcileAutoSyncOnStartup();
      await clock.advanceBy(15_000);

      const gateLogs = (await store.getRecord(recGate.id)).logs.map((l) => l.message);
      const succBehindLogs = (await store.getRecord(recSuccBehind.id)).logs.map((l) => l.message);
      const ambLogs = (await store.getRecord(recAmb.id)).logs.map((l) => l.message);
      const supRun = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: app(12).sit.id, sourceRecordId: recSupRecover.id,
      });

      autoSync.__resetAutoSyncForTests();
      return {
        summary,
        dispatched,
        expectedOnlyUatId: app(12).uat.id,
        gateLogs,
        succBehindLogs,
        ambLogs,
        supRunStatus: supRun?.status,
        supRunKind: supRun?.triggerKind,
        extraPipelines: [pEdgeOff.id, pRebuildEdge.id],
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.summary.reconciledCount, 1, '全部 16 种跳过项均不得补同步，仅 superseded 对照项应补同步');
  assert.deepEqual(out.dispatched.map((d) => d.targetId), [out.expectedOnlyUatId]);
  assert.equal(out.supRunStatus, 'success');
  assert.equal(out.supRunKind, 'reconcile');
  assert.ok(out.summary.skipReasons.source_not_eligible >= 5, 'rollback/undoRollback/promote/reload_unknown/空release_state 应跳过');
  assert.equal(out.summary.skipReasons.needs_confirmation, 1);
  assert.equal(out.summary.skipReasons.last_run_failed, 1);
  assert.equal(out.summary.skipReasons.last_run_stopped, 1);
  assert.equal(out.summary.skipReasons.excluded, 1);
  assert.equal(out.summary.skipReasons.mapping_unresolved, 1);
  assert.equal(out.summary.skipReasons.already_aligned, 1);
  assert.equal(out.summary.skipReasons.last_run_success_downstream_behind, 1);
  assert.equal(out.summary.skipReasons.last_run_skipped_already_aligned, 1);
  assert.ok(out.summary.skipReasons.rebuild_commit >= 2, 'rebuildCommit 边与应用覆盖均应跳过');
  assert.ok(out.summary.skipReasons.auto_sync_disabled >= 2, '边关闭与 override=off 均应跳过');
  assert.ok(
    out.gateLogs.some((m) => m.includes('服务重启后对账：上次自动同步需人工确认，不自动补同步')),
    `needs_confirmation 应写中文 SIT 日志：${out.gateLogs.join(' | ')}`
  );
  assert.ok(
    out.succBehindLogs.some((m) => m.includes('服务重启后对账') && m.includes('避免误覆盖')),
    `上次 success 但下游落后应写保守跳过日志：${out.succBehindLogs.join(' | ')}`
  );
  assert.ok(
    out.ambLogs.some((m) => m.includes('服务重启后对账') && m.includes('映射异常')),
    `下游映射歧义应写日志：${out.ambLogs.join(' | ')}`
  );
});

test('幂等性、窗口内 superseded、retry_wait 取代、对账租约互斥与 flush 提前跳过终态收敛', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-idem-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: true, extraMicroCount: 2 });
      const stageId = fx.pipeline.stages[1].id;
      const appX1 = fx.extraMicros[0];
      const appX2 = fx.extraMicros[1];

      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      const dispatched = [];
      let failBusyForMicroB = false;
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          dispatched.push({ targetId: opts.targetId, operator: opts.body?.operator });
          if (failBusyForMicroB && opts.targetId === fx.tUatMicroB.id) {
            throw new DeployTargetBusyError(opts.targetId, { action: 'deploy', operator: 'other' });
          }
          return {
            task: { persistentId: 'idem-' + dispatched.length, queued: false, currentStage: 'validate' },
            promise: Promise.resolve({ id: 8400 + dispatched.length, status: 'success' }),
          };
        },
      });

      // 1. 幂等：对账重复执行 + 与正常触发先后/并发 → 同一源版本绝不执行两次
      const recMain = await createRecordWithState(fx.tSitMain, { commitSha: 'idem-main-1' });
      const s1 = await autoSync.reconcileAutoSyncOnStartup();
      const s2 = await autoSync.reconcileAutoSyncOnStartup(); // 已有 pending 行，必须跳过
      await autoSync.handleReleaseEffective({ record: recMain, requestContext: ctx }); // 同键已有 pending 行，不得重复
      await clock.advanceBy(15_000);
      const s3 = await autoSync.reconcileAutoSyncOnStartup(); // 已 success，保守跳过
      const mainDispatches = dispatched.filter((d) => d.targetId === fx.tUatMain.id);

      // 2. 反向顺序：正常触发先写入 pending，紧接着对账扫描 → 对账跳过，只执行 1 次
      const recA1 = await createRecordWithState(fx.tSitMicroA, { commitSha: 'idem-a-1' });
      await autoSync.handleReleaseEffective({ record: recA1, requestContext: ctx });
      const s4 = await autoSync.reconcileAutoSyncOnStartup();
      // 窗口内再发 v2 → v1 的 pending 行必须立即标 superseded(SOURCE_VERSION_CHANGED)
      const recA2 = await createRecordWithState(fx.tSitMicroA, { commitSha: 'idem-a-2' });
      await autoSync.handleReleaseEffective({ record: recA2, requestContext: ctx });
      const runA1RightAfterV2 = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMicroA.id, sourceRecordId: recA1.id,
      });
      await clock.advanceBy(15_000);
      const runA2Final = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMicroA.id, sourceRecordId: recA2.id,
      });
      const microADispatches = dispatched.filter((d) => d.targetId === fx.tUatMicroA.id);

      // 3. retry_wait 中到达新版本 → 取消旧定时器、标 superseded 并同步新版本
      failBusyForMicroB = true;
      const recB1 = await createRecordWithState(fx.tSitMicroB, { commitSha: 'rw-b-1' });
      await autoSync.handleReleaseEffective({ record: recB1, requestContext: ctx });
      await clock.advanceBy(15_000); // B1 进入 retry_wait
      const runB1Mid = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMicroB.id, sourceRecordId: recB1.id,
      });
      failBusyForMicroB = false;
      const recB2 = await createRecordWithState(fx.tSitMicroB, { commitSha: 'rw-b-2' });
      await autoSync.handleReleaseEffective({ record: recB2, requestContext: ctx });
      const runB1AfterB2 = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMicroB.id, sourceRecordId: recB1.id,
      });
      await clock.advanceBy(15_000);
      const runB2Final = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMicroB.id, sourceRecordId: recB2.id,
      });

      // 4. flush 提前跳过终态收敛：窗口内关闭开关 / 窗口内回滚 / 窗口内未触发的新版本替换
      const recX1 = await createRecordWithState(appX1.sit, { commitSha: 'skip-x1' });
      await autoSync.handleReleaseEffective({ record: recX1, requestContext: ctx });
      await pStore.upsertPipelineOverride(fx.pipeline.id, { sourceTargetId: appX1.sit.id, toStageId: stageId, autoSync: 'off' });
      const recX2 = await createRecordWithState(appX2.sit, { commitSha: 'drift-x2-v1' });
      await autoSync.handleReleaseEffective({ record: recX2, requestContext: ctx });
      // 模拟窗口内新版本直接落库但未触发 listener → flush 重读发现 effectiveSourceRecordId 变更，x2-v1 应标 superseded 并处理 x2-v2
      const recX2V2 = await createRecordWithState(appX2.sit, { commitSha: 'drift-x2-v2' });
      await clock.advanceBy(15_000);
      const runX1Final = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: appX1.sit.id, sourceRecordId: recX1.id,
      });
      const runX2V1Final = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: appX2.sit.id, sourceRecordId: recX2.id,
      });
      const runX2V2Final = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: appX2.sit.id, sourceRecordId: recX2V2.id,
      });

      // 5. 多实例对账租约互斥：若另一进程已持有对账租约，本次对账应跳过
      const heldLease = await runStore.acquireAutoSyncReconcileLease({ lockKey: 'global', ttlMs: 60_000, nowMs: clock.now() });
      const sLeaseHeld = await autoSync.reconcileAutoSyncOnStartup();
      heldLease.release();

      // 校验不存在永远残留的 pending 行
      const allRuns = await runStore.listAutoSyncRuns(fx.pipeline.id, { limit: 100 });
      const danglingPending = allRuns.filter((r) => r.status === 'pending');

      autoSync.__resetAutoSyncForTests();
      return {
        s1Count: s1.reconciledCount,
        s2Count: s2.reconciledCount,
        s2AlreadyActive: s2.skipReasons.already_active || 0,
        s3Count: s3.reconciledCount,
        s4Count: s4.reconciledCount,
        mainDispatchesCount: mainDispatches.length,
        microADispatchesCount: microADispatches.length,
        runA1Status: runA1RightAfterV2?.status,
        runA1Code: runA1RightAfterV2?.errorCode,
        runA1Finished: Boolean(runA1RightAfterV2?.finishedAt),
        runA2Status: runA2Final?.status,
        runB1MidStatus: runB1Mid?.status,
        runB1AfterB2Status: runB1AfterB2?.status,
        runB1AfterB2Code: runB1AfterB2?.errorCode,
        runB2Status: runB2Final?.status,
        runX1Status: runX1Final?.status,
        runX1Code: runX1Final?.errorCode,
        runX2V1Status: runX2V1Final?.status,
        runX2V1Code: runX2V1Final?.errorCode,
        runX2V2Status: runX2V2Final?.status,
        sLeaseHeld,
        danglingPendingCount: danglingPending.length,
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.s1Count, 1);
  assert.equal(out.s2Count, 0, '重复对账不得重复入队');
  assert.equal(out.s2AlreadyActive, 1, '已有 pending 行时对账应记 already_active 跳过');
  assert.equal(out.s3Count, 0);
  assert.equal(out.s4Count, 0, '正常触发已有 pending 行时对账不得重复');
  assert.equal(out.mainDispatchesCount, 1, '同一源版本对账+正常触发合计只能调度 1 次');
  assert.equal(out.microADispatchesCount, 1, '窗口内 v1→v2 仅调度 v2 一次');
  assert.equal(out.runA1Status, 'superseded');
  assert.equal(out.runA1Code, 'SOURCE_VERSION_CHANGED');
  assert.equal(out.runA1Finished, true);
  assert.equal(out.runA2Status, 'success');
  assert.equal(out.runB1MidStatus, 'retry_wait');
  assert.equal(out.runB1AfterB2Status, 'superseded', '新版本到达应立即取消旧 retry_wait 并标 superseded');
  assert.equal(out.runB1AfterB2Code, 'SOURCE_VERSION_CHANGED');
  assert.equal(out.runB2Status, 'success');
  assert.equal(out.runX1Status, 'skipped', '窗口内关闭开关后预落库 pending 行必须落到 skipped');
  assert.equal(out.runX1Code, 'auto_sync_disabled');
  assert.equal(out.runX2V1Status, 'superseded', 'flush 重读发现源记录变更时原触发 pending 行必须标 superseded');
  assert.equal(out.runX2V1Code, 'SOURCE_VERSION_CHANGED');
  assert.equal(out.runX2V2Status, 'success');
  assert.equal(out.sLeaseHeld.skipped, true);
  assert.equal(out.sLeaseHeld.skipReason, 'reconcile_lease_held');
  assert.equal(out.danglingPendingCount, 0, '所有路径结束后绝不应残留 pending 行');
});

test('环境开关：YUYAN_AUTO_SYNC_ENABLED 关闭与 YUYAN_AUTO_SYNC_RECONCILE_ENABLED=0/false/off/no 均不对账且保持 interrupted', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-flags-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 先写入一条 pending 行并模拟重启使其变为 interrupted
  const seeded = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const out = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const rec = await createRecordWithState(fx.tSitMain, { commitSha: 'flag-sha-1' });
      const { run } = await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: fx.pipeline.stages[1].id, sourceTargetId: fx.tSitMain.id, sourceRecordId: rec.id,
        status: 'pending',
      });
      return { runId: run.id };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  const flagCases = [
    { env: { YUYAN_AUTO_SYNC_ENABLED: 'false' }, expectedReason: 'global_disabled' },
    { env: { YUYAN_AUTO_SYNC_RECONCILE_ENABLED: '0' }, expectedReason: 'reconcile_disabled' },
    { env: { YUYAN_AUTO_SYNC_RECONCILE_ENABLED: 'false' }, expectedReason: 'reconcile_disabled' },
    { env: { YUYAN_AUTO_SYNC_RECONCILE_ENABLED: 'off' }, expectedReason: 'reconcile_disabled' },
    { env: { YUYAN_AUTO_SYNC_RECONCILE_ENABLED: 'NO' }, expectedReason: 'reconcile_disabled' },
  ];

  for (const tc of flagCases) {
    const out = runSubprocessScript(
      root,
      `
      ${SHARED_SNIPPET}
      const clock = createFakeClock();
      const res = await runRequestContext(ctx, async () => {
        await store.getDeployDb();
        autoSync.__resetAutoSyncForTests();
        autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
        let calls = 0;
        autoSync.configureAutoSync({
          scheduleTargetTask: async () => { calls += 1; throw new Error('关闭开关时不得调度'); },
        });
        const summary = await autoSync.reconcileAutoSyncOnStartup();
        await clock.advanceBy(20_000);
        const run = await runStore.getAutoSyncRun(${seeded.runId});
        autoSync.__resetAutoSyncForTests();
        return { summary, calls, runStatus: run?.status, runCode: run?.errorCode };
      });
      store.closeDeployDb();
      console.log(JSON.stringify(res));
      `,
      tc.env
    );
    assert.equal(out.summary.skipped, true, `env=${JSON.stringify(tc.env)} 应跳过对账`);
    assert.equal(out.summary.skipReason, tc.expectedReason);
    assert.equal(out.calls, 0);
    assert.equal(out.runStatus, 'interrupted', `env=${JSON.stringify(tc.env)} 下必须保持 interrupted`);
    assert.equal(out.runCode, 'service_restarted');
  }
});

test('下游未过期租约延迟退避重试 + 启动对账并发上限 YUYAN_AUTO_SYNC_RECONCILE_CONCURRENCY', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-lease-conc-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 1. 下游持有未过期 central_target_locks 租约时不立即执行，租约释放后退避重试成功
  const leaseOut = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const rec = await createRecordWithState(fx.tSitMain, { commitSha: 'lease-sha-1' });

      // 模拟其他进程/设备持有 UAT 目标未过期租约
      const releaseLease = await acquireTargetLease(ctx, fx.tUatMain.id);

      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      const scheduled = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          scheduled.push({ targetId: opts.targetId, operator: opts.body?.operator });
          return {
            task: { persistentId: 'lease-ok-' + scheduled.length, queued: false, currentStage: 'validate' },
            promise: Promise.resolve({ id: 8500 + scheduled.length, status: 'success' }),
          };
        },
      });

      const summary = await autoSync.reconcileAutoSyncOnStartup();
      await clock.advanceBy(15_000); // 到期发现租约未过期 → 不调度，进入 retry_wait (30s)
      const countWhileLeased = scheduled.length;
      const midRun = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: fx.pipeline.stages[1].id, sourceTargetId: fx.tSitMain.id, sourceRecordId: rec.id,
      });

      // 释放下游租约，推进 30s 重试退避窗口 → 自动重试并成功
      releaseLease();
      await clock.advanceBy(30_000);
      const countAfterRelease = scheduled.length;
      const finalRun = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: fx.pipeline.stages[1].id, sourceTargetId: fx.tSitMain.id, sourceRecordId: rec.id,
      });

      autoSync.__resetAutoSyncForTests();
      return {
        summary,
        countWhileLeased,
        midStatus: midRun?.status,
        midCode: midRun?.errorCode,
        countAfterRelease,
        finalStatus: finalRun?.status,
        finalAttempts: finalRun?.attempts,
        finalKind: finalRun?.triggerKind,
        operator: scheduled[0]?.operator || '',
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
  `);

  assert.equal(leaseOut.summary.reconciledCount, 1);
  assert.equal(leaseOut.countWhileLeased, 0, '下游持有未过期租约时不得立即执行');
  assert.equal(leaseOut.midStatus, 'retry_wait');
  assert.equal(leaseOut.midCode, 'target_locked');
  assert.equal(leaseOut.countAfterRelease, 1, '下游租约释放后退避重试必须成功执行');
  assert.equal(leaseOut.finalStatus, 'success');
  assert.equal(leaseOut.finalAttempts, 2);
  assert.equal(leaseOut.finalKind, 'reconcile');
  assert.equal(leaseOut.operator, '自动同步（重启补同步）');

  // 2. 启动对账并发上限测试：4 个应用需要对账、并发上限设为 2，验证同时在途数绝不超过 2 且最终全部完成
  const rootConc = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-conc-'));
  t.after(() => fs.rm(rootConc, { recursive: true, force: true }));

  const concOut = runSubprocessScript(
    rootConc,
    `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: true, extraMicroCount: 1 });
      // 共 4 个应用（portal, micro-a, micro-b, micro-x1）均需补同步
      await createRecordWithState(fx.tSitMain, { commitSha: 'c-1' });
      await createRecordWithState(fx.tSitMicroA, { commitSha: 'c-2' });
      await createRecordWithState(fx.tSitMicroB, { commitSha: 'c-3' });
      await createRecordWithState(fx.extraMicros[0].sit, { commitSha: 'c-4' });

      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);

      let inFlight = 0;
      let maxInFlight = 0;
      const pendingResolvers = [];
      const allDispatched = [];

      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          allDispatched.push({ targetId: opts.targetId, operator: opts.body?.operator });
          let resolveFn;
          const p = new Promise((resolve) => { resolveFn = resolve; }).finally(() => {
            inFlight -= 1;
          });
          pendingResolvers.push(() => resolveFn({ id: 8600 + allDispatched.length, status: 'success' }));
          return {
            task: { persistentId: 'conc-' + allDispatched.length, queued: false, currentStage: 'upload' },
            promise: p,
          };
        },
      });

      const summary = await autoSync.reconcileAutoSyncOnStartup();
      // 推进首轮去抖：最多只应并发启动 2 个
      await clock.advanceBy(15_000);
      const dispatchedWave1 = allDispatched.length;
      // 再推进时间，只要前 2 个未完成，后 2 个绝不能抢跑
      await clock.advanceBy(30_000);
      const dispatchedStillHeld = allDispatched.length;

      // 放行第 1 个任务 → 释放 1 个槽位，第 3 个进入去抖
      pendingResolvers.shift()();
      await autoSync.__waitForAutoSyncIdleForTests();
      await clock.advanceBy(15_000);
      const dispatchedWave2 = allDispatched.length;

      // 放行剩余全部任务并推进去抖，验证 4 个最终全部成功
      while (pendingResolvers.length > 0) {
        pendingResolvers.shift()();
        await autoSync.__waitForAutoSyncIdleForTests();
        await clock.advanceBy(15_000);
      }

      const runs = await runStore.listAutoSyncRuns(fx.pipeline.id, { limit: 20 });
      autoSync.__resetAutoSyncForTests();
      return {
        reconciledCount: summary.reconciledCount,
        dispatchedWave1,
        dispatchedStillHeld,
        dispatchedWave2,
        totalDispatched: allDispatched.length,
        maxInFlight,
        allOperatorsValid: allDispatched.every((d) => d.operator === '自动同步（重启补同步）'),
        runStatuses: runs.map((r) => r.status),
        allReconcileKind: runs.every((r) => r.triggerKind === 'reconcile'),
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
    `,
    { YUYAN_AUTO_SYNC_RECONCILE_CONCURRENCY: '2' }
  );

  assert.equal(concOut.reconciledCount, 4);
  assert.equal(concOut.dispatchedWave1, 2, '首轮并发最多调度 2 个');
  assert.equal(concOut.dispatchedStillHeld, 2, '前 2 个未完成时不得超过并发上限');
  assert.equal(concOut.dispatchedWave2, 3, '释放 1 个槽位后应接力启动第 3 个');
  assert.equal(concOut.totalDispatched, 4, '最终 4 个应用应全部调度完成');
  assert.equal(concOut.maxInFlight, 2, '同时在途并发数上限必须严格为 2');
  assert.equal(concOut.allOperatorsValid, true);
  assert.deepEqual(concOut.runStatuses, ['success', 'success', 'success', 'success']);
  assert.equal(concOut.allReconcileKind, true);
});

test('旧库升级迁移幂等（补齐 trigger_kind / prior_status 列）与矩阵每应用最近 run 摘要', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-mig-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 1. 构造旧版 deploy_auto_sync_runs 表（无 trigger_kind / prior_status 列）并写入历史运行记录
  const step1 = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const rawDb = new DatabaseSync(process.env.DEPLOY_DB_PATH);
    rawDb.exec(\`
      CREATE TABLE deploy_auto_sync_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        team_id TEXT NOT NULL DEFAULT 'legacy-team',
        pipeline_id INTEGER NOT NULL,
        to_stage_id INTEGER NOT NULL,
        source_target_id INTEGER NOT NULL,
        source_record_id INTEGER NOT NULL,
        downstream_target_id INTEGER,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        batch_id TEXT NOT NULL DEFAULT '',
        error_code TEXT NOT NULL DEFAULT '',
        last_error TEXT NOT NULL DEFAULT '',
        trigger_operator TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT NOT NULL DEFAULT '',
        UNIQUE(pipeline_id, to_stage_id, source_target_id, source_record_id)
      );
      INSERT INTO deploy_auto_sync_runs
        (team_id, pipeline_id, to_stage_id, source_target_id, source_record_id, status, attempts, created_at, updated_at)
      VALUES
        ('team-reconcile', 999, 888, 777, 666, 'running', 1, '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z');
    \`);
    rawDb.close();

    // 首次升级启动
    const db = await store.getDeployDb();
    const cols1 = db.prepare("PRAGMA table_info('deploy_auto_sync_runs')").all().map((c) => c.name);
    const out = await runRequestContext(ctx, async () => {
      const legacyRun = await runStore.getAutoSyncRunByKey({
        pipelineId: 999, toStageId: 888, sourceTargetId: 777, sourceRecordId: 666,
      });

      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const stageId = fx.pipeline.stages[1].id;
      const rMain = await createRecordWithState(fx.tSitMain, { commitSha: 'm-1' });
      const rMicroA = await createRecordWithState(fx.tSitMicroA, { commitSha: 'a-1' });

      await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMain.id, sourceRecordId: rMain.id,
        status: 'success', triggerKind: 'reconcile', attempts: 1, batchId: 'b-main',
      });
      await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMicroA.id, sourceRecordId: rMicroA.id,
        status: 'interrupted', errorCode: 'service_restarted', lastError: '服务重启中断', attempts: 2,
      });

      const matrix = await resolver.buildPipelineMatrix(fx.pipeline.id);
      return {
        cols1,
        legacyRun,
        portalRun: matrix.rows.find((r) => r.sourceTarget.id === fx.tSitMain.id)?.autoSyncLastRun,
        microARun: matrix.rows.find((r) => r.sourceTarget.id === fx.tSitMicroA.id)?.autoSyncLastRun,
        microBRun: matrix.rows.find((r) => r.sourceTarget.id === fx.tSitMicroB.id)?.autoSyncLastRun,
        mainRecordId: rMain.id,
        microARecordId: rMicroA.id,
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  assert.ok(step1.cols1.includes('trigger_kind'));
  assert.ok(step1.cols1.includes('prior_status'));
  assert.equal(step1.legacyRun.status, 'interrupted', '旧库残留 running 行升级后应被收口为 interrupted');
  assert.equal(step1.legacyRun.priorStatus, 'running');
  assert.equal(step1.legacyRun.triggerKind, '');

  assert.equal(step1.portalRun.status, 'success');
  assert.equal(step1.portalRun.triggerKind, 'reconcile');
  assert.equal(step1.portalRun.sourceRecordId, step1.mainRecordId);
  assert.equal(step1.portalRun.attempts, 1);
  assert.ok(step1.portalRun.updatedAt);

  assert.equal(step1.microARun.status, 'interrupted');
  assert.equal(step1.microARun.triggerKind, '');
  assert.equal(step1.microARun.errorCode, 'service_restarted');
  assert.equal(step1.microARun.lastError, '服务重启中断');
  assert.equal(step1.microARun.attempts, 2);
  assert.equal(step1.microARun.sourceRecordId, step1.microARecordId);

  assert.equal(step1.microBRun, null);

  // 2. 二次重启验证迁移完全幂等
  const step2 = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const db = await store.getDeployDb();
    const cols2 = db.prepare("PRAGMA table_info('deploy_auto_sync_runs')").all().map((c) => c.name);
    store.closeDeployDb();
    console.log(JSON.stringify({ cols2 }));
  `);
  assert.deepEqual(step2.cols2, step1.cols1);
});

test('R2-1 对账租约被占用后按到期时间自动延迟重试（并受最大重试次数约束）', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-r2-1-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const rec = await createRecordWithState(fx.tSitMain, { commitSha: 'r2-1-sha' });
      const { run } = await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: fx.pipeline.stages[1].id, sourceTargetId: fx.tSitMain.id, sourceRecordId: rec.id,
        status: 'interrupted', priorStatus: 'pending', errorCode: 'service_restarted',
      });

      // 预置一条 10s 后到期的他人对账租约（模拟上一进程在对账扫描期间崩溃残留）
      const db = await store.getDeployDb();
      const leaseCreated = new Date(clock.now()).toISOString();
      const leaseExpires = new Date(clock.now() + 10_000).toISOString();
      db.prepare(
        'INSERT OR REPLACE INTO deploy_auto_sync_reconcile_leases (lock_key, owner_id, expires_at, created_at) VALUES (?, ?, ?, ?)'
      ).run('global', 'crashed-instance', leaseExpires, leaseCreated);

      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      const dispatched = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          dispatched.push({ targetId: opts.targetId, operator: opts.body?.operator });
          return {
            task: { persistentId: 'r21-' + dispatched.length, queued: false, currentStage: 'validate' },
            promise: Promise.resolve({ id: 9100 + dispatched.length, status: 'success' }),
          };
        },
      });

      // 首次调用拿不到租约 → 应安排到期 + 余量后的延迟重试
      const firstSummary = await autoSync.reconcileAutoSyncOnStartup();
      const countBeforeExpiry = dispatched.length;

      // 推进 12s（越过 10s 租约到期 + 1.5s 余量）→ 自动触发重试对账并重认领为 pending
      await clock.advanceBy(12_000);
      const runAfterRetryScan = await runStore.getAutoSyncRun(run.id);

      // 再推进 15s 去抖窗口 → 补同步调度成功
      await clock.advanceBy(15_000);
      const finalRun = await runStore.getAutoSyncRun(run.id);

      // 验证重试上限：若一直存在未过期租约，超过 3 次延迟重试后不再继续挂定时器
      const farFuture = new Date(clock.now() + 60 * 60_000).toISOString();
      db.prepare(
        'INSERT OR REPLACE INTO deploy_auto_sync_reconcile_leases (lock_key, owner_id, expires_at, created_at) VALUES (?, ?, ?, ?)'
      ).run('global', 'alive-instance', farFuture, new Date(clock.now()).toISOString());
      const capSummary = await autoSync.reconcileAutoSyncOnStartup();
      // 推进足够长的时间耗尽 3 次延迟重试（每次最长 65s）
      await clock.advanceBy(5 * 60_000);
      const stateAfterCap = autoSync.__getAutoSyncStateForTests();

      autoSync.__resetAutoSyncForTests();
      return {
        firstSummary,
        countBeforeExpiry,
        runAfterRetryScanStatus: runAfterRetryScan?.status,
        runAfterRetryScanKind: runAfterRetryScan?.triggerKind,
        finalStatus: finalRun?.status,
        finalKind: finalRun?.triggerKind,
        dispatched,
        capRetryScheduled: capSummary.retryScheduled,
        hasLeaseRetryTimerAfterCap: stateAfterCap.hasLeaseRetryTimer,
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.firstSummary.skipped, true);
  assert.equal(out.firstSummary.skipReason, 'reconcile_lease_held');
  assert.equal(out.firstSummary.retryScheduled, true, '拿不到对账租约时必须安排延迟重试');
  assert.ok(out.firstSummary.retryDelayMs >= 10_000 && out.firstSummary.retryDelayMs <= 15_000);
  assert.equal(out.countBeforeExpiry, 0);
  assert.equal(out.runAfterRetryScanStatus, 'pending');
  assert.equal(out.runAfterRetryScanKind, 'reconcile');
  assert.equal(out.finalStatus, 'success');
  assert.equal(out.finalKind, 'reconcile');
  assert.equal(out.dispatched.length, 1);
  assert.equal(out.dispatched[0].operator, '自动同步（重启补同步）');
  assert.equal(out.capRetryScheduled, true);
  assert.equal(out.hasLeaseRetryTimerAfterCap, false, '超过最大重试次数后应停止继续定时重试');
});

test('R2-2 连续两次重启：首次重启对账重认领为 pending 后去抖前再次重启 → 第二次重启后仍补同步成功', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-r2-2-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 进程 1：正常触发落库 pending，去抖窗口内退出
  const p1 = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const out = await runRequestContext(ctx, async () => {
      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      autoSync.configureAutoSync({ scheduleTargetTask: async () => { throw new Error('should not run in p1'); } });
      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const rec = await createRecordWithState(fx.tSitMain, { commitSha: 'double-restart-sha', operator: '张三' });
      await autoSync.handleReleaseEffective({ record: rec, requestContext: ctx });
      const runs = await runStore.listAutoSyncRuns(fx.pipeline.id);
      return { runId: runs[0].id, uatMainId: fx.tUatMain.id };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  // 进程 2（第一次重启）：启动收口 → 对账重认领为 pending(reconcile) → 去抖到期前（第 5s）再次崩溃退出
  const p2 = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const out = await runRequestContext(ctx, async () => {
      await store.getDeployDb();
      const afterShutdown1 = await runStore.getAutoSyncRun(${p1.runId});
      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      autoSync.configureAutoSync({ scheduleTargetTask: async () => { throw new Error('should not run before 15s'); } });
      const summary1 = await autoSync.reconcileAutoSyncOnStartup();
      await clock.advanceBy(5_000); // 仍在 15s 去抖窗口内
      const beforeCrash2 = await runStore.getAutoSyncRun(${p1.runId});
      return {
        afterShutdown1: { status: afterShutdown1?.status, prior: afterShutdown1?.priorStatus },
        summary1Reconciled: summary1.reconciledCount,
        beforeCrash2: { status: beforeCrash2?.status, kind: beforeCrash2?.triggerKind },
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  assert.equal(p2.afterShutdown1.status, 'interrupted');
  assert.equal(p2.afterShutdown1.prior, 'pending');
  assert.equal(p2.summary1Reconciled, 1);
  assert.equal(p2.beforeCrash2.status, 'pending');
  assert.equal(p2.beforeCrash2.kind, 'reconcile');

  // 进程 3（第二次重启）：再次启动收口 → 再次对账重认领 → 推进 15s 真实完成同步
  const p3 = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const out = await runRequestContext(ctx, async () => {
      await store.getDeployDb();
      const afterShutdown2 = await runStore.getAutoSyncRun(${p1.runId});
      await setupMockPromotionSsh();
      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      const promises = [];
      const operators = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          operators.push(opts.body?.operator);
          const p = opts.runner(new AbortController().signal, { stage() {}, log() {}, result() {}, error() {} });
          promises.push(p);
          return { task: { persistentId: 'p3-ok', queued: false, currentStage: 'validate' }, promise: p };
        },
      });
      const summary2 = await autoSync.reconcileAutoSyncOnStartup();
      await clock.advanceBy(15_000);
      await Promise.allSettled(promises);
      await autoSync.__waitForAutoSyncIdleForTests();
      const finalRun = await runStore.getAutoSyncRun(${p1.runId});
      const uatLatest = await store.getLatestSuccessfulRecord(${p1.uatMainId});
      __resetTestHooks();
      autoSync.__resetAutoSyncForTests();
      return {
        afterShutdown2: { status: afterShutdown2?.status, prior: afterShutdown2?.priorStatus },
        summary2Reconciled: summary2.reconciledCount,
        finalStatus: finalRun?.status,
        finalKind: finalRun?.triggerKind,
        uatCommit: uatLatest?.commitSha,
        uatOperator: uatLatest?.operator,
        operators,
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  assert.equal(p3.afterShutdown2.status, 'interrupted');
  assert.equal(p3.afterShutdown2.prior, 'pending');
  assert.equal(p3.summary2Reconciled, 1);
  assert.equal(p3.finalStatus, 'success');
  assert.equal(p3.finalKind, 'reconcile');
  assert.equal(p3.uatCommit, 'double-restart-sha');
  assert.equal(p3.uatOperator, '自动同步（重启补同步）');
});

test('R2-3 并发槽位防泄漏：并发上限 1、3 个补同步且执行中遇新版本登记 pendingRecheck → 全部完成且槽位归零不卡后续任务', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-r2-3-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runSubprocessScript(
    root,
    `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const recMainV1 = await createRecordWithState(fx.tSitMain, { commitSha: 'slot-main-v1' });
      const recA = await createRecordWithState(fx.tSitMicroA, { commitSha: 'slot-a-v1' });
      const recB = await createRecordWithState(fx.tSitMicroB, { commitSha: 'slot-b-v1' });

      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);

      let inFlightReconcile = 0;
      let maxInFlightReconcile = 0;
      const resolvers = [];
      const dispatched = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          const isReconcile = opts.body?.operator === '自动同步（重启补同步）';
          if (isReconcile) {
            inFlightReconcile += 1;
            if (inFlightReconcile > maxInFlightReconcile) maxInFlightReconcile = inFlightReconcile;
          }
          dispatched.push({ targetId: opts.targetId, operator: opts.body?.operator });
          let resolveFn;
          const p = new Promise((resolve) => { resolveFn = resolve; }).finally(() => {
            if (isReconcile) inFlightReconcile -= 1;
          });
          resolvers.push({ targetId: opts.targetId, resolve: () => resolveFn({ id: 9200 + dispatched.length, status: 'success' }) });
          return {
            task: { persistentId: 'slot-' + dispatched.length, queued: false, currentStage: 'upload' },
            promise: p,
          };
        },
      });

      const summary = await autoSync.reconcileAutoSyncOnStartup();
      // 并发上限 1：仅放行第 1 个（portal v1）
      await clock.advanceBy(15_000);
      const countAfterWave1 = dispatched.length;

      // 在 portal v1 执行中发布 portal v2，触发并在 15s 后登记 pendingRecheck
      const recMainV2 = await createRecordWithState(fx.tSitMain, { commitSha: 'slot-main-v2', operator: '李四' });
      await autoSync.handleReleaseEffective({ record: recMainV2, requestContext: ctx });
      await clock.advanceBy(15_000);
      const countWhileV1Running = dispatched.length;

      // 逐步放行所有在途任务并推进去抖窗口，直到全部排空
      for (let guard = 0; guard < 12; guard += 1) {
        while (resolvers.length > 0) {
          resolvers.shift().resolve();
          await autoSync.__waitForAutoSyncIdleForTests();
        }
        await clock.advanceBy(15_000);
        if (resolvers.length === 0 && clock.pendingCount() === 0) break;
      }

      const stateAfterAll = autoSync.__getAutoSyncStateForTests();

      // 验证槽位未泄漏：后续新触发与新对账仍能立即正常执行
      const recNext = await createRecordWithState(fx.tSitMicroA, { commitSha: 'slot-a-v2' });
      const followupSummary = await autoSync.reconcileAutoSyncOnStartup();
      await clock.advanceBy(15_000);
      while (resolvers.length > 0) {
        resolvers.shift().resolve();
        await autoSync.__waitForAutoSyncIdleForTests();
      }
      const stateAfterFollowup = autoSync.__getAutoSyncStateForTests();
      const runs = await runStore.listAutoSyncRuns(fx.pipeline.id, { limit: 20 });

      autoSync.__resetAutoSyncForTests();
      return {
        reconciledCount: summary.reconciledCount,
        countAfterWave1,
        countWhileV1Running,
        maxInFlightReconcile,
        totalDispatched: dispatched.length,
        stateAfterAll,
        followupReconciled: followupSummary.reconciledCount,
        stateAfterFollowup,
        statusesByRecord: Object.fromEntries(runs.map((r) => [r.sourceRecordId, r.status])),
        recIds: { mainV1: recMainV1.id, mainV2: recMainV2.id, a: recA.id, b: recB.id, aNext: recNext.id },
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
    `,
    { YUYAN_AUTO_SYNC_RECONCILE_CONCURRENCY: '1' }
  );

  assert.equal(out.reconciledCount, 3);
  assert.equal(out.countAfterWave1, 1, '并发上限为 1 时首轮只能启动 1 个');
  assert.equal(out.countWhileV1Running, 1, 'v1 执行中 v2 挂起 pendingRecheck，且另外 2 个补同步继续排队');
  assert.equal(out.maxInFlightReconcile, 1, '对账并发上限必须严格为 1');
  assert.equal(out.statusesByRecord[out.recIds.mainV1], 'success');
  assert.equal(out.statusesByRecord[out.recIds.mainV2], 'success');
  assert.equal(out.statusesByRecord[out.recIds.a], 'success');
  assert.equal(out.statusesByRecord[out.recIds.b], 'success');
  assert.equal(out.stateAfterAll.activeReconcileSlotsCount, 0, '全部完成后槽位计数必须归零');
  assert.equal(out.stateAfterAll.reconcileQueueLength, 0);
  assert.equal(out.stateAfterAll.activeChainCount, 0);
  assert.equal(out.followupReconciled, 1, '后续对账不得被卡住');
  assert.equal(out.statusesByRecord[out.recIds.aNext], 'success');
  assert.equal(out.stateAfterFollowup.activeReconcileSlotsCount, 0);
});

test('R2-4 多实例安全：prior_status=running 且下游存在活跃租约或活跃任务时不立即重入队；到期后仍落后才补、已对齐则跳过', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-r2-4-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 进程 1：创建 portal 与 micro-a 两条 running 行模拟另一实例执行中
  const seeded = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const out = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const stageId = fx.pipeline.stages[1].id;
      const recMain = await createRecordWithState(fx.tSitMain, { commitSha: 'mi-main-1' });
      const recA = await createRecordWithState(fx.tSitMicroA, { commitSha: 'mi-a-1' });
      const rMain = await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMain.id, sourceRecordId: recMain.id,
        downstreamTargetId: fx.tUatMain.id, status: 'running',
      });
      const rA = await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMicroA.id, sourceRecordId: recA.id,
        downstreamTargetId: fx.tUatMicroA.id, status: 'running',
      });
      return {
        runMainId: rMain.run.id,
        runAId: rA.run.id,
        uatMainId: fx.tUatMain.id,
        uatMicroAId: fx.tUatMicroA.id,
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  // 进程 2（模拟另一实例启动）：收口为 interrupted(prior_status='running')，分别验证 central_target_locks 租约（过期仍落后→补）与 deploy_tasks 活跃任务（完成后已对齐→不补）
  const out = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const res = await runRequestContext(ctx, async () => {
      const db = await store.getDeployDb();

      // 1. 为 portal 下游写入 20s 后过期的 central_target_locks 租约（模拟另一存活实例执行中）
      db.exec(\`
        CREATE TABLE IF NOT EXISTS central_target_locks (
          team_id TEXT NOT NULL,
          target_id INTEGER NOT NULL,
          request_id TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY(team_id, target_id)
        )
      \`);
      db.prepare('INSERT INTO central_target_locks (team_id, target_id, request_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(ctx.teamId, ${seeded.uatMainId}, 'other-inst-req', new Date(clock.now() + 20_000).toISOString(), new Date(clock.now()).toISOString());

      // 2. 为 micro-a 下游写入心跳新鲜的 deploy_tasks(running)（无 central_target_locks，验证非中央模式也能探测）
      db.prepare(
        \`INSERT INTO deploy_tasks (team_id, target_id, action, status, stage, percent, operator, started_at, heartbeat_at)
         VALUES (?, ?, 'promoteSync', 'running', 'upload', 50, 'other-inst', ?, ?)\`
      ).run(ctx.teamId, ${seeded.uatMicroAId}, new Date(clock.now() - 100_000).toISOString(), new Date(clock.now() - 100_000).toISOString());

      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      const dispatched = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          dispatched.push({ targetId: opts.targetId, operator: opts.body?.operator });
          return {
            task: { persistentId: 'r24-' + dispatched.length, queued: false, currentStage: 'validate' },
            promise: Promise.resolve({ id: 9300 + dispatched.length, status: 'success' }),
          };
        },
      });

      // 启动对账：两条均因下游存在活跃执行而被延后，不得立即认领/入队
      const summary = await autoSync.reconcileAutoSyncOnStartup();
      const runMainDeferred = await runStore.getAutoSyncRun(${seeded.runMainId});
      const runADeferred = await runStore.getAutoSyncRun(${seeded.runAId});

      // 推进 15s（仍在 20s 租约期内）：两者仍不得调度
      await clock.advanceBy(15_000);
      const dispatchedDuringActive = dispatched.length;

      // 模拟另一实例完成 micro-a 同步（任务结束且 UAT 已对齐），而 portal 的租约自然过期但 UAT 仍落后
      db.prepare("UPDATE deploy_tasks SET status = 'success', finished_at = ? WHERE target_id = ?")
        .run(new Date(clock.now()).toISOString(), ${seeded.uatMicroAId});
      const uatMicroATarget = await store.getTarget(${seeded.uatMicroAId});
      await createRecordWithState(uatMicroATarget, { commitSha: 'mi-a-1', action: 'promote' });

      // 再推进 10s（超过 20s 租约 + 1.5s 余量）→ 触发延后重评估；再推进 15s 去抖窗口完成 portal 补同步
      await clock.advanceBy(10_000);
      await clock.advanceBy(15_000);

      const finalMain = await runStore.getAutoSyncRun(${seeded.runMainId});
      const finalA = await runStore.getAutoSyncRun(${seeded.runAId});
      autoSync.__resetAutoSyncForTests();
      return {
        summary,
        runMainDeferredStatus: runMainDeferred?.status,
        runADeferredStatus: runADeferred?.status,
        dispatchedDuringActive,
        dispatched,
        finalMain: { status: finalMain?.status, kind: finalMain?.triggerKind },
        finalA: { status: finalA?.status, kind: finalA?.triggerKind },
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.summary.reconciledCount, 0, '下游有活跃执行时不得立即入队');
  assert.equal(out.summary.deferredCount, 2);
  assert.equal(out.summary.skipReasons.downstream_active_deferred, 2);
  assert.equal(out.runMainDeferredStatus, 'interrupted');
  assert.equal(out.runADeferredStatus, 'interrupted');
  assert.equal(out.dispatchedDuringActive, 0, '活跃租约/任务结束前不得调度');
  assert.equal(out.dispatched.length, 1, '到期重评估后仅仍落后的 portal 应补同步，已对齐的 micro-a 应跳过');
  assert.equal(out.dispatched[0].targetId, seeded.uatMainId);
  assert.equal(out.dispatched[0].operator, '自动同步（重启补同步）');
  assert.equal(out.finalMain.status, 'success');
  assert.equal(out.finalMain.kind, 'reconcile');
  assert.equal(out.finalA.status, 'interrupted', '已由另一实例对齐的 micro-a 不得重复执行');
});

test('R2-5 superseded 边界（旧版本不复活 / 更新失败当前仍旧版本可补 / 已对齐不复活）与 R2-10 日志去噪', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-r2-5-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runSubprocessScript(root, `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: true, extraMicroCount: 1 });
      const stageId = fx.pipeline.stages[1].id;
      const appExtra = fx.extraMicros[0];

      // 情形 A（portal）：v1 superseded，当前线上是 v2 且 UAT 已与 v2 对齐 → 绝不复活 v1，且纯对齐不写噪音 SIT 日志
      const recMainV1 = await createRecordWithState(fx.tSitMain, { commitSha: 'supA-v1' });
      const recMainV2 = await createRecordWithState(fx.tSitMain, { commitSha: 'supA-v2' });
      await createRecordWithState(fx.tUatMain, { commitSha: 'supA-v2', action: 'promote' });
      await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMain.id, sourceRecordId: recMainV1.id,
        status: 'superseded', errorCode: 'SOURCE_VERSION_CHANGED',
      });
      await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMain.id, sourceRecordId: recMainV2.id,
        status: 'success',
      });

      // 情形 B（micro-a）：v1 superseded，随后 v2 发布失败（status='failed'）未生效，当前线上仍是 v1 且 UAT 落后 → 可补 v1
      const recAV1 = await createRecordWithState(fx.tSitMicroA, { commitSha: 'supB-v1' });
      await createRecordWithState(fx.tSitMicroA, { commitSha: 'supB-v2-failed', status: 'failed', releaseState: '' });
      await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMicroA.id, sourceRecordId: recAV1.id,
        status: 'superseded', errorCode: 'SOURCE_VERSION_CHANGED',
      });

      // 情形 C（micro-b）：v1 superseded，当前线上仍是 v1，但下游 UAT 实际已对齐 v1 → 已对齐跳过，不复活 v1
      const recBV1 = await createRecordWithState(fx.tSitMicroB, { commitSha: 'supC-v1' });
      await createRecordWithState(fx.tUatMicroB, { commitSha: 'supC-v1', action: 'promote' });
      await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMicroB.id, sourceRecordId: recBV1.id,
        status: 'superseded', errorCode: 'SOURCE_VERSION_CHANGED',
      });

      // 日志去噪对照（appExtra）：当前记录是 rollback 且无 interrupted 自动同步行 → 不向回滚记录写噪音日志
      const recRollbackNoNoise = await createRecordWithState(appExtra.sit, { commitSha: 'rb-quiet', action: 'rollback' });

      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      const dispatched = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          dispatched.push({ targetId: opts.targetId });
          return {
            task: { persistentId: 'r25-' + dispatched.length, queued: false, currentStage: 'validate' },
            promise: Promise.resolve({ id: 9400 + dispatched.length, status: 'success' }),
          };
        },
      });

      const summary = await autoSync.reconcileAutoSyncOnStartup();
      await clock.advanceBy(15_000);

      const mainV1Run = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMain.id, sourceRecordId: recMainV1.id,
      });
      const aV1Run = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMicroA.id, sourceRecordId: recAV1.id,
      });
      const bV1Run = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMicroB.id, sourceRecordId: recBV1.id,
      });
      const mainV2AutoLogs = (await store.getRecord(recMainV2.id)).logs.filter((l) => l.stage === 'auto-sync');
      const rollbackAutoLogs = (await store.getRecord(recRollbackNoNoise.id)).logs.filter((l) => l.stage === 'auto-sync');

      autoSync.__resetAutoSyncForTests();
      return {
        summary,
        dispatched,
        expectedUatAId: fx.tUatMicroA.id,
        mainV1Status: mainV1Run?.status,
        aV1Status: aV1Run?.status,
        aV1Kind: aV1Run?.triggerKind,
        bV1Status: bV1Run?.status,
        mainV2AutoLogsCount: mainV2AutoLogs.length,
        rollbackAutoLogsCount: rollbackAutoLogs.length,
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.summary.reconciledCount, 1);
  assert.deepEqual(out.dispatched.map((d) => d.targetId), [out.expectedUatAId]);
  assert.equal(out.mainV1Status, 'superseded', '情形 A：已有更新版本 v2 时绝不得复活旧 v1');
  assert.equal(out.aV1Status, 'success', '情形 B：v2 失败未生效、当前线上仍是 v1 且下游落后时可补 v1');
  assert.equal(out.aV1Kind, 'reconcile');
  assert.equal(out.bV1Status, 'superseded', '情形 C：已对齐时跳过，不复活 superseded');
  assert.equal(out.mainV2AutoLogsCount, 0, 'R2-10：无 interrupted 记录的纯对齐应用不应写对账噪音日志');
  assert.equal(out.rollbackAutoLogsCount, 0, 'R2-10：无 interrupted 记录的回滚应用不应写对账噪音日志');
});

test('R2-6/7/9/12/13：supersede 抛错不丢新版本、重复 emit、乱序先 v2 后 v1、target_locked 长等待与超时恢复、多团队隔离', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-reconcile-r2-edge-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runSubprocessScript(
    root,
    `
    ${SHARED_SNIPPET}
    const clock = createFakeClock();
    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: true, extraMicroCount: 1 });
      const stageId = fx.pipeline.stages[1].id;
      const appExtra = fx.extraMicros[0];
      const db = await store.getDeployDb();

      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      const dispatched = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          dispatched.push({ targetId: opts.targetId, operator: opts.body?.operator, teamId: (await import('./server/services/request-context.mjs')).getRequestTeamId() });
          return {
            task: { persistentId: 'edge-' + dispatched.length, queued: false, currentStage: 'validate' },
            promise: Promise.resolve({ id: 9500 + dispatched.length, status: 'success' }),
          };
        },
      });

      // R2-6：预落库 v2 成功后，supersedeOlderPendingAutoSyncRuns 抛错 → v2 仍必须进入去抖并成功执行
      const recA1 = await createRecordWithState(fx.tSitMicroA, { commitSha: 'r26-v1' });
      await autoSync.handleReleaseEffective({ record: recA1, requestContext: ctx });
      db.exec(\`
        CREATE TRIGGER trg_r26_fail_supersede
        BEFORE UPDATE ON deploy_auto_sync_runs
        WHEN NEW.status = 'superseded' AND OLD.source_record_id = \${recA1.id}
        BEGIN
          SELECT RAISE(ABORT, 'simulated_supersede_boom');
        END;
      \`);
      const recA2 = await createRecordWithState(fx.tSitMicroA, { commitSha: 'r26-v2' });
      await autoSync.handleReleaseEffective({ record: recA2, requestContext: ctx });
      db.exec('DROP TRIGGER trg_r26_fail_supersede;');
      await clock.advanceBy(15_000);
      const runA2Final = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMicroA.id, sourceRecordId: recA2.id,
      });
      const runA1Final = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMicroA.id, sourceRecordId: recA1.id,
      });

      // R2-7：同一记录重复 emit → 仅 1 行且不丢失去抖项
      const recDup = await createRecordWithState(fx.tSitMicroB, { commitSha: 'r27-dup' });
      await autoSync.handleReleaseEffective({ record: recDup, requestContext: ctx });
      await autoSync.handleReleaseEffective({ record: recDup, requestContext: ctx });
      await clock.advanceBy(15_000);
      const dupRuns = (await runStore.listAutoSyncRuns(fx.pipeline.id, { limit: 50 })).filter((r) => r.sourceRecordId === recDup.id);

      // R2-9：乱序事件（先 v2 后 v1，当前线上已是 v2）→ 忽略过时 v1，v2 正常执行且无残留 pending
      const recOrderV1 = await createRecordWithState(fx.tSitMain, { commitSha: 'r29-v1' });
      const recOrderV2 = await createRecordWithState(fx.tSitMain, { commitSha: 'r29-v2' });
      await autoSync.handleReleaseEffective({ record: recOrderV2, requestContext: ctx });
      await autoSync.handleReleaseEffective({ record: recOrderV1, requestContext: ctx });
      await clock.advanceBy(15_000);
      const orderV1Run = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMain.id, sourceRecordId: recOrderV1.id,
      });
      const orderV2Run = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: fx.tSitMain.id, sourceRecordId: recOrderV2.id,
      });

      // R2-12：target_locked 不受常规 3 次失败上限限制（连续 4 次被锁：30/60/120/240s），
      // 超过 YUYAN_AUTO_SYNC_MAX_LEASE_WAIT_MS 后落入可恢复的 interrupted(target_locked_timeout)，释放租约后下次对账可恢复
      const recLeaseLong = await createRecordWithState(appExtra.sit, { commitSha: 'r212-long' });
      db.exec(\`
        CREATE TABLE IF NOT EXISTS central_target_locks (
          team_id TEXT NOT NULL,
          target_id INTEGER NOT NULL,
          request_id TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY(team_id, target_id)
        )
      \`);
      db.prepare('INSERT OR REPLACE INTO central_target_locks (team_id, target_id, request_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(ctx.teamId, appExtra.uat.id, 'long-lock', new Date(clock.now() + 10 * 60_000).toISOString(), new Date(clock.now()).toISOString());

      await autoSync.handleReleaseEffective({ record: recLeaseLong, requestContext: ctx });
      await clock.advanceBy(15_000);  // attempt 1 -> target_locked -> wait 30s
      await clock.advanceBy(30_000);  // attempt 2 -> wait 60s (total 90s)
      await clock.advanceBy(60_000);  // attempt 3 -> wait 120s (total 210s)
      await clock.advanceBy(120_000); // attempt 4 -> 仍未落 failed，继续等待 240s (受 500s 上限约束，第 4 次仍在 retry_wait)
      const runAfter4Locks = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: appExtra.sit.id, sourceRecordId: recLeaseLong.id,
      });
      // 继续推进超过 500s 上限 → 收口为 interrupted(target_locked_timeout)，绝非永久 failed
      await clock.advanceBy(300_000);
      const runAfterTimeout = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: appExtra.sit.id, sourceRecordId: recLeaseLong.id,
      });

      // 释放下游租约，再次执行启动对账 → 应从 interrupted(target_locked_timeout) 恢复并成功
      db.prepare('DELETE FROM central_target_locks WHERE target_id = ?').run(appExtra.uat.id);
      const recoverSummary = await autoSync.reconcileAutoSyncOnStartup();
      await clock.advanceBy(15_000);
      const runAfterRecover = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id, toStageId: stageId, sourceTargetId: appExtra.sit.id, sourceRecordId: recLeaseLong.id,
      });

      // R2-13：多团队隔离 —— 在 team-second 中建独立服务器与编排并从无团队上下文启动对账，验证各自团队严格隔离
      const ctx2 = { ...ctx, teamId: 'team-second' };
      const team2Info = await runRequestContext(ctx2, async () => {
        const sSit2 = await store.createServer({ name: 'SIT2', host: '10.10.0.1', port: 22, username: 'ops', authType: 'password', secret: 'p' });
        const sUat2 = await store.createServer({ name: 'UAT2', host: '10.10.0.2', port: 22, username: 'ops', authType: 'password', secret: 'p' });
        const iSit2 = await store.createNginxInstance(sSit2.id, { name: 'sit2-ngx', instanceType: 'external', defaultDeployRoot: '/www2/sit', defaultNginxConfPath: '/etc/nginx/sit2.conf' });
        const iUat2 = await store.createNginxInstance(sUat2.id, { name: 'uat2-ngx', instanceType: 'external', defaultDeployRoot: '/www2/uat', defaultNginxConfPath: '/etc/nginx/uat2.conf' });
        const tSit2 = await store.createTarget({
          projectId: 300, projectName: 'portal2', projectPath: 'fe/portal2', repositoryUrl: 'https://git.local/fe/portal2.git',
          defaultBranch: 'dev', envName: 'SIT', applicationKind: 'main', serverId: sSit2.id, nginxInstanceId: iSit2.id,
          deployRoot: '/www2/sit/portal2', nginxConfPath: '/etc/nginx/sit2.conf', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
        });
        const tUat2 = await store.createTarget({
          projectId: 300, projectName: 'portal2', projectPath: 'fe/portal2', repositoryUrl: 'https://git.local/fe/portal2.git',
          defaultBranch: 'uat', envName: 'UAT', applicationKind: 'main', serverId: sUat2.id, nginxInstanceId: iUat2.id,
          deployRoot: '/www2/uat/portal2', nginxConfPath: '/etc/nginx/uat2.conf', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
        });
        const p2 = await pStore.createPipeline({
          name: 'Team2-链路',
          stages: [
            { envLabel: 'SIT', serverId: sSit2.id, anchorTargetId: tSit2.id },
            { envLabel: 'UAT', serverId: sUat2.id, anchorTargetId: tUat2.id, syncMode: 'artifactSync', autoSync: true },
          ],
        });
        const rec2 = await createRecordWithState(tSit2, { commitSha: 'team2-sha' });
        return { pipelineId: p2.id, uatMainId: tUat2.id, recId: rec2.id };
      });
      // 模拟 server/index.mjs 在默认外部上下文调用 reconcileAutoSyncOnStartup()
      await runRequestContext({ accountId: 'legacy-disabled', userId: 'legacy-disabled', deviceId: 'legacy-device', teamId: 'legacy-team', role: 'viewer', client: 'desktop', legacy: true }, async () => {
        await autoSync.reconcileAutoSyncOnStartup();
      });
      await clock.advanceBy(15_000);
      const team2Runs = await runRequestContext(ctx2, () => runStore.listAutoSyncRuns(team2Info.pipelineId));
      const team2Dispatch = dispatched.find((d) => d.targetId === team2Info.uatMainId);

      const allRunsTeam1 = await runStore.listAutoSyncRuns(fx.pipeline.id, { limit: 100 });
      const danglingPending = allRunsTeam1.filter((r) => r.status === 'pending');

      autoSync.__resetAutoSyncForTests();
      return {
        runA2Status: runA2Final?.status,
        runA1Status: runA1Final?.status,
        dupRunsCount: dupRuns.length,
        dupRunStatus: dupRuns[0]?.status,
        orderV1Run,
        orderV2Status: orderV2Run?.status,
        runAfter4LocksStatus: runAfter4Locks?.status,
        runAfter4LocksAttempts: runAfter4Locks?.attempts,
        runAfterTimeoutStatus: runAfterTimeout?.status,
        runAfterTimeoutCode: runAfterTimeout?.errorCode,
        recoverReconciledCount: recoverSummary.reconciledCount,
        runAfterRecoverStatus: runAfterRecover?.status,
        runAfterRecoverKind: runAfterRecover?.triggerKind,
        team2RunStatus: team2Runs[0]?.status,
        team2DispatchTeamId: team2Dispatch?.teamId,
        danglingPendingCount: danglingPending.length,
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
    `,
    { YUYAN_AUTO_SYNC_MAX_LEASE_WAIT_MS: '500000' }
  );

  assert.equal(out.runA2Status, 'success', 'R2-6：supersede 抛错后新版本 v2 仍必须正常入队并执行成功');
  assert.equal(out.runA1Status, 'superseded', 'R2-6：flush 兜底清理应把残留旧 pending 行标为 superseded');
  assert.equal(out.dupRunsCount, 1, 'R2-7：重复 emit 仅写入 1 条 run');
  assert.equal(out.dupRunStatus, 'success');
  assert.equal(out.orderV1Run, null, 'R2-9：过时乱序 v1 不应插入残留 pending');
  assert.equal(out.orderV2Status, 'success', 'R2-9：当前线上 v2 正常同步成功');
  assert.equal(out.runAfter4LocksStatus, 'retry_wait', 'R2-12：target_locked 超过常规 3 次上限后仍保持等待，不误标 failed');
  assert.equal(out.runAfter4LocksAttempts, 4);
  assert.equal(out.runAfterTimeoutStatus, 'interrupted', 'R2-12：超过最大等待上限后收敛为可恢复 interrupted');
  assert.equal(out.runAfterTimeoutCode, 'target_locked_timeout');
  assert.equal(out.recoverReconciledCount, 1);
  assert.equal(out.runAfterRecoverStatus, 'success', 'R2-12：租约释放后对账可从 target_locked_timeout 恢复');
  assert.equal(out.runAfterRecoverKind, 'reconcile');
  assert.equal(out.team2RunStatus, 'success', 'R2-13：多团队对账各自独立成功');
  assert.equal(out.team2DispatchTeamId, 'team-second', 'R2-13：dispatch 阶段必须保持对应团队上下文');
  assert.equal(out.danglingPendingCount, 0, '任何路径结束后绝不应残留 pending 行');
});

test('R3-1a：去抖窗口内被另一进程启动收口标为 interrupted（且对方不对账）→ 本进程去抖到期后仍恢复执行并成功且仅调度一次', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-auto-sync-r3-1a-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const out = runSubprocessScript(
    root,
    `
    ${SHARED_SNIPPET}
    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture();
      const stageId = fx.pipeline.stages[1].id;
      const clock = createFakeClock(Date.parse('2026-12-15T10:30:00.000Z'));
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);

      const infoLogs = [];
      const origInfo = console.info;
      console.info = (...args) => {
        infoLogs.push(args.map((a) => String(a)).join(' '));
      };

      const scheduleCalls = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          scheduleCalls.push({ targetId: opts.targetId, operator: opts.body?.operator });
          const uatTarget = await store.getTarget(opts.targetId);
          const db = await store.getDeployDb();
          const srcVer = store.getCurrentVersionsByTarget(db, [fx.tSitMain.id]).get(fx.tSitMain.id);
          const uatRec = await createRecordWithState(uatTarget, {
            commitSha: srcVer.commitSha,
            operator: opts.body?.operator || '自动同步',
          });
          return {
            task: { persistentId: 'task-r3-1a-' + scheduleCalls.length, queued: false, currentStage: 'upload' },
            promise: Promise.resolve({ id: uatRec.id, status: 'success' }),
          };
        },
      });
      await setupMockPromotionSsh();

      const rec1 = await createRecordWithState(fx.tSitMain, { commitSha: 'r31a-sha-v1', operator: 'alice' });
      await autoSync.handleReleaseEffective({ record: rec1, requestContext: ctx });

      const runBeforeSweep = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id,
        toStageId: stageId,
        sourceTargetId: fx.tSitMain.id,
        sourceRecordId: rec1.id,
      });

      // 模拟另一进程打开共享 SQLite 触发全局收口，且不启用对账（YUYAN_AUTO_SYNC_RECONCILE_ENABLED=0）
      await runStore.markInterruptedAutoSyncRuns({ allTeams: true });
      const runAfterSweep = await runStore.getAutoSyncRun(runBeforeSweep.id);

      // 推进本进程去抖窗口到期：应原子恢复 interrupted -> pending（保留 trigger_kind=''）并执行成功
      await clock.advanceBy(15_000);
      await autoSync.__waitForAutoSyncIdleForTests();

      const runFinal = await runStore.getAutoSyncRun(runBeforeSweep.id);
      const db = await store.getDeployDb();
      const batchCount = Number(
        db.prepare('SELECT COUNT(1) AS cnt FROM deploy_promotion_batches WHERE pipeline_id = ?').get(fx.pipeline.id)?.cnt || 0
      );
      const uatVer = store.getCurrentVersionsByTarget(db, [fx.tUatMain.id]).get(fx.tUatMain.id);

      console.info = origInfo;
      autoSync.__resetAutoSyncForTests();
      __resetTestHooks();

      return {
        beforeSweepStatus: runBeforeSweep?.status,
        afterSweepStatus: runAfterSweep?.status,
        afterSweepCode: runAfterSweep?.errorCode,
        afterSweepPrior: runAfterSweep?.priorStatus,
        finalStatus: runFinal?.status,
        finalTriggerKind: runFinal?.triggerKind,
        scheduleCount: scheduleCalls.length,
        batchCount,
        uatCommitSha: uatVer?.commitSha,
        hasRecoverInfoLog: infoLogs.some((line) => line.includes('自动同步记录被其他进程启动收口为已中断，本进程内存任务仍有效，已恢复执行')),
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
    `,
    { YUYAN_AUTO_SYNC_RECONCILE_ENABLED: '0' }
  );

  assert.equal(out.beforeSweepStatus, 'pending');
  assert.equal(out.afterSweepStatus, 'interrupted');
  assert.equal(out.afterSweepCode, 'service_restarted');
  assert.equal(out.afterSweepPrior, 'pending');
  assert.equal(out.finalStatus, 'success', 'R3-1a：去抖窗口内被其他进程标为 interrupted 后，本进程到期应自动恢复并执行成功');
  assert.equal(out.finalTriggerKind, '', 'R3-1a：恢复回 pending 必须保留原 trigger_kind（不得改写为 reconcile）');
  assert.equal(out.scheduleCount, 1, 'R3-1a：只调度一次');
  assert.equal(out.batchCount, 1, 'R3-1a：只创建一次晋级批次');
  assert.equal(out.uatCommitSha, 'r31a-sha-v1', 'R3-1a：UAT 最终对齐 SIT 版本');
  assert.equal(out.hasRecoverInfoLog, true, 'R3-1a：恢复时应输出 info 日志');
});

test('R3-1b：pendingRecheck 场景 —— v1 运行中 v2 落库 pending 并登记 pendingRecheck，另一进程收口标 interrupted 后 v1 完成时 v2 仍成功同步', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-auto-sync-r3-1b-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const out = runSubprocessScript(
    root,
    `
    ${SHARED_SNIPPET}
    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture();
      const stageId = fx.pipeline.stages[1].id;
      const clock = createFakeClock(Date.parse('2026-12-15T10:35:00.000Z'));
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);

      const infoLogs = [];
      const origInfo = console.info;
      console.info = (...args) => {
        infoLogs.push(args.map((a) => String(a)).join(' '));
      };

      const scheduleCalls = [];
      let releaseV1 = null;

      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          const callNo = scheduleCalls.length + 1;
          scheduleCalls.push({ callNo, targetId: opts.targetId });
          if (callNo === 1) {
            const p = new Promise((resolve) => {
              releaseV1 = async () => {
                const uatTarget = await store.getTarget(opts.targetId);
                const uatRec = await createRecordWithState(uatTarget, { commitSha: 'r31b-sha-v1', operator: opts.body?.operator || '自动同步' });
                resolve({ id: uatRec.id, status: 'success' });
              };
            });
            return {
              task: { persistentId: 'task-r3-1b-1', queued: false, currentStage: 'upload' },
              promise: p,
            };
          }
          const uatTarget = await store.getTarget(opts.targetId);
          const uatRec = await createRecordWithState(uatTarget, { commitSha: 'r31b-sha-v2', operator: opts.body?.operator || '自动同步' });
          return {
            task: { persistentId: 'task-r3-1b-' + callNo, queued: false, currentStage: 'upload' },
            promise: Promise.resolve({ id: uatRec.id, status: 'success' }),
          };
        },
      });
      await setupMockPromotionSsh();

      // 1. 触发 v1 并推进去抖使 v1 进入 running（挂起等待手动释放）
      const rec1 = await createRecordWithState(fx.tSitMain, { commitSha: 'r31b-sha-v1', operator: 'alice' });
      await autoSync.handleReleaseEffective({ record: rec1, requestContext: ctx });
      await clock.advanceBy(15_000);

      // 2. v1 运行中发布 v2：落库 pending，并推进 15s 让 v2 在 prepareChainSlot 中登记为 pendingRecheck
      const rec2 = await createRecordWithState(fx.tSitMain, { commitSha: 'r31b-sha-v2', operator: 'bob' });
      await autoSync.handleReleaseEffective({ record: rec2, requestContext: ctx });
      await clock.advanceBy(15_000);

      const v2RunBeforeSweep = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id,
        toStageId: stageId,
        sourceTargetId: fx.tSitMain.id,
        sourceRecordId: rec2.id,
      });

      // 3. 模拟另一进程打开共享 DB 全局收口：把 v2 pending（以及 v1 running）标为 interrupted
      await runStore.markInterruptedAutoSyncRuns({ allTeams: true });
      const v2RunAfterSweep = await runStore.getAutoSyncRun(v2RunBeforeSweep.id);

      // 4. 释放 v1 完成 -> releaseChain 自动把 pendingRecheck(v2) 重新入队去抖
      await releaseV1();
      await autoSync.__waitForAutoSyncIdleForTests();

      // 5. 推进去抖 15s：v2 从 interrupted 原子恢复并完成同步
      await clock.advanceBy(15_000);
      await autoSync.__waitForAutoSyncIdleForTests();

      const v2RunFinal = await runStore.getAutoSyncRun(v2RunBeforeSweep.id);
      const db = await store.getDeployDb();
      const uatVer = store.getCurrentVersionsByTarget(db, [fx.tUatMain.id]).get(fx.tUatMain.id);

      console.info = origInfo;
      autoSync.__resetAutoSyncForTests();
      __resetTestHooks();

      return {
        v2BeforeSweepStatus: v2RunBeforeSweep?.status,
        v2AfterSweepStatus: v2RunAfterSweep?.status,
        v2AfterSweepCode: v2RunAfterSweep?.errorCode,
        v2FinalStatus: v2RunFinal?.status,
        v2FinalTriggerKind: v2RunFinal?.triggerKind,
        scheduleCount: scheduleCalls.length,
        uatCommitSha: uatVer?.commitSha,
        hasRecoverInfoLog: infoLogs.some((line) => line.includes('自动同步记录被其他进程启动收口为已中断，本进程内存任务仍有效，已恢复执行')),
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
    `,
    { YUYAN_AUTO_SYNC_RECONCILE_ENABLED: '0' }
  );

  assert.equal(out.v2BeforeSweepStatus, 'pending');
  assert.equal(out.v2AfterSweepStatus, 'interrupted');
  assert.equal(out.v2AfterSweepCode, 'service_restarted');
  assert.equal(out.v2FinalStatus, 'success', 'R3-1b：pendingRecheck 中的 v2 被其他进程收口为 interrupted 后仍应恢复并同步成功');
  assert.equal(out.v2FinalTriggerKind, '', 'R3-1b：应保留原 trigger_kind');
  assert.equal(out.scheduleCount, 2, 'R3-1b：v1 与 v2 各调度一次');
  assert.equal(out.uatCommitSha, 'r31b-sha-v2', 'R3-1b：UAT 最终对齐 v2 版本');
  assert.equal(out.hasRecoverInfoLog, true);
});

test('R3-1c：retry_wait 被另一进程收口为 interrupted 后本进程重试定时器仍继续重试并成功；源版本已变更则仍 superseded 不执行', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-auto-sync-r3-1c-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const out = runSubprocessScript(
    root,
    `
    ${SHARED_SNIPPET}
    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture();
      const stageId = fx.pipeline.stages[1].id;
      const clock = createFakeClock(Date.parse('2026-12-15T10:40:00.000Z'));
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);

      const infoLogs = [];
      const origInfo = console.info;
      console.info = (...args) => {
        infoLogs.push(args.map((a) => String(a)).join(' '));
      };

      const callsByTarget = new Map();
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          const targetId = opts.targetId;
          const next = (callsByTarget.get(targetId) || 0) + 1;
          callsByTarget.set(targetId, next);
          if (next === 1) {
            throw new DeployTargetBusyError('模拟目标短暂忙，触发 retry_wait');
          }
          const uatTarget = await store.getTarget(targetId);
          const uatRec = await createRecordWithState(uatTarget, {
            commitSha: targetId === fx.tUatMicroA.id ? 'r31c-a-v1' : 'r31c-b-v1',
            operator: opts.body?.operator || '自动同步',
          });
          return {
            task: { persistentId: 'task-r3-1c-' + targetId + '-' + next, queued: false, currentStage: 'upload' },
            promise: Promise.resolve({ id: uatRec.id, status: 'success' }),
          };
        },
      });
      await setupMockPromotionSsh();

      // 子场景 1（micro-a）：进入 retry_wait -> 另一进程标 interrupted -> 源版本未变 -> 重试恢复并成功
      const recA1 = await createRecordWithState(fx.tSitMicroA, { commitSha: 'r31c-a-v1', operator: 'alice' });
      // 子场景 2（micro-b）：进入 retry_wait -> 另一进程标 interrupted -> 源版本已变为 v2 -> 重试前检查应标 superseded 不执行
      const recB1 = await createRecordWithState(fx.tSitMicroB, { commitSha: 'r31c-b-v1', operator: 'alice' });

      await autoSync.handleReleaseEffective({ record: recA1, requestContext: ctx });
      await autoSync.handleReleaseEffective({ record: recB1, requestContext: ctx });
      await clock.advanceBy(15_000);
      await autoSync.__waitForAutoSyncIdleForTests();

      const runABeforeSweep = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id,
        toStageId: stageId,
        sourceTargetId: fx.tSitMicroA.id,
        sourceRecordId: recA1.id,
      });
      const runBBeforeSweep = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id,
        toStageId: stageId,
        sourceTargetId: fx.tSitMicroB.id,
        sourceRecordId: recB1.id,
      });

      // 模拟另一进程启动收口把两者都标为 interrupted
      await runStore.markInterruptedAutoSyncRuns({ allTeams: true });
      const runAAfterSweep = await runStore.getAutoSyncRun(runABeforeSweep.id);
      const runBAfterSweep = await runStore.getAutoSyncRun(runBBeforeSweep.id);

      // 仅更新 micro-b 线上版本为 v2（不触发本进程 handleReleaseEffective，验证 executeRetryAttempt 前置源版本校验）
      await createRecordWithState(fx.tSitMicroB, { commitSha: 'r31c-b-v2', operator: 'carol' });

      // 推进 30s 退避重试定时器到期
      await clock.advanceBy(30_000);
      await autoSync.__waitForAutoSyncIdleForTests();

      const runAFinal = await runStore.getAutoSyncRun(runABeforeSweep.id);
      const runBFinal = await runStore.getAutoSyncRun(runBBeforeSweep.id);
      const db = await store.getDeployDb();
      const uatAVer = store.getCurrentVersionsByTarget(db, [fx.tUatMicroA.id]).get(fx.tUatMicroA.id);
      const stateAfter = autoSync.__getAutoSyncStateForTests();

      console.info = origInfo;
      autoSync.__resetAutoSyncForTests();
      __resetTestHooks();

      return {
        runABeforeSweepStatus: runABeforeSweep?.status,
        runAAfterSweepStatus: runAAfterSweep?.status,
        runAFinalStatus: runAFinal?.status,
        runAFinalAttempts: runAFinal?.attempts,
        runAFinalTriggerKind: runAFinal?.triggerKind,
        uatACommitSha: uatAVer?.commitSha,
        microACalls: callsByTarget.get(fx.tUatMicroA.id) || 0,
        runBBeforeSweepStatus: runBBeforeSweep?.status,
        runBAfterSweepStatus: runBAfterSweep?.status,
        runBFinalStatus: runBFinal?.status,
        runBFinalCode: runBFinal?.errorCode,
        microBCalls: callsByTarget.get(fx.tUatMicroB.id) || 0,
        activeChainCount: stateAfter.activeChainCount,
        hasRecoverInfoLog: infoLogs.some((line) => line.includes('自动同步记录被其他进程启动收口为已中断，本进程内存任务仍有效，已恢复执行')),
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
    `,
    { YUYAN_AUTO_SYNC_RECONCILE_ENABLED: '0' }
  );

  assert.equal(out.runABeforeSweepStatus, 'retry_wait');
  assert.equal(out.runAAfterSweepStatus, 'interrupted');
  assert.equal(out.runAFinalStatus, 'success', 'R3-1c：retry_wait 被收口为 interrupted 后本进程重试定时器应原子认领并重试成功');
  assert.equal(out.runAFinalAttempts, 2);
  assert.equal(out.runAFinalTriggerKind, '', 'R3-1c：重试恢复应保留原 trigger_kind');
  assert.equal(out.uatACommitSha, 'r31c-a-v1');
  assert.equal(out.microACalls, 2);
  assert.equal(out.runBBeforeSweepStatus, 'retry_wait');
  assert.equal(out.runBAfterSweepStatus, 'interrupted');
  assert.equal(out.runBFinalStatus, 'superseded', 'R3-1c：源版本已变更时即使被标为 interrupted，重试前仍应标 superseded 不执行');
  assert.equal(out.runBFinalCode, 'SOURCE_VERSION_CHANGED');
  assert.equal(out.microBCalls, 1, 'R3-1c：源版本变更后不得发起第二次调度');
  assert.equal(out.activeChainCount, 0, 'R3-1c：完成后本地链锁应全部释放');
  assert.equal(out.hasRecoverInfoLog, true);
});

test('R3-1d：另一进程收口后启动对账已重认领为 pending，两进程同时 flush 竞争同一行时仅执行一次（startBatchPromotion 调用次数为 1）', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-auto-sync-r3-1d-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const out = runSubprocessScript(
    root,
    `
    ${SHARED_SNIPPET}
    // 加载独立的第二份服务模块实例模拟共享同一 SQLite 的进程 B（拥有独立的 debounceGroups / activeChains / 对账槽位）
    const autoSyncA = autoSync;
    const autoSyncB = await import('./server/services/deploy-auto-sync-service.mjs?instance=B');

    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture();
      const stageId = fx.pipeline.stages[1].id;
      const startMs = Date.parse('2026-12-15T10:45:00.000Z');

      function createClockForInstance() {
        let nowMs = startMs;
        let seq = 0;
        const timers = new Map();
        return {
          runtime: {
            now: () => nowMs,
            setTimeout(fn, ms) {
              const id = ++seq;
              timers.set(id, { id, fn, runAt: nowMs + Math.max(0, Number(ms || 0)) });
              return { id, unref() {} };
            },
            clearTimeout(handle) {
              if (handle?.id) timers.delete(handle.id);
            },
          },
          fireAllReady(targetMs) {
            const ready = [...timers.values()].filter((t) => t.runAt <= targetMs).sort((a, b) => a.runAt - b.runAt || a.id - b.id);
            for (const item of ready) {
              timers.delete(item.id);
              nowMs = item.runAt;
              item.fn();
            }
          },
        };
      }

      const clockA = createClockForInstance();
      const clockB = createClockForInstance();
      autoSyncA.__setAutoSyncRuntimeForTests(clockA.runtime);
      autoSyncB.__setAutoSyncRuntimeForTests(clockB.runtime);

      const scheduleCalls = [];
      const makeScheduler = (instanceName) => async (opts) => {
        scheduleCalls.push({ instanceName, targetId: opts.targetId });
        const uatTarget = await store.getTarget(opts.targetId);
        const uatRec = await createRecordWithState(uatTarget, {
          commitSha: 'r31d-sha-v1',
          operator: opts.body?.operator || '自动同步',
        });
        return {
          task: { persistentId: 'task-r3-1d-' + instanceName + '-' + scheduleCalls.length, queued: false, currentStage: 'upload' },
          promise: Promise.resolve({ id: uatRec.id, status: 'success' }),
        };
      };
      autoSyncA.configureAutoSync({ scheduleTargetTask: makeScheduler('A') });
      autoSyncB.configureAutoSync({ scheduleTargetTask: makeScheduler('B') });
      await setupMockPromotionSsh();

      // 1. 进程 A 触发发布，落库 pending 并挂入 A 的去抖窗口
      const rec1 = await createRecordWithState(fx.tSitMain, { commitSha: 'r31d-sha-v1', operator: 'alice' });
      await autoSyncA.handleReleaseEffective({ record: rec1, requestContext: ctx });
      const runInitial = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id,
        toStageId: stageId,
        sourceTargetId: fx.tSitMain.id,
        sourceRecordId: rec1.id,
      });

      // 2. 进程 B 启动：先全局收口把行标成 interrupted，再运行启动对账将其重认领为 pending 并挂入 B 的去抖窗口
      await runStore.markInterruptedAutoSyncRuns({ allTeams: true });
      const reconcileSummary = await autoSyncB.reconcileAutoSyncOnStartup();
      const runAfterBReclaim = await runStore.getAutoSyncRun(runInitial.id);

      // 3. 在同一时刻触发进程 A 与进程 B 的去抖 flush，两者同时竞争同一条 pending 行
      const targetMs = startMs + 15_000;
      clockA.fireAllReady(targetMs);
      clockB.fireAllReady(targetMs);
      await Promise.all([
        autoSyncA.__waitForAutoSyncIdleForTests(),
        autoSyncB.__waitForAutoSyncIdleForTests(),
      ]);

      const runFinal = await runStore.getAutoSyncRun(runInitial.id);
      const db = await store.getDeployDb();
      const batchCount = Number(
        db.prepare('SELECT COUNT(1) AS cnt FROM deploy_promotion_batches WHERE pipeline_id = ?').get(fx.pipeline.id)?.cnt || 0
      );
      const uatVer = store.getCurrentVersionsByTarget(db, [fx.tUatMain.id]).get(fx.tUatMain.id);
      const stateA = autoSyncA.__getAutoSyncStateForTests();
      const stateB = autoSyncB.__getAutoSyncStateForTests();

      autoSyncA.__resetAutoSyncForTests();
      autoSyncB.__resetAutoSyncForTests();
      __resetTestHooks();

      return {
        reconcileCount: reconcileSummary.reconciledCount,
        afterBReclaimStatus: runAfterBReclaim?.status,
        afterBReclaimKind: runAfterBReclaim?.triggerKind,
        finalStatus: runFinal?.status,
        scheduleCount: scheduleCalls.length,
        batchCount,
        uatCommitSha: uatVer?.commitSha,
        leakedSlotsA: stateA.activeReconcileSlotsCount,
        leakedSlotsB: stateB.activeReconcileSlotsCount,
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
    `
  );

  assert.equal(out.reconcileCount, 1);
  assert.equal(out.afterBReclaimStatus, 'pending', 'R3-1d：进程 B 启动对账已将该行重认领为 pending');
  assert.equal(out.afterBReclaimKind, 'reconcile');
  assert.equal(out.finalStatus, 'success', 'R3-1d：最终应成功完成');
  assert.equal(out.batchCount, 1, 'R3-1d：原子 pending→running 保证 startBatchPromotion 仅调用一次');
  assert.equal(out.scheduleCount, 1, 'R3-1d：目标任务仅调度一次');
  assert.equal(out.uatCommitSha, 'r31d-sha-v1');
  assert.equal(out.leakedSlotsA, 0, 'R3-1d：进程 A 不得泄漏对账槽位');
  assert.equal(out.leakedSlotsB, 0, 'R3-1d：进程 B 未抢到 pending 认领时也必须释放对账槽位');
});

test('R3-1e：interrupted 且 error_code 不属于可恢复集合时（去抖路径与重试路径）均不恢复', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-auto-sync-r3-1e-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const out = runSubprocessScript(
    root,
    `
    ${SHARED_SNIPPET}
    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture();
      const stageId = fx.pipeline.stages[1].id;
      const clock = createFakeClock(Date.parse('2026-12-15T10:50:00.000Z'));
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);

      const callsByTarget = new Map();
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          const targetId = opts.targetId;
          const next = (callsByTarget.get(targetId) || 0) + 1;
          callsByTarget.set(targetId, next);
          if (targetId === fx.tUatMicroA.id && next === 1) {
            throw new DeployTargetBusyError('首次忙触发 retry_wait');
          }
          const uatTarget = await store.getTarget(targetId);
          const uatRec = await createRecordWithState(uatTarget, {
            commitSha: 'r31e-unexpected',
            operator: opts.body?.operator || '自动同步',
          });
          return {
            task: { persistentId: 'task-r3-1e-' + targetId + '-' + next, queued: false, currentStage: 'upload' },
            promise: Promise.resolve({ id: uatRec.id, status: 'success' }),
          };
        },
      });
      await setupMockPromotionSsh();

      const db = await store.getDeployDb();

      // 路径 1（portal）：去抖窗口内被标为不可恢复的 interrupted(manual_abort)
      const recMain = await createRecordWithState(fx.tSitMain, { commitSha: 'r31e-main-v1', operator: 'alice' });
      await autoSync.handleReleaseEffective({ record: recMain, requestContext: ctx });
      const runMain = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id,
        toStageId: stageId,
        sourceTargetId: fx.tSitMain.id,
        sourceRecordId: recMain.id,
      });
      db.prepare("UPDATE deploy_auto_sync_runs SET status = 'interrupted', error_code = 'manual_abort', last_error = '人工终止' WHERE id = ?")
        .run(runMain.id);

      // 路径 2（micro-a）：首次执行进 retry_wait 后被标为不可恢复的 interrupted(manual_abort)
      const recMicroA = await createRecordWithState(fx.tSitMicroA, { commitSha: 'r31e-microa-v1', operator: 'alice' });
      await autoSync.handleReleaseEffective({ record: recMicroA, requestContext: ctx });

      // 推进 15s：portal 去抖到期不应恢复；micro-a 首次执行进入 retry_wait
      await clock.advanceBy(15_000);
      await autoSync.__waitForAutoSyncIdleForTests();

      const runMainAfterDebounce = await runStore.getAutoSyncRun(runMain.id);
      const runMicroA = await runStore.getAutoSyncRunByKey({
        pipelineId: fx.pipeline.id,
        toStageId: stageId,
        sourceTargetId: fx.tSitMicroA.id,
        sourceRecordId: recMicroA.id,
      });
      db.prepare("UPDATE deploy_auto_sync_runs SET status = 'interrupted', error_code = 'manual_abort', last_error = '人工终止' WHERE id = ?")
        .run(runMicroA.id);

      // 推进 30s：micro-a 重试定时器到期不应恢复，且释放本地链锁
      await clock.advanceBy(30_000);
      await autoSync.__waitForAutoSyncIdleForTests();

      const runMicroAAfterRetry = await runStore.getAutoSyncRun(runMicroA.id);
      const stateAfter = autoSync.__getAutoSyncStateForTests();

      autoSync.__resetAutoSyncForTests();
      __resetTestHooks();

      return {
        mainStatus: runMainAfterDebounce?.status,
        mainCode: runMainAfterDebounce?.errorCode,
        mainCalls: callsByTarget.get(fx.tUatMain.id) || 0,
        microABeforeCode: runMicroA?.status,
        microAStatus: runMicroAAfterRetry?.status,
        microACode: runMicroAAfterRetry?.errorCode,
        microACalls: callsByTarget.get(fx.tUatMicroA.id) || 0,
        activeChainCount: stateAfter.activeChainCount,
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(res));
    `,
    { YUYAN_AUTO_SYNC_RECONCILE_ENABLED: '0' }
  );

  assert.equal(out.mainStatus, 'interrupted', 'R3-1e：去抖路径遇到不可恢复 error_code 不应恢复');
  assert.equal(out.mainCode, 'manual_abort');
  assert.equal(out.mainCalls, 0, 'R3-1e：去抖路径不得调度');
  assert.equal(out.microABeforeCode, 'retry_wait');
  assert.equal(out.microAStatus, 'interrupted', 'R3-1e：重试路径遇到不可恢复 error_code 不应恢复');
  assert.equal(out.microACode, 'manual_abort');
  assert.equal(out.microACalls, 1, 'R3-1e：重试路径不得发起第二次调度');
  assert.equal(out.activeChainCount, 0, 'R3-1e：跳过后必须释放本地链锁');
});
