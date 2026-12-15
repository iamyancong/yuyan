import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * 在独立子进程中执行自动同步集成脚本（彻底隔离 SQLite、环境变量与测试钩子）。
 * @param {string} root - 临时目录
 * @param {string} source - ESM 脚本源码
 * @param {Record<string, string>} [extraEnv={}] - 额外环境变量
 * @returns {any} 脚本最后一行输出的 JSON 结果
 */
function runAutoSyncScript(root, source, extraEnv = {}) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DEPLOY_DATA_DIR: root,
      DEPLOY_DB_PATH: path.join(root, 'deploy.sqlite'),
      DEPLOY_SECRET_KEY: 'test-secret-auto-sync',
      YUYAN_ALLOW_TEST_HOOKS: '1',
      ...extraEnv,
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const lastLine = result.stdout.trim().split('\n').filter(Boolean).at(-1);
  return lastLine ? JSON.parse(lastLine) : null;
}

/** 测试共享头部代码片段：创建假时钟与标准 SIT/UAT 测试夹具。 */
const SHARED_HELPERS_SNIPPET = `
  import fs from 'node:fs/promises';
  import path from 'node:path';
  import { DatabaseSync } from 'node:sqlite';
  const store = await import('./server/services/deploy-store.mjs');
  const pStore = await import('./server/services/deploy-pipeline-store.mjs');
  const runStore = await import('./server/services/deploy-auto-sync-store.mjs');
  const resolver = await import('./server/services/deploy-pipeline-resolver.mjs');
  const autoSync = await import('./server/services/deploy-auto-sync-service.mjs');
  const hooks = await import('./server/services/deploy-release-hooks.mjs');
  const notifier = await import('./server/services/deploy-auto-sync-notifier.mjs');
  const { SshConnectionError, SSH_FAILURE_CODES } = await import('./server/services/ssh-errors.mjs');
  const { DeployTargetBusyError, DeployQueueFullError } = await import('./server/services/deploy-task-scheduler.mjs');
  const { __setTestHooks, __resetTestHooks } = await import('./server/services/test-hooks.mjs');
  const { runRequestContext } = await import('./server/services/request-context.mjs');

  const ctx = { accountId: 'a1', userId: 'u1', deviceId: 'd1', teamId: 'team-auto', role: 'admin', client: 'desktop' };

  function createFakeClock(startMs = 1_700_000_000_000) {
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
      scheduledDelays,
      pendingCount: () => timers.size,
      advanceBy,
    };
  }

  async function seedSitUatFixture({ stageAutoSync = true, stageSyncMode = 'artifactSync' } = {}) {
    const sSit = await store.createServer({ name: 'SIT', host: '10.8.0.1', port: 22, username: 'ops', authType: 'password', secret: 'p' });
    const sUat = await store.createServer({ name: 'UAT', host: '10.8.0.2', port: 22, username: 'ops', authType: 'password', secret: 'p' });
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

    const pipeline = await pStore.createPipeline({
      name: 'SIT-UAT-主链路',
      stages: [
        { envLabel: 'SIT', serverId: sSit.id, anchorTargetId: tSitMain.id, autoSync: true },
        { envLabel: 'UAT', serverId: sUat.id, anchorTargetId: tUatMain.id, syncMode: stageSyncMode, autoSync: stageAutoSync },
      ],
    });

    return { sSit, sUat, iSit, iUat, tSitMain, tUatMain, tSitMicroA, tUatMicroA, tSitMicroB, tUatMicroB, pipeline };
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
    if (releaseState) {
      db.prepare('UPDATE deploy_records SET release_state = ?, release_state_at = ? WHERE id = ?')
        .run(releaseState, new Date().toISOString(), rec.id);
    }
    return store.getRecord(rec.id);
  }
`;

test('B1/B4 迁移幂等、旧库升级、默认值、updatePipeline/upsertPipelineOverride 保留与重启中断收口', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-auto-sync-b1-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 1. 先构造不含 auto_sync 列与 deploy_auto_sync_runs 表的旧库，然后启动两次验证幂等迁移
  const step1 = runAutoSyncScript(root, `
    ${SHARED_HELPERS_SNIPPET}
    const rawDb = new DatabaseSync(process.env.DEPLOY_DB_PATH);
    rawDb.exec(\`
      CREATE TABLE deploy_pipelines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        team_id TEXT NOT NULL DEFAULT 'legacy-team',
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE deploy_pipeline_stages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        team_id TEXT NOT NULL DEFAULT 'legacy-team',
        pipeline_id INTEGER NOT NULL,
        stage_order INTEGER NOT NULL,
        env_label TEXT NOT NULL,
        server_id INTEGER NOT NULL,
        anchor_target_id INTEGER NOT NULL,
        sync_mode TEXT NOT NULL DEFAULT 'artifactSync',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE deploy_pipeline_overrides (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        team_id TEXT NOT NULL DEFAULT 'legacy-team',
        pipeline_id INTEGER NOT NULL,
        source_target_id INTEGER NOT NULL,
        to_stage_id INTEGER NOT NULL,
        target_id INTEGER,
        sync_mode TEXT NOT NULL DEFAULT '',
        excluded INTEGER NOT NULL DEFAULT 0,
        custom_relative_path TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    \`);
    rawDb.close();

    const db = await store.getDeployDb();
    const stageCols = db.prepare("PRAGMA table_info('deploy_pipeline_stages')").all().map((c) => c.name);
    const overrideCols = db.prepare("PRAGMA table_info('deploy_pipeline_overrides')").all().map((c) => c.name);
    const hasRunsTable = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='deploy_auto_sync_runs'").get());

    const out = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const created = fx.pipeline;

      // 首阶段即使传入 autoSync=true 也恒为 false
      const stage0Auto = created.stages[0].autoSync;
      const stage1Auto = created.stages[1].autoSync;

      // updatePipeline 不传 autoSync 时必须保留原值（兼容旧客户端）
      const updatedKeep = await pStore.updatePipeline(created.id, {
        name: 'SIT-UAT-保留原值',
        stages: [
          { id: created.stages[0].id, envLabel: 'SIT', serverId: fx.sSit.id, anchorTargetId: fx.tSitMain.id },
          { id: created.stages[1].id, envLabel: 'UAT', serverId: fx.sUat.id, anchorTargetId: fx.tUatMain.id, syncMode: 'artifactSync' },
        ],
      });

      // upsertPipelineOverride 三态、非法值归一与未传保留
      const ovOn = await pStore.upsertPipelineOverride(created.id, {
        sourceTargetId: fx.tSitMicroA.id,
        toStageId: created.stages[1].id,
        autoSync: 'on',
      });
      const ovKeep = await pStore.upsertPipelineOverride(created.id, {
        sourceTargetId: fx.tSitMicroA.id,
        toStageId: created.stages[1].id,
        syncMode: 'artifactSync',
      });
      const ovOff = await pStore.upsertPipelineOverride(created.id, {
        sourceTargetId: fx.tSitMicroA.id,
        toStageId: created.stages[1].id,
        autoSync: 'off',
      });
      const ovInvalid = await pStore.upsertPipelineOverride(created.id, {
        sourceTargetId: fx.tSitMicroA.id,
        toStageId: created.stages[1].id,
        autoSync: 'invalid-val',
      });

      // 矩阵行暴露有效 autoSync 与 override.autoSync
      await pStore.upsertPipelineOverride(created.id, {
        sourceTargetId: fx.tSitMicroA.id,
        toStageId: created.stages[1].id,
        autoSync: 'off',
      });
      const matrix = await resolver.buildPipelineMatrix(created.id);
      const rowMain = matrix.rows.find((r) => r.sourceTarget.id === fx.tSitMain.id);
      const rowMicroA = matrix.rows.find((r) => r.sourceTarget.id === fx.tSitMicroA.id);

      // 插入非终态 run（pending / running / retry_wait）与终态 run（success），供下一次重启验证收口
      const r1 = await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: created.id, toStageId: created.stages[1].id, sourceTargetId: fx.tSitMain.id, sourceRecordId: 901, status: 'pending',
      });
      const r2 = await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: created.id, toStageId: created.stages[1].id, sourceTargetId: fx.tSitMicroA.id, sourceRecordId: 902, status: 'running',
      });
      const r3 = await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: created.id, toStageId: created.stages[1].id, sourceTargetId: fx.tSitMicroB.id, sourceRecordId: 903, status: 'retry_wait',
      });
      const r4 = await runStore.insertAutoSyncRunIfAbsent({
        pipelineId: created.id, toStageId: created.stages[1].id, sourceTargetId: fx.tSitMain.id, sourceRecordId: 904, status: 'success',
      });

      return {
        stageCols,
        overrideCols,
        hasRunsTable,
        stage0Auto,
        stage1Auto,
        updatedKeepStage1Auto: updatedKeep.stages[1].autoSync,
        ovOn: ovOn.autoSync,
        ovKeep: ovKeep.autoSync,
        ovOff: ovOff.autoSync,
        ovInvalid: ovInvalid.autoSync,
        rowMainAutoSync: rowMain.autoSync,
        rowMicroAAutoSync: rowMicroA.autoSync,
        rowMicroAOverrideAutoSync: rowMicroA.override.autoSync,
        pipelineId: created.id,
        runIds: [r1.run.id, r2.run.id, r3.run.id, r4.run.id],
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  assert.ok(step1.stageCols.includes('auto_sync'));
  assert.ok(step1.overrideCols.includes('auto_sync'));
  assert.equal(step1.hasRunsTable, true);
  assert.equal(step1.stage0Auto, false, '首阶段 autoSync 必须恒为 false');
  assert.equal(step1.stage1Auto, true);
  assert.equal(step1.updatedKeepStage1Auto, true, 'updatePipeline 不传 autoSync 必须保留原值');
  assert.equal(step1.ovOn, 'on');
  assert.equal(step1.ovKeep, 'on', 'upsertPipelineOverride 不传 autoSync 必须保留已有值');
  assert.equal(step1.ovOff, 'off');
  assert.equal(step1.ovInvalid, '', '非法 override autoSync 必须归一为空串');
  assert.equal(step1.rowMainAutoSync, true);
  assert.equal(step1.rowMicroAAutoSync, false);
  assert.equal(step1.rowMicroAOverrideAutoSync, 'off');

  // 2. 模拟进程重启再次初始化同一数据库：验证迁移二次幂等 + 非终态 run 自动收口为 interrupted(service_restarted)
  const step2 = runAutoSyncScript(root, `
    ${SHARED_HELPERS_SNIPPET}
    const out = await runRequestContext(ctx, async () => {
      await store.getDeployDb();
      const runs = await Promise.all(${JSON.stringify(step1.runIds)}.map((id) => runStore.getAutoSyncRun(id)));
      const pipeline = await pStore.getPipeline(${step1.pipelineId});
      return {
        runs: runs.map((r) => ({ id: r.id, status: r.status, errorCode: r.errorCode })),
        stage0LastRun: pipeline.stages[0].autoSyncLastRun,
        stage1LastRun: pipeline.stages[1].autoSyncLastRun,
      };
    });
    store.closeDeployDb();
    console.log(JSON.stringify(out));
  `);

  assert.equal(step2.runs[0].status, 'interrupted');
  assert.equal(step2.runs[0].errorCode, 'service_restarted');
  assert.equal(step2.runs[1].status, 'interrupted');
  assert.equal(step2.runs[1].errorCode, 'service_restarted');
  assert.equal(step2.runs[2].status, 'interrupted');
  assert.equal(step2.runs[2].errorCode, 'service_restarted');
  assert.equal(step2.runs[3].status, 'success', '终态 success run 不得被重启收口改写');
  assert.equal(step2.stage0LastRun, null, '首阶段无入边，autoSyncLastRun 恒为 null');
  assert.ok(step2.stage1LastRun && step2.stage1LastRun.sourceRecordId > 0, 'getPipeline 应带出 stage.autoSyncLastRun');
});

test('B3 触发矩阵：releaseState/action/status 过滤、override×边开关、全局熔断与 rebuildCommit 跳过日志', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-auto-sync-matrix-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runAutoSyncScript(root, `
    ${SHARED_HELPERS_SNIPPET}
    const clock = createFakeClock();
    const scheduled = [];

    const res = await runRequestContext(ctx, async () => {
      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          scheduled.push({ targetId: opts.targetId, action: opts.action, operator: opts.body?.operator });
          return {
            task: { persistentId: 'task-' + scheduled.length, queued: false, currentStage: 'validate' },
            promise: Promise.resolve({ id: 5000 + scheduled.length, status: 'success' }),
          };
        },
      });

      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const stageId = fx.pipeline.stages[1].id;

      // 1. 各类不合规记录均不得触发
      const badRecords = [
        await createRecordWithState(fx.tSitMain, { commitSha: 'bad1', action: 'rollback', status: 'success', releaseState: 'effective' }),
        await createRecordWithState(fx.tSitMain, { commitSha: 'bad2', action: 'undoRollback', status: 'success', releaseState: 'effective' }),
        await createRecordWithState(fx.tSitMain, { commitSha: 'bad3', action: 'promote', status: 'success', releaseState: 'effective' }),
        await createRecordWithState(fx.tSitMain, { commitSha: 'bad4', action: 'deploy', status: 'success', releaseState: 'reload_unknown' }),
        await createRecordWithState(fx.tSitMain, { commitSha: 'bad5', action: 'deploy', status: 'success', releaseState: '' }),
        await createRecordWithState(fx.tSitMain, { commitSha: 'bad6', action: 'deploy', status: 'failed', releaseState: 'effective' }),
      ];
      for (const rec of badRecords) {
        await autoSync.handleReleaseEffective({ record: rec, requestContext: ctx });
      }
      await clock.advanceBy(20_000);
      const countAfterBad = scheduled.length;

      // 2. 熔断关闭不触发且不写 SIT 日志
      process.env.YUYAN_AUTO_SYNC_ENABLED = 'false';
      const recBreaker = await createRecordWithState(fx.tSitMain, { commitSha: 'brk1', action: 'deploy', status: 'success', releaseState: 'effective' });
      await autoSync.handleReleaseEffective({ record: recBreaker, requestContext: ctx });
      await clock.advanceBy(20_000);
      const countAfterBreaker = scheduled.length;
      const breakerLogs = (await store.getRecord(recBreaker.id)).logs;
      process.env.YUYAN_AUTO_SYNC_ENABLED = 'true';

      // 3. deploy + effective 触发；reconciled 触发
      const recEff = await createRecordWithState(fx.tSitMain, { commitSha: 'eff1', action: 'deploy', status: 'success', releaseState: 'effective', operator: '张三' });
      await autoSync.handleReleaseEffective({ record: recEff, requestContext: ctx });
      await clock.advanceBy(20_000);
      const countAfterEff = scheduled.length;

      const recRecon = await createRecordWithState(fx.tSitMain, { commitSha: 'rec1', action: 'deploy', status: 'success', releaseState: 'reconciled', operator: '李四' });
      await autoSync.handleReleaseEffective({ record: recRecon, requestContext: ctx });
      await clock.advanceBy(20_000);
      const countAfterRecon = scheduled.length;

      // 4. 边开启 + override=off -> 不触发
      await pStore.upsertPipelineOverride(fx.pipeline.id, { sourceTargetId: fx.tSitMicroA.id, toStageId: stageId, autoSync: 'off' });
      const recOvOff = await createRecordWithState(fx.tSitMicroA, { commitSha: 'off1', action: 'deploy', status: 'success', releaseState: 'effective' });
      await autoSync.handleReleaseEffective({ record: recOvOff, requestContext: ctx });
      await clock.advanceBy(20_000);
      const countAfterOvOff = scheduled.length;

      // 5. 边关闭 + override=on -> 触发；边关闭 + override='' -> 不触发
      await pStore.updatePipeline(fx.pipeline.id, {
        name: fx.pipeline.name,
        stages: [
          { id: fx.pipeline.stages[0].id, envLabel: 'SIT', serverId: fx.sSit.id, anchorTargetId: fx.tSitMain.id },
          { id: stageId, envLabel: 'UAT', serverId: fx.sUat.id, anchorTargetId: fx.tUatMain.id, syncMode: 'artifactSync', autoSync: false },
        ],
      });
      await pStore.upsertPipelineOverride(fx.pipeline.id, { sourceTargetId: fx.tSitMicroA.id, toStageId: stageId, autoSync: 'on' });
      const recOvOn = await createRecordWithState(fx.tSitMicroA, { commitSha: 'on1', action: 'deploy', status: 'success', releaseState: 'effective' });
      const recInheritOff = await createRecordWithState(fx.tSitMicroB, { commitSha: 'inh1', action: 'deploy', status: 'success', releaseState: 'effective' });
      await autoSync.handleReleaseEffective({ record: recOvOn, requestContext: ctx });
      await autoSync.handleReleaseEffective({ record: recInheritOff, requestContext: ctx });
      await clock.advanceBy(20_000);
      const countAfterOvOn = scheduled.length;

      // 6. rebuildCommit 模式跳过且 SIT 日志写原因
      await pStore.upsertPipelineOverride(fx.pipeline.id, { sourceTargetId: fx.tSitMicroB.id, toStageId: stageId, autoSync: 'on', syncMode: 'rebuildCommit' });
      const recRebuild = await createRecordWithState(fx.tSitMicroB, { commitSha: 'rb1', action: 'deploy', status: 'success', releaseState: 'effective' });
      await autoSync.handleReleaseEffective({ record: recRebuild, requestContext: ctx });
      await clock.advanceBy(20_000);
      const countAfterRebuild = scheduled.length;
      const rebuildLogs = (await store.getRecord(recRebuild.id)).logs.map((l) => l.message);

      autoSync.__resetAutoSyncForTests();
      return {
        countAfterBad,
        countAfterBreaker,
        breakerLogsCount: breakerLogs.length,
        countAfterEff,
        countAfterRecon,
        countAfterOvOff,
        countAfterOvOn,
        countAfterRebuild,
        rebuildLogs,
        scheduled,
      };
    });
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.countAfterBad, 0, '非 deploy/effective/success 记录不得触发');
  assert.equal(out.countAfterBreaker, 0, '全局熔断关闭时不得触发');
  assert.equal(out.breakerLogsCount, 1, '全局熔断关闭时不得向 SIT 记录写额外日志');
  assert.equal(out.countAfterEff, 1, 'deploy + effective 应触发');
  assert.equal(out.countAfterRecon, 2, 'deploy + reconciled 应触发');
  assert.equal(out.countAfterOvOff, 2, '边开 + override=off 不得触发');
  assert.equal(out.countAfterOvOn, 3, '边关 + override=on 应触发，继承关闭的不触发');
  assert.equal(out.countAfterRebuild, 3, 'rebuildCommit 不得调度');
  assert.ok(
    out.rebuildLogs.some((m) => m.includes('自动同步已跳过') && m.includes('同 Commit 重新构建')),
    `rebuildCommit 跳过应在 SIT 记录写明原因：${out.rebuildLogs.join(' | ')}`
  );
  assert.equal(out.scheduled[0].operator, '自动同步（触发人：张三）');
  assert.equal(out.scheduled[1].operator, '自动同步（触发人：李四）');
});

test('B3 幂等去重、固定窗口去抖合批（不顺延）、执行前重读回滚跳过、已对齐 skipped、UAT autoSyncNote 与 SIT 触发日志', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-auto-sync-debounce-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runAutoSyncScript(root, `
    ${SHARED_HELPERS_SNIPPET}
    const clock = createFakeClock();
    const batchesObserved = [];
    const uatEmitLogs = [];

    const res = await runRequestContext(ctx, async () => {
      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const stageId = fx.pipeline.stages[1].id;

      // 构造执行 runner 的假调度器（会真实调用 runner 以验证 executePreparedPromotion 的 autoSyncNote，但用 mock SSH 不连真实服务器）
      const tempDist = path.join(process.env.DEPLOY_DATA_DIR, 'fake-dist');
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
          cb(null, {
            fastPut(_l, _r, done) { done(null); },
            end() {},
          });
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

      const scheduledCalls = [];
      const scheduledPromises = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          const callLogs = [];
          scheduledCalls.push({ targetId: opts.targetId, operator: opts.body?.operator, callLogs });
          const emit = {
            stage() {},
            log(level, message, stage) { callLogs.push({ level, message, stage }); uatEmitLogs.push(message); },
            result() {},
            error() {},
          };
          const promise = opts.runner(new AbortController().signal, emit);
          scheduledPromises.push(promise);
          return {
            task: { persistentId: 't-' + scheduledCalls.length, queued: false, currentStage: 'validate' },
            promise,
          };
        },
      });

      // 1. 固定窗口去抖：t=0 发 microA v1，t=10s 发 microA v2 与 microB v1 -> t=15s 必须到期（不顺延到 t=25s），合并成 1 个 batch，microA 只发 v2
      const recA1 = await createRecordWithState(fx.tSitMicroA, { commitSha: 'shaA1', operator: '王五' });
      await autoSync.handleReleaseEffective({ record: recA1, requestContext: ctx });
      await clock.advanceBy(10_000);
      const recA2 = await createRecordWithState(fx.tSitMicroA, { commitSha: 'shaA2', operator: '王五' });
      const recB1 = await createRecordWithState(fx.tSitMicroB, { commitSha: 'shaB1', operator: '王五' });
      await autoSync.handleReleaseEffective({ record: recA2, requestContext: ctx });
      await autoSync.handleReleaseEffective({ record: recB1, requestContext: ctx });

      // 再推进 5s（合计 15s）窗口立即到期，不顺延
      await clock.advanceBy(5_000);
      await Promise.allSettled(scheduledPromises);
      await autoSync.__waitForAutoSyncIdleForTests();
      const batchesAfterFirstWindow = await pStore.listPromotionBatches(fx.pipeline.id, 10);
      const runsAfterFirstWindow = await runStore.listAutoSyncRuns(fx.pipeline.id);
      const sitA2Logs = (await store.getRecord(recA2.id)).logs.map((l) => l.message);
      const uatMicroARecord = await store.getLatestSuccessfulRecord(fx.tUatMicroA.id);
      const uatMicroALogs = (await store.getRecord(uatMicroARecord.id)).logs.map((l) => l.message);

      // 2. 幂等：同一个 recA2 再次触发 -> 绝不重复调度
      const callsBeforeDup = scheduledCalls.length;
      await autoSync.handleReleaseEffective({ record: recA2, requestContext: ctx });
      await clock.advanceBy(15_000);
      const callsAfterDup = scheduledCalls.length;

      // 3. 窗口内源被回滚 -> 执行前重读发现最新记录是 rollback，跳过不调度
      const recMainV1 = await createRecordWithState(fx.tSitMain, { commitSha: 'mainV1', operator: '赵六' });
      await autoSync.handleReleaseEffective({ record: recMainV1, requestContext: ctx });
      await clock.advanceBy(5_000);
      await createRecordWithState(fx.tSitMain, { commitSha: 'mainOld', action: 'rollback', status: 'success', releaseState: 'effective', operator: '赵六' });
      await clock.advanceBy(10_000);
      const callsAfterRollback = scheduledCalls.length;
      const rollbackSkipLogs = (await store.getRecord(recMainV1.id)).logs.map((l) => l.message);

      // 4. 下游已对齐相同 commit -> run 标 skipped，不调度
      await createRecordWithState(fx.tUatMain, { commitSha: 'aligned99', action: 'deploy', status: 'success', releaseState: 'effective' });
      const recAligned = await createRecordWithState(fx.tSitMain, { commitSha: 'aligned99', action: 'deploy', status: 'success', releaseState: 'effective' });
      await autoSync.handleReleaseEffective({ record: recAligned, requestContext: ctx });
      await clock.advanceBy(15_000);
      const callsAfterAligned = scheduledCalls.length;
      const alignedRuns = (await runStore.listAutoSyncRuns(fx.pipeline.id)).filter((r) => r.sourceRecordId === recAligned.id);

      __resetTestHooks();
      autoSync.__resetAutoSyncForTests();

      return {
        batchCount: batchesAfterFirstWindow.length,
        firstBatchItemCount: batchesAfterFirstWindow[0]?.items?.length || 0,
        firstBatchOperator: batchesAfterFirstWindow[0]?.operator || '',
        firstBatchId: batchesAfterFirstWindow[0]?.id || '',
        firstBatchSourceRecords: (batchesAfterFirstWindow[0]?.items || []).map((i) => i.sourceRecordId).sort((a, b) => a - b),
        expectedMergedSourceRecords: [recA2.id, recB1.id].sort((a, b) => a - b),
        firstRunsStatuses: runsAfterFirstWindow.map((r) => r.status),
        sitA2Logs,
        uatEmitLogs,
        uatMicroALogs,
        recA2Id: recA2.id,
        callsBeforeDup,
        callsAfterDup,
        callsAfterRollback,
        rollbackSkipLogs,
        callsAfterAligned,
        alignedRunStatus: alignedRuns[0]?.status || '',
      };
    });
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.batchCount, 1, '窗口内多个不同目标必须合并进同一个 batch');
  assert.equal(out.firstBatchItemCount, 2, 'microA 去重保留最新 + microB 合并共 2 项');
  assert.deepEqual(out.firstBatchSourceRecords, out.expectedMergedSourceRecords, 'microA 必须使用最新记录 recA2');
  assert.equal(out.firstBatchOperator, '自动同步（触发人：王五）');
  // #74 触发即落库：窗口内 recA1 触发时即写入 pending，recA2 到达后将 recA1 标为 superseded，最终 3 条分别为 recB1/recA2(success) 与 recA1(superseded)
  assert.deepEqual(out.firstRunsStatuses, ['success', 'success', 'superseded']);
  assert.ok(
    out.sitA2Logs.some((m) => m.includes(`已触发自动同步 UAT（${out.firstBatchId}）`)),
    `SIT 日志应追加触发批次号：${out.sitA2Logs.join(' | ')}`
  );
  assert.ok(
    out.uatEmitLogs.some((m) => m.includes('本次由自动同步触发') && m.includes(`#${out.recA2Id}`) && m.includes('王五')),
    `UAT emit 日志应含 autoSyncNote：${out.uatEmitLogs.join(' | ')}`
  );
  assert.ok(
    out.uatMicroALogs.some((m) => m.includes('本次由自动同步触发') && m.includes(`#${out.recA2Id}`)),
    `UAT 持久化记录日志应含 autoSyncNote：${out.uatMicroALogs.join(' | ')}`
  );
  assert.equal(out.callsAfterDup, out.callsBeforeDup, '相同 source_record_id 触发两次不得重复调度');
  assert.equal(out.callsAfterRollback, out.callsBeforeDup, '窗口内源被回滚不得调度');
  assert.ok(out.rollbackSkipLogs.some((m) => m.includes('自动同步已跳过')));
  assert.equal(out.callsAfterAligned, out.callsBeforeDup, '下游已对齐不得调度');
  assert.equal(out.alignedRunStatus, 'skipped');
});

test('B3 重试与终态分类：DEPLOY_TARGET_BUSY/SSH 指数退避重试、超限 failed、逻辑错不重试、SOURCE_VERSION_CHANGED→superseded、清理门禁→needs_confirmation、listener 异常隔离', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-auto-sync-retry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runAutoSyncScript(root, `
    ${SHARED_HELPERS_SNIPPET}
    const clock = createFakeClock();
    const events = [];
    const unsubNotifier = notifier.registerAutoSyncNotifier((ev) => events.push(ev));

    const res = await runRequestContext(ctx, async () => {
      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const stageId = fx.pipeline.stages[1].id;

      let nextBehavior = () => ({ ok: true });
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => nextBehavior(opts),
      });

      // 1. 第一次 DEPLOY_TARGET_BUSY，第二次成功 -> success, attempts=2, 退避 30000ms
      let busyCount = 0;
      const busyDelaysStart = clock.scheduledDelays.length;
      nextBehavior = () => {
        busyCount += 1;
        if (busyCount === 1) throw new DeployTargetBusyError(fx.tUatMain.id, { action: 'deploy', operator: 'other' });
        return {
          task: { persistentId: 'ok-after-busy', queued: false, currentStage: 'validate' },
          promise: Promise.resolve({ id: 7001, status: 'success' }),
        };
      };
      const recBusy = await createRecordWithState(fx.tSitMain, { commitSha: 'busy1' });
      await autoSync.handleReleaseEffective({ record: recBusy, requestContext: ctx });
      await clock.advanceBy(15_000);
      const busyMidRun = (await runStore.listAutoSyncRuns(fx.pipeline.id)).find((r) => r.sourceRecordId === recBusy.id);
      await clock.advanceBy(30_000);
      const busyFinalRun = (await runStore.listAutoSyncRuns(fx.pipeline.id)).find((r) => r.sourceRecordId === recBusy.id);
      const busyDelays = clock.scheduledDelays.slice(busyDelaysStart);

      // 2. SSH 连接错误连续失败超过 MAX_RETRIES(=3)：退避 30s/60s/120s，attempts=4，最终 failed
      const sshDelaysStart = clock.scheduledDelays.length;
      nextBehavior = () => ({
        task: { persistentId: 'ssh-fail', queued: false, currentStage: 'upload' },
        promise: Promise.reject(new SshConnectionError(SSH_FAILURE_CODES.timeout, { serverName: 'UAT', host: '10.8.0.2' })),
      });
      const recSsh = await createRecordWithState(fx.tSitMicroA, { commitSha: 'ssh1' });
      await autoSync.handleReleaseEffective({ record: recSsh, requestContext: ctx });
      await clock.advanceBy(15_000); // attempt 1 -> retry_wait 30s
      await clock.advanceBy(30_000); // attempt 2 -> retry_wait 60s
      await clock.advanceBy(60_000); // attempt 3 -> retry_wait 120s
      await clock.advanceBy(120_000); // attempt 4 -> failed
      const sshFinalRun = (await runStore.listAutoSyncRuns(fx.pipeline.id)).find((r) => r.sourceRecordId === recSsh.id);
      const sshDelays = clock.scheduledDelays.slice(sshDelaysStart);

      // 3. 普通 Error 逻辑错误不重试 -> failed, attempts=1
      let plainCalls = 0;
      nextBehavior = () => {
        plainCalls += 1;
        return {
          task: { persistentId: 'plain-err', queued: false, currentStage: 'upload' },
          promise: Promise.reject(new Error('构建产物缺失')),
        };
      };
      const recPlain = await createRecordWithState(fx.tSitMicroB, { commitSha: 'plain1' });
      await autoSync.handleReleaseEffective({ record: recPlain, requestContext: ctx });
      await clock.advanceBy(15_000);
      const plainRun = (await runStore.listAutoSyncRuns(fx.pipeline.id)).find((r) => r.sourceRecordId === recPlain.id);

      // 4. SOURCE_VERSION_CHANGED -> superseded（以及重试前源版本已变更 -> superseded）
      nextBehavior = () => ({
        task: { persistentId: 'ver-changed', queued: false, currentStage: 'validate' },
        promise: Promise.reject(Object.assign(new Error('源版本漂移'), { code: 'SOURCE_VERSION_CHANGED', status: 409 })),
      });
      const recDrift = await createRecordWithState(fx.tSitMain, { commitSha: 'drift1' });
      await autoSync.handleReleaseEffective({ record: recDrift, requestContext: ctx });
      await clock.advanceBy(15_000);
      const driftRun = (await runStore.listAutoSyncRuns(fx.pipeline.id)).find((r) => r.sourceRecordId === recDrift.id);

      // 5. cleanReplace 清理门禁错误 -> needs_confirmation 且不重试
      let gateCalls = 0;
      nextBehavior = () => {
        gateCalls += 1;
        return {
          task: { persistentId: 'gate-err', queued: false, currentStage: 'upload' },
          promise: Promise.reject(
            Object.assign(new Error('该共享根目录此前未确认过清理范围，请先前往界面确认发布一次'), {
              code: 'first_confirmation_required',
              cleanupGate: true,
            })
          ),
        };
      };
      const recGate = await createRecordWithState(fx.tSitMicroA, { commitSha: 'gate1' });
      await autoSync.handleReleaseEffective({ record: recGate, requestContext: ctx });
      await clock.advanceBy(15_000);
      const gateRun = (await runStore.listAutoSyncRuns(fx.pipeline.id)).find((r) => r.sourceRecordId === recGate.id);

      // 6. 重试等待期间源目标已发新版本 -> 重试前检查到版本变更直接标 superseded 不再调度
      let retrySupersededCalls = 0;
      nextBehavior = () => {
        retrySupersededCalls += 1;
        throw new DeployQueueFullError(7, 20);
      };
      const recSup1 = await createRecordWithState(fx.tSitMicroB, { commitSha: 'sup1' });
      await autoSync.handleReleaseEffective({ record: recSup1, requestContext: ctx });
      await clock.advanceBy(15_000); // attempt 1 -> retry_wait 30s
      // 模拟源目标切到新版本记录（不触发 listener，直接检验 executeRetryAttempt 的重读保护）
      await createRecordWithState(fx.tSitMicroB, { commitSha: 'sup2' });
      await clock.advanceBy(30_000);
      const supRun = (await runStore.listAutoSyncRuns(fx.pipeline.id)).find((r) => r.sourceRecordId === recSup1.id);

      // 7. 下游映射异常（ambiguous）-> failed 且不重试
      // 先测 6.5：任务被用户停止（AbortError）-> failed(error_code='stopped') 且不重试
      let stoppedCalls = 0;
      nextBehavior = () => {
        stoppedCalls += 1;
        return {
          task: { persistentId: 'stop-1', queued: false, currentStage: 'validate' },
          promise: Promise.reject(Object.assign(new Error('用户手动停止'), { name: 'AbortError', code: 'ERR_CANCELED' })),
        };
      };
      const recStop = await createRecordWithState(fx.tSitMicroA, { commitSha: 'stop1' });
      await autoSync.handleReleaseEffective({ record: recStop, requestContext: ctx });
      await clock.advanceBy(15_000);
      const stopRun = (await runStore.listAutoSyncRuns(fx.pipeline.id)).find((r) => r.sourceRecordId === recStop.id);

      await store.createTarget({
        projectId: 101, projectName: 'micro-a-dup', projectPath: 'fe/micro-a', repositoryUrl: 'https://git.local/fe/micro-a.git',
        defaultBranch: 'uat', envName: 'UAT', applicationKind: 'micro', serverId: fx.sUat.id, nginxInstanceId: fx.iUat.id,
        deployRoot: '/www/uat/other-dup', nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
      });
      await pStore.upsertPipelineOverride(fx.pipeline.id, {
        sourceTargetId: fx.tSitMicroA.id,
        toStageId: stageId,
        customDeployRoot: '/www/uat/portal', // 与门户冲突导致 path_conflict -> ambiguous
      });
      let ambCalls = 0;
      nextBehavior = () => { ambCalls += 1; throw new Error('should not schedule'); };
      const recAmb = await createRecordWithState(fx.tSitMicroA, { commitSha: 'amb1' });
      await autoSync.handleReleaseEffective({ record: recAmb, requestContext: ctx });
      await clock.advanceBy(15_000);
      const ambRun = (await runStore.listAutoSyncRuns(fx.pipeline.id)).find((r) => r.sourceRecordId === recAmb.id);

      // 8. release listener 抛错（同步/异步）绝不影响调用方
      const unsubSyncErr = hooks.registerReleaseEffectiveListener(() => { throw new Error('sync boom'); });
      const unsubAsyncErr = hooks.registerReleaseEffectiveListener(async () => { throw new Error('async boom'); });
      let emitThrew = false;
      try {
        hooks.emitReleaseEffective({ record: { id: 0 }, requestContext: ctx });
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
      } catch {
        emitThrew = true;
      }
      unsubSyncErr();
      unsubAsyncErr();
      unsubNotifier();
      autoSync.__resetAutoSyncForTests();

      return {
        busyMidStatus: busyMidRun.status,
        busyFinalStatus: busyFinalRun.status,
        busyFinalAttempts: busyFinalRun.attempts,
        busyDelays,
        sshFinalStatus: sshFinalRun.status,
        sshFinalAttempts: sshFinalRun.attempts,
        sshDelays,
        plainCalls,
        plainStatus: plainRun.status,
        plainAttempts: plainRun.attempts,
        driftStatus: driftRun.status,
        gateCalls,
        gateStatus: gateRun.status,
        gateErrorCode: gateRun.errorCode,
        retrySupersededCalls,
        supStatus: supRun.status,
        stoppedCalls,
        stopStatus: stopRun.status,
        stopErrorCode: stopRun.errorCode,
        ambCalls,
        ambStatus: ambRun.status,
        ambErrorCode: ambRun.errorCode,
        emitThrew,
        notifiedStatuses: events.map((e) => e.status),
      };
    });
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.busyMidStatus, 'retry_wait');
  assert.equal(out.busyFinalStatus, 'success');
  assert.equal(out.busyFinalAttempts, 2);
  assert.deepEqual(out.busyDelays, [15_000, 30_000]);

  assert.equal(out.sshFinalStatus, 'failed');
  assert.equal(out.sshFinalAttempts, 4, '1 次初试 + 3 次退避重试 = 4 次');
  assert.deepEqual(out.sshDelays, [15_000, 30_000, 60_000, 120_000], '指数退避必须严格为 30s / 60s / 120s');

  assert.equal(out.plainCalls, 1, '普通 Error 不得重试');
  assert.equal(out.plainStatus, 'failed');
  assert.equal(out.plainAttempts, 1);

  assert.equal(out.driftStatus, 'superseded');

  assert.equal(out.gateCalls, 1, 'cleanReplace 门禁拦截不得重试');
  assert.equal(out.gateStatus, 'needs_confirmation');
  assert.equal(out.gateErrorCode, 'first_confirmation_required');

  assert.equal(out.retrySupersededCalls, 1, '重试前源版本已变更时不再二次调度');
  assert.equal(out.supStatus, 'superseded');

  assert.equal(out.stoppedCalls, 1, '用户停止任务不得重试');
  assert.equal(out.stopStatus, 'failed');
  assert.equal(out.stopErrorCode, 'stopped');

  assert.equal(out.ambCalls, 0, '映射异常不得调度');
  assert.equal(out.ambStatus, 'failed');
  assert.equal(out.ambErrorCode, 'PROMOTION_MAPPING_UNRESOLVED');

  assert.equal(out.emitThrew, false, 'listener 同步/异步抛错绝不得影响派发方');
  assert.ok(out.notifiedStatuses.includes('retry_wait'));
  assert.ok(out.notifiedStatuses.includes('success'));
  assert.ok(out.notifiedStatuses.includes('needs_confirmation'));
  assert.ok(out.notifiedStatuses.includes('superseded'));
  assert.ok(out.notifiedStatuses.includes('failed'));
});

test('B2 deployTarget 集成：发布成功后异步通知监听器，监听器抛错不影响 deployTarget 返回值', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-auto-sync-hook-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runAutoSyncScript(root, `
    ${SHARED_HELPERS_SNIPPET}
    const deployService = await import('./server/services/deploy-service.mjs');

    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: false });
      const received = [];
      const unsub1 = hooks.registerReleaseEffectiveListener((payload) => {
        received.push(payload.record?.id);
        throw new Error('模拟监听器内部崩溃');
      });
      const unsub2 = hooks.registerReleaseEffectiveListener(async (payload) => {
        received.push('async:' + payload.record?.id);
      });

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
              stdout = '===EXISTS===1\\n===REAL_ROOT===\\n/www/sit/portal\\n===ENTRIES===\\n\\n===END_ENTRIES===\\n===MANIFEST===\\n';
            } else if (cmd.includes('__YUYAN_LOCK_ACQUIRED__')) stdout = '__YUYAN_LOCK_ACQUIRED__';
            else if (cmd.includes('__YUYAN_ACCESS__')) stdout = '__YUYAN_ACCESS__=writable';
            else if (cmd.includes('__YUYAN_EXTERNAL_PROBE__')) stdout = 'WRITABLE=0';
            else if (cmd.includes('min_keep') || cmd.includes('SURVIVING')) code = 1;
            if (stdout) outHandlers.forEach((fn) => fn(Buffer.from(stdout)));
            handlers.close?.(code);
          });
        },
        sftp(cb) { cb(null, { fastPut(_l, _r, done) { done(null); }, end() {} }); },
      };

      __setTestHooks({
        skipBuild: true,
        commitSha: 'hooksha1234',
        prepareArtifacts: async ({ repoDir }) => {
          const dist = path.join(repoDir, 'dist');
          await fs.mkdir(path.join(dist, 'assets'), { recursive: true });
          await fs.writeFile(path.join(dist, 'index.html'), '<html>hook</html>', 'utf8');
          await fs.writeFile(path.join(dist, 'assets', 'app.js'), 'console.log(1);', 'utf8');
        },
        withSsh: async (_server, task) => task(mockConn),
      });

      const record = await deployService.deployTarget(
        fx.tSitMain.id,
        { branch: 'dev', operator: 'hook-tester' },
        { stage() {}, log() {}, result() {}, error() {} }
      );
      // 等待 setImmediate 异步触发完成
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      unsub1();
      unsub2();
      __resetTestHooks();

      return {
        recordId: record.id,
        recordStatus: record.status,
        received,
      };
    });
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.recordStatus, 'success');
  assert.ok(out.received.includes(out.recordId), 'deployTarget 成功后必须异步触发发布生效监听器');
  assert.ok(out.received.includes(`async:${out.recordId}`), '前置监听器抛错不得影响后续监听器执行');
});

test('F1 并发不丢更新：v1 运行中发 v2 挂起 pendingRecheck 写 SIT 日志，v1 完成后自动去抖并调度 v2', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-auto-sync-f1-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runAutoSyncScript(root, `
    ${SHARED_HELPERS_SNIPPET}

    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const clock = createFakeClock();
      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);

      const dispatched = [];
      let resolveV1Task = null;
      let taskCounter = 0;

      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          taskCounter += 1;
          const seq = taskCounter;
          dispatched.push({ seq, targetId: opts.targetId });
          if (seq === 1) {
            const p = new Promise((resolve) => {
              resolveV1Task = resolve;
            });
            return {
              task: { persistentId: 'held-v1', queued: false, currentStage: 'upload' },
              promise: p,
            };
          }
          return {
            task: { persistentId: 'done-' + seq, queued: false, currentStage: 'validate' },
            promise: Promise.resolve({ id: 900 + seq, status: 'success' }),
          };
        },
      });

      // 1. 发布 v1，窗口到期后开始同步并保持运行态（promise 未 resolve）
      const recV1 = await createRecordWithState(fx.tSitMicroA, { commitSha: 'f1shaV1', operator: '张三' });
      await autoSync.handleReleaseEffective({ record: recV1, requestContext: ctx });
      await clock.advanceBy(15_000);
      const countAfterV1Start = dispatched.length;

      // 2. 同版本 v1 重复触发：静默跳过，不追加排队提示
      await autoSync.handleReleaseEffective({ record: recV1, requestContext: ctx });
      await clock.advanceBy(15_000);
      const countAfterDupV1 = dispatched.length;
      const v1LogsDuringRun = (await store.getRecord(recV1.id)).logs.map((l) => l.message);

      // 3. v1 运行中发布 v2：flush 时不调度 v2，但在 v2 的 SIT 日志写排队提示
      const recV2 = await createRecordWithState(fx.tSitMicroA, { commitSha: 'f1shaV2', operator: '李四' });
      await autoSync.handleReleaseEffective({ record: recV2, requestContext: ctx });
      await clock.advanceBy(15_000);
      const countAfterV2Flush = dispatched.length;
      const v2LogsWhileQueued = (await store.getRecord(recV2.id)).logs.map((l) => l.message);
      const v2RunsBeforeV1Finish = (await runStore.listAutoSyncRuns(fx.pipeline.id)).filter(
        (r) => r.sourceRecordId === recV2.id
      );

      // 4. resolve v1 成功 -> releaseChain 自动重入队去抖，但去抖到期前尚不调度 v2
      resolveV1Task({ id: 901, status: 'success' });
      await autoSync.__waitForAutoSyncIdleForTests();
      const countRightAfterV1Done = dispatched.length;

      // 5. 推进一个去抖窗口（15s）-> v2 被自动调度并成功落库
      await clock.advanceBy(15_000);
      const countAfterV2Debounce = dispatched.length;
      const runsFinal = await runStore.listAutoSyncRuns(fx.pipeline.id);
      const v1Run = runsFinal.find((r) => r.sourceRecordId === recV1.id);
      const v2Run = runsFinal.find((r) => r.sourceRecordId === recV2.id);

      autoSync.__resetAutoSyncForTests();

      return {
        countAfterV1Start,
        countAfterDupV1,
        v1LogsDuringRun,
        countAfterV2Flush,
        v2LogsWhileQueued,
        v2RunsBeforeV1FinishCount: v2RunsBeforeV1Finish.length,
        v2RunBeforeV1FinishStatus: v2RunsBeforeV1Finish[0]?.status || '',
        countRightAfterV1Done,
        countAfterV2Debounce,
        v1RunStatus: v1Run?.status || '',
        v2RunStatus: v2Run?.status || '',
        v2RunOperator: v2Run?.triggerOperator || '',
      };
    });
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.countAfterV1Start, 1, 'v1 启动后应调度 1 次');
  assert.equal(out.countAfterDupV1, 1, '同版本 v1 重复触发应跳过');
  assert.ok(
    !out.v1LogsDuringRun.some((m) => m.includes('正在同步上一版本')),
    '同版本重复触发不应写排队提示日志'
  );
  assert.equal(out.countAfterV2Flush, 1, 'v1 运行期间 flush v2 不得立即调度');
  // #74 触发即落库（场景 2）：v2 触发时即落库 pending，在 v1 运行期间登记 pendingRecheck 后仍保持 pending，重启后可由对账恢复
  assert.equal(out.v2RunsBeforeV1FinishCount, 1, 'v2 触发即落库，v1 完成前库中应已存在 v2 的 pending 行');
  assert.equal(out.v2RunBeforeV1FinishStatus, 'pending', 'v1 运行期间 v2 登记 pendingRecheck 时应保持 pending 状态');
  assert.ok(
    out.v2LogsWhileQueued.some((m) => m.includes('UAT 正在同步上一版本，完成后将自动同步本版本')),
    'v2 SIT 记录必须记录排队等待上一版本完成的提示'
  );
  assert.equal(out.countRightAfterV1Done, 1, 'v1 完成后应先进入去抖窗口再调度 v2');
  assert.equal(out.countAfterV2Debounce, 2, '去抖窗口到期后 v2 必须被自动调度');
  assert.equal(out.v1RunStatus, 'success');
  assert.equal(out.v2RunStatus, 'success');
  assert.equal(out.v2RunOperator, '李四');
});

test('F2 flushDebounceGroup 单项异常隔离：一项抛错不影响同组其他项，已入库 pending run 标为 failed(auto_sync_internal_error) 并释放链', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-auto-sync-f2-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runAutoSyncScript(root, `
    ${SHARED_HELPERS_SNIPPET}

    const res = await runRequestContext(ctx, async () => {
      const fx = await seedSitUatFixture({ stageAutoSync: true });
      const clock = createFakeClock();
      const warnMessages = [];
      const origWarn = console.warn;
      console.warn = (...args) => {
        warnMessages.push(args.map((a) => String(a)).join(' '));
      };

      const dispatchedTargets = [];

      // 场景 1：microA 在入库前抛 DB 错误 -> 不得中断同组 microB 的调度
      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests(clock.runtime);
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          dispatchedTargets.push(opts.targetId);
          return {
            task: { persistentId: 'f2-' + dispatchedTargets.length, queued: false, currentStage: 'validate' },
            promise: Promise.resolve({ id: 950 + dispatchedTargets.length, status: 'success' }),
          };
        },
      });
      const db = await store.getDeployDb();
      db.exec(\`
        CREATE TRIGGER trg_f2_fail_insert
        BEFORE INSERT ON deploy_auto_sync_runs
        WHEN NEW.source_target_id = \${fx.tSitMicroA.id}
        BEGIN
          SELECT RAISE(ABORT, 'simulated_insert_boom');
        END;
      \`);
      const recA1 = await createRecordWithState(fx.tSitMicroA, { commitSha: 'f2a1' });
      const recB1 = await createRecordWithState(fx.tSitMicroB, { commitSha: 'f2b1' });
      await autoSync.handleReleaseEffective({ record: recA1, requestContext: ctx });
      await autoSync.handleReleaseEffective({ record: recB1, requestContext: ctx });
      await clock.advanceBy(15_000);
      const afterCase1Dispatched = [...dispatchedTargets];
      db.exec('DROP TRIGGER trg_f2_fail_insert;');

      // 场景 2：microA 在插入 pending run + 占链后抛错 -> 标为 failed(auto_sync_internal_error)、释放链，且同组 microB 仍正常调度
      let failOnceForMicroA = true;
      autoSync.__setAutoSyncRuntimeForTests({
        ...clock.runtime,
        onRunInserted: async (_run, entry) => {
          if (failOnceForMicroA && entry.sourceTargetId === fx.tSitMicroA.id) {
            failOnceForMicroA = false;
            throw new Error('simulated_post_insert_boom');
          }
        },
      });
      const recA2 = await createRecordWithState(fx.tSitMicroA, { commitSha: 'f2a2' });
      const recB2 = await createRecordWithState(fx.tSitMicroB, { commitSha: 'f2b2' });
      await autoSync.handleReleaseEffective({ record: recA2, requestContext: ctx });
      await autoSync.handleReleaseEffective({ record: recB2, requestContext: ctx });
      await clock.advanceBy(15_000);

      const runsAfterCase2 = await runStore.listAutoSyncRuns(fx.pipeline.id);
      const runA2 = runsAfterCase2.find((r) => r.sourceRecordId === recA2.id);
      const runB2 = runsAfterCase2.find((r) => r.sourceRecordId === recB2.id);

      // 验证 microA 的并发链已释放：随后发布 microA v3 能够正常调度成功
      const recA3 = await createRecordWithState(fx.tSitMicroA, { commitSha: 'f2a3' });
      await autoSync.handleReleaseEffective({ record: recA3, requestContext: ctx });
      await clock.advanceBy(15_000);
      const runA3 = (await runStore.listAutoSyncRuns(fx.pipeline.id)).find((r) => r.sourceRecordId === recA3.id);

      console.warn = origWarn;
      autoSync.__resetAutoSyncForTests();

      return {
        uatMicroAId: fx.tUatMicroA.id,
        uatMicroBId: fx.tUatMicroB.id,
        afterCase1Dispatched,
        runA2Status: runA2?.status || '',
        runA2ErrorCode: runA2?.errorCode || '',
        runA2LastError: runA2?.lastError || '',
        runB2Status: runB2?.status || '',
        runA3Status: runA3?.status || '',
        warnCount: warnMessages.length,
        hasInsertWarn: warnMessages.some((m) => m.includes('simulated_insert_boom')),
        hasPostInsertWarn: warnMessages.some((m) => m.includes('simulated_post_insert_boom')),
      };
    });
    console.log(JSON.stringify(res));
  `);

  assert.deepEqual(out.afterCase1Dispatched, [out.uatMicroBId], '场景 1：microA 抛错不得阻塞同组 microB');
  assert.equal(out.runA2Status, 'failed', '场景 2：已入库 pending run 必须收口为 failed');
  assert.equal(out.runA2ErrorCode, 'auto_sync_internal_error');
  assert.match(out.runA2LastError, /simulated_post_insert_boom/);
  assert.equal(out.runB2Status, 'success', '场景 2：microA 抛错后同组 microB 仍应正常调度成功');
  assert.equal(out.runA3Status, 'success', '场景 2：异常后必须释放并发链，后续新版本 microA 能正常同步');
  assert.equal(out.hasInsertWarn, true);
  assert.equal(out.hasPostInsertWarn, true);
});
