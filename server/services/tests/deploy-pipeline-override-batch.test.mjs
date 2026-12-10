/**
 * 发布编排单应用「自动同步」覆盖规则批量设置接口与服务单元测试。
 * 每个场景独立成例，便于失败精准定位：
 * 1. 三态全成功（on/off/inherit）与去重保序；
 * 2. 已有覆盖行保留其余字段；
 * 3. 无覆盖行设为 inherit 返回 unchanged 且不建行；
 * 4. 幂等二次调用返回 unchanged；
 * 5. 部分失败各错误码（target_not_found / 跨团队防泄漏 / not_frontend_target / not_in_pipeline）；
 * 6. 请求级 400/404 校验（非法 autoSync / 空数组 / >200 / 链路不存在 / 跨链路或首阶段 toStageId）；
 * 7. 单事务原子性回滚（write_failed）；
 * 8. R5-2 并发删除阶段保护（事务内复核抛 409 stage_changed、无孤儿行、全项 write_failed）；
 * 9. 批量写入后联动 resolveEffectiveAutoSync 与自动同步触发判定；
 * 10. HTTP 路由部分失败仍返回 200 与双端 RBAC 权限矩阵验证。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = process.cwd();

/**
 * 在隔离数据目录的子进程中执行测试脚本并解析最后一行 JSON 输出。
 * @param {string} dataDir - 独立临时数据目录
 * @param {string} scriptBody - ESM 测试脚本
 * @returns {any} JSON 解析结果
 */
function runIsolatedScript(dataDir, scriptBody) {
  const proc = spawnSync(process.execPath, ['--input-type=module', '-e', scriptBody], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DEPLOY_DATA_DIR: dataDir,
      DEPLOY_SECRET_KEY: 'test-secret-key-promotion',
      YUYAN_ALLOW_TEST_HOOKS: '1',
      YUYAN_AUTO_SYNC_ENABLED: '1',
      YUYAN_AUTO_SYNC_DEBOUNCE_MS: '15000',
    },
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(proc.status, 0, `子进程退出异常:\nSTDOUT:\n${proc.stdout}\nSTDERR:\n${proc.stderr}`);
  const lines = String(proc.stdout || '')
    .trim()
    .split('\n')
    .filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
}

const FIXTURE_SNIPPET = `
  import express from 'express';
  import http from 'node:http';
  import * as store from './server/services/deploy-store.mjs';
  import * as pStore from './server/services/deploy-pipeline-store.mjs';
  import * as resolver from './server/services/deploy-pipeline-resolver.mjs';
  import * as batchSvc from './server/services/deploy-pipeline-override-batch.mjs';
  import * as autoSync from './server/services/deploy-auto-sync-service.mjs';
  import * as guard from './server/services/central-deploy-guard.mjs';
  import deployRouter from './server/routes/deploy.mjs';
  import { runRequestContext } from './server/services/request-context.mjs';

  const teamACtx = { mode: 'central', teamId: 'team-alpha', userId: 'u-alpha', role: 'operator' };
  const teamBCtx = { mode: 'central', teamId: 'team-beta', userId: 'u-beta', role: 'operator' };

  async function seedFixture() {
    const sSit = await store.createServer({
      name: 'SIT-1', host: '10.10.0.1', port: 22, username: 'deploy',
      authType: 'password', password: 'p', defaultBackendRoot: '/opt/services',
    });
    const sUat = await store.createServer({ name: 'UAT-1', host: '10.10.0.2', port: 22, username: 'deploy', authType: 'password', password: 'p' });
    const sOther = await store.createServer({ name: 'OTHER-1', host: '10.10.0.3', port: 22, username: 'deploy', authType: 'password', password: 'p' });
    const iSit = await store.createNginxInstance(sSit.id, { name: 'sit-ng', nginxConfPath: '/etc/nginx/sit.conf', defaultDeployRoot: '/www/sit/portal' });
    const iUat = await store.createNginxInstance(sUat.id, { name: 'uat-ng', nginxConfPath: '/etc/nginx/uat.conf', defaultDeployRoot: '/www/uat/portal' });
    const iOther = await store.createNginxInstance(sOther.id, { name: 'other-ng', nginxConfPath: '/etc/nginx/other.conf', defaultDeployRoot: '/www/other/portal' });

    const tSitMain = await store.createTarget({
      projectId: 100, projectName: 'portal-main', projectPath: 'fe/portal', repositoryUrl: 'https://git.local/fe/portal.git',
      defaultBranch: 'dev', envName: 'SIT', applicationKind: 'main', serverId: sSit.id, nginxInstanceId: iSit.id,
      deployRoot: '/www/sit/portal', nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
    });
    const tSitMicroA = await store.createTarget({
      projectId: 101, projectName: 'micro-a', projectPath: 'fe/micro-a', repositoryUrl: 'https://git.local/fe/micro-a.git',
      defaultBranch: 'dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
      deployRoot: '/www/sit/portal/micro-a', nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
    });
    const tSitMicroB = await store.createTarget({
      projectId: 102, projectName: 'micro-b', projectPath: 'fe/micro-b', repositoryUrl: 'https://git.local/fe/micro-b.git',
      defaultBranch: 'dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
      deployRoot: '/www/sit/portal/micro-b', nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
    });
    const tUatMain = await store.createTarget({
      projectId: 100, projectName: 'portal-main', projectPath: 'fe/portal', repositoryUrl: 'https://git.local/fe/portal.git',
      defaultBranch: 'uat', envName: 'UAT', applicationKind: 'main', serverId: sUat.id, nginxInstanceId: iUat.id,
      deployRoot: '/www/uat/portal', nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
    });
    const tUatMicroA = await store.createTarget({
      projectId: 101, projectName: 'micro-a', projectPath: 'fe/micro-a', repositoryUrl: 'https://git.local/fe/micro-a.git',
      defaultBranch: 'uat', envName: 'UAT', applicationKind: 'micro', serverId: sUat.id, nginxInstanceId: iUat.id,
      deployRoot: '/www/uat/portal/micro-a', nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
    });
    const tUatMicroB = await store.createTarget({
      projectId: 102, projectName: 'micro-b', projectPath: 'fe/micro-b', repositoryUrl: 'https://git.local/fe/micro-b.git',
      defaultBranch: 'uat', envName: 'UAT', applicationKind: 'micro', serverId: sUat.id, nginxInstanceId: iUat.id,
      deployRoot: '/www/uat/portal/micro-b', nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
    });
    const tBackend = await store.createTarget({
      projectId: 201, projectName: 'order-service', projectPath: 'be/order', repositoryUrl: 'https://git.local/be/order.git',
      projectType: 'backend', defaultBranch: 'dev', envName: 'SIT', serverId: sSit.id, serverPort: 8080,
      deployRoot: '/opt/services/order', installCommand: 'true', buildCommand: 'true', artifactDir: 'target',
    });
    const tOtherPipelineApp = await store.createTarget({
      projectId: 301, projectName: 'other-portal', projectPath: 'fe/other', repositoryUrl: 'https://git.local/fe/other.git',
      defaultBranch: 'dev', envName: 'SIT', applicationKind: 'main', serverId: sOther.id, nginxInstanceId: iOther.id,
      deployRoot: '/www/other/portal', nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
    });

    const pipeline = await pStore.createPipeline({
      name: '主链路 SIT→UAT',
      enabled: true,
      stages: [
        { envLabel: 'SIT', scopeMode: 'anchor', serverId: sSit.id, anchorTargetId: tSitMain.id, syncMode: 'artifactSync', autoSync: false },
        { envLabel: 'UAT', scopeMode: 'anchor', serverId: sUat.id, anchorTargetId: tUatMain.id, syncMode: 'artifactSync', autoSync: false },
      ],
    });
    const otherPipeline = await pStore.createPipeline({
      name: '另一条链路',
      enabled: true,
      stages: [
        { envLabel: 'SIT', scopeMode: 'anchor', serverId: sOther.id, anchorTargetId: tOtherPipelineApp.id, syncMode: 'artifactSync' },
        { envLabel: 'UAT', scopeMode: 'anchor', serverId: sUat.id, anchorTargetId: tUatMain.id, syncMode: 'artifactSync' },
      ],
    });

    return {
      sSit, sUat, sOther,
      tSitMain, tSitMicroA, tSitMicroB,
      tUatMain, tUatMicroA, tUatMicroB,
      tBackend, tOtherPipelineApp,
      pipeline, otherPipeline,
    };
  }
`;

test('批量自动同步覆盖：三态全成功（on / off / inherit）与重复 ID 去重保序', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-batch-ov-states-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runIsolatedScript(root, `
    ${FIXTURE_SNIPPET}
    const res = await runRequestContext(teamACtx, async () => {
      const fx = await seedFixture();
      const toStageId = fx.pipeline.stages[1].id;

      const setOn = await batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, {
        toStageId,
        autoSync: 'on',
        sourceTargetIds: [fx.tSitMicroB.id, fx.tSitMicroA.id, fx.tSitMicroB.id],
      });
      const setOff = await batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, {
        toStageId,
        autoSync: 'off',
        sourceTargetIds: [fx.tSitMicroB.id, fx.tSitMicroA.id],
      });
      const setInherit = await batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, {
        toStageId,
        autoSync: '',
        sourceTargetIds: [fx.tSitMicroB.id, fx.tSitMicroA.id],
      });
      const finalPipeline = await pStore.getPipeline(fx.pipeline.id);
      return {
        setOn,
        setOff,
        setInherit,
        expectedOrder: [fx.tSitMicroB.id, fx.tSitMicroA.id],
        finalAutoSyncs: finalPipeline.overrides.map((o) => [o.sourceTargetId, o.autoSync]),
      };
    });
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.setOn.total, 2);
  assert.equal(out.setOn.updated, 2);
  assert.deepEqual(out.setOn.results.map((r) => r.sourceTargetId), out.expectedOrder, '去重后应保持首次出现顺序');
  assert.equal(out.setOff.updated, 2);
  assert.equal(out.setOff.autoSync, 'off');
  assert.equal(out.setInherit.updated, 2);
  assert.equal(out.setInherit.autoSync, '');
  assert.ok(out.finalAutoSyncs.every(([, val]) => val === ''));
});

test('批量自动同步覆盖：更新已有覆盖行时完整保留 targetId / syncMode / excluded / 自定义路径', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-batch-ov-preserve-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runIsolatedScript(root, `
    ${FIXTURE_SNIPPET}
    const res = await runRequestContext(teamACtx, async () => {
      const fx = await seedFixture();
      const toStageId = fx.pipeline.stages[1].id;

      await pStore.upsertPipelineOverride(fx.pipeline.id, {
        sourceTargetId: fx.tSitMicroA.id,
        toStageId,
        targetId: fx.tUatMicroA.id,
        syncMode: 'rebuildCommit',
        excluded: true,
        customRelativePath: 'custom/micro-a',
        customDeployRoot: '/www/uat/custom-a',
        autoSync: '',
      });

      await batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, {
        toStageId,
        autoSync: 'on',
        sourceTargetIds: [fx.tSitMicroA.id],
      });
      const afterOn = (await pStore.getPipeline(fx.pipeline.id)).overrides.find((o) => o.sourceTargetId === fx.tSitMicroA.id);

      await batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, {
        toStageId,
        autoSync: 'off',
        sourceTargetIds: [fx.tSitMicroA.id],
      });
      const afterOff = (await pStore.getPipeline(fx.pipeline.id)).overrides.find((o) => o.sourceTargetId === fx.tSitMicroA.id);

      return { afterOn, afterOff, expectedTargetId: fx.tUatMicroA.id };
    });
    console.log(JSON.stringify(res));
  `);

  for (const [ov, expectedAutoSync] of [[out.afterOn, 'on'], [out.afterOff, 'off']]) {
    assert.equal(ov.autoSync, expectedAutoSync);
    assert.equal(ov.targetId, out.expectedTargetId);
    assert.equal(ov.syncMode, 'rebuildCommit');
    assert.equal(ov.excluded, true);
    assert.equal(ov.customRelativePath, 'custom/micro-a');
    assert.equal(ov.customDeployRoot, '/www/uat/custom-a');
  }
});

test('批量自动同步覆盖：无覆盖行设为 inherit（空串）返回 unchanged 且不新建覆盖行', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-batch-ov-norow-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runIsolatedScript(root, `
    ${FIXTURE_SNIPPET}
    const res = await runRequestContext(teamACtx, async () => {
      const fx = await seedFixture();
      const toStageId = fx.pipeline.stages[1].id;
      const batch = await batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, {
        toStageId,
        autoSync: '',
        sourceTargetIds: [fx.tSitMicroA.id, fx.tSitMicroB.id],
      });
      const after = await pStore.getPipeline(fx.pipeline.id);
      return { batch, overrideCount: after.overrides.length };
    });
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.batch.total, 2);
  assert.equal(out.batch.updated, 0);
  assert.equal(out.batch.unchanged, 2);
  assert.equal(out.batch.failed, 0);
  assert.equal(out.overrideCount, 0, '无行设为 inherit 绝不能插入冗余覆盖行');
});

test('批量自动同步覆盖：幂等二次调用相同值全部返回 unchanged', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-batch-ov-idem-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runIsolatedScript(root, `
    ${FIXTURE_SNIPPET}
    const res = await runRequestContext(teamACtx, async () => {
      const fx = await seedFixture();
      const toStageId = fx.pipeline.stages[1].id;
      const first = await batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, {
        toStageId,
        autoSync: 'on',
        sourceTargetIds: [fx.tSitMicroA.id, fx.tSitMicroB.id],
      });
      const second = await batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, {
        toStageId,
        autoSync: 'on',
        sourceTargetIds: [fx.tSitMicroA.id, fx.tSitMicroB.id],
      });
      return { first, second };
    });
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.first.updated, 2);
  assert.equal(out.second.updated, 0);
  assert.equal(out.second.unchanged, 2);
  assert.equal(out.second.failed, 0);
});

test('批量自动同步覆盖：部分失败分别返回 target_not_found（含跨团队防泄漏）、not_frontend_target、not_in_pipeline', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-batch-ov-partial-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runIsolatedScript(root, `
    ${FIXTURE_SNIPPET}
    const teamBTarget = await runRequestContext(teamBCtx, async () => {
      const sB = await store.createServer({ name: 'B-SRV', host: '10.20.0.1', port: 22, username: 'deploy', authType: 'password', password: 'p' });
      const iB = await store.createNginxInstance(sB.id, { name: 'b-ng', nginxConfPath: '/etc/nginx/b.conf', defaultDeployRoot: '/www/b' });
      return store.createTarget({
        projectId: 901, projectName: 'secret-beta-app', projectPath: 'fe/beta', repositoryUrl: 'https://git.local/fe/beta.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'main', serverId: sB.id, nginxInstanceId: iB.id,
        deployRoot: '/www/b', nginxConfPath: '', installCommand: 'true', buildCommand: 'true', artifactDir: 'dist',
      });
    });

    const res = await runRequestContext(teamACtx, async () => {
      const fx = await seedFixture();
      const toStageId = fx.pipeline.stages[1].id;
      const partial = await batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, {
        toStageId,
        autoSync: 'on',
        sourceTargetIds: [
          fx.tSitMicroA.id,
          888888,
          teamBTarget.id,
          fx.tBackend.id,
          fx.tOtherPipelineApp.id,
        ],
      });
      return {
        partial,
        tSitMicroAId: fx.tSitMicroA.id,
        teamBTargetId: teamBTarget.id,
        tBackendId: fx.tBackend.id,
        tOtherPipelineAppId: fx.tOtherPipelineApp.id,
      };
    });
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.partial.total, 5);
  assert.equal(out.partial.updated, 1);
  assert.equal(out.partial.failed, 4);
  const byId = new Map(out.partial.results.map((r) => [r.sourceTargetId, r]));
  assert.equal(byId.get(out.tSitMicroAId).status, 'updated');
  assert.equal(byId.get(888888).code, 'target_not_found');
  assert.equal(byId.get(out.teamBTargetId).code, 'target_not_found');
  assert.equal(byId.get(out.teamBTargetId).projectName, '', '跨团队目标绝不能泄漏 projectName');
  assert.equal(byId.get(out.tBackendId).code, 'not_frontend_target');
  assert.equal(byId.get(out.tOtherPipelineAppId).code, 'not_in_pipeline');
});

test('批量自动同步覆盖：请求级 400/404 校验（非法 autoSync、空数组、>200 项、缺失链路、跨链路/首阶段 toStageId）', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-batch-ov-validate-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runIsolatedScript(root, `
    ${FIXTURE_SNIPPET}
    const res = await runRequestContext(teamACtx, async () => {
      const fx = await seedFixture();
      const fromStageId = fx.pipeline.stages[0].id;
      const toStageId = fx.pipeline.stages[1].id;
      const otherStageId = fx.otherPipeline.stages[1].id;

      async function cap(fn) {
        try { await fn(); return { ok: true }; }
        catch (err) { return { ok: false, status: err.status || 0, code: err.code || '', message: err.message }; }
      }

      return {
        badAutoSync: await cap(() => batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, { toStageId, autoSync: 'invalid', sourceTargetIds: [fx.tSitMicroA.id] })),
        emptyList: await cap(() => batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, { toStageId, autoSync: 'on', sourceTargetIds: [] })),
        tooMany: await cap(() => batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, { toStageId, autoSync: 'on', sourceTargetIds: Array.from({ length: 201 }, (_, i) => i + 1) })),
        missingPipeline: await cap(() => batchSvc.batchSetPipelineOverrideAutoSync(999999, { toStageId, autoSync: 'on', sourceTargetIds: [fx.tSitMicroA.id] })),
        otherStage: await cap(() => batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, { toStageId: otherStageId, autoSync: 'on', sourceTargetIds: [fx.tSitMicroA.id] })),
        firstStage: await cap(() => batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, { toStageId: fromStageId, autoSync: 'on', sourceTargetIds: [fx.tSitMicroA.id] })),
      };
    });
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.badAutoSync.status, 400);
  assert.equal(out.emptyList.status, 400);
  assert.equal(out.tooMany.status, 400);
  assert.equal(out.missingPipeline.status, 404);
  assert.equal(out.otherStage.status, 400);
  assert.equal(out.firstStage.status, 400);
});

test('批量自动同步覆盖：单事务原子性回滚（中途抛错时已写项一并回滚，全有效项报 write_failed）', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-batch-ov-atomic-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runIsolatedScript(root, `
    ${FIXTURE_SNIPPET}
    const res = await runRequestContext(teamACtx, async () => {
      const fx = await seedFixture();
      const toStageId = fx.pipeline.stages[1].id;

      await batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, {
        toStageId,
        autoSync: 'on',
        sourceTargetIds: [fx.tSitMicroA.id],
      });

      const failedBatch = await batchSvc.batchSetPipelineOverrideAutoSync(
        fx.pipeline.id,
        { toStageId, autoSync: 'off', sourceTargetIds: [fx.tSitMicroA.id, fx.tSitMicroB.id] },
        {
          onAfterItemWrite: ({ index }) => {
            if (index === 1) throw new Error('disk_io_boom');
          },
        }
      );

      const after = await pStore.getPipeline(fx.pipeline.id);
      const ovA = after.overrides.find((o) => o.sourceTargetId === fx.tSitMicroA.id);
      const ovB = after.overrides.find((o) => o.sourceTargetId === fx.tSitMicroB.id);
      return {
        failedBatch,
        ovAAutoSync: ovA?.autoSync ?? null,
        ovBExists: Boolean(ovB),
      };
    });
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.failedBatch.updated, 0);
  assert.equal(out.failedBatch.failed, 2);
  assert.ok(out.failedBatch.results.every((r) => r.status === 'failed' && r.code === 'write_failed'));
  assert.equal(out.ovAAutoSync, 'on', '第 1 项修改必须随事务回滚还原为 on');
  assert.equal(out.ovBExists, false, '第 2 项新建行必须随事务回滚撤销');
});

test('R5-2 并发删除阶段保护：校验后事务前阶段被删时抛 409 stage_changed，无孤儿覆盖行且全项报 write_failed', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-batch-ov-r52-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runIsolatedScript(root, `
    ${FIXTURE_SNIPPET}
    const res = await runRequestContext(teamACtx, async () => {
      const fx = await seedFixture();
      const toStageId = fx.pipeline.stages[1].id;
      const db = await store.getDeployDb();

      // 1. 直接验证 store 事务内检测抛 409 stage_changed 且文案准确
      let directError = null;
      const batchResult = await batchSvc.batchSetPipelineOverrideAutoSync(
        fx.pipeline.id,
        {
          toStageId,
          autoSync: 'on',
          sourceTargetIds: [fx.tSitMicroA.id, fx.tSitMicroB.id],
        },
        {
          writeBatchOverrides: async (pid, sid, val, items, opts) => {
            // 模拟校验通过后、进入 BEGIN IMMEDIATE 前，另一请求删除了该阶段
            db.prepare('DELETE FROM deploy_pipeline_stages WHERE id = ? AND pipeline_id = ?').run(sid, pid);
            try {
              return await pStore.batchUpdatePipelineOverrideAutoSync(pid, sid, val, items, opts);
            } catch (err) {
              directError = { status: err.status || 0, code: err.code || '', message: err.message };
              throw err;
            }
          },
        }
      );

      const orphanRows = db
        .prepare('SELECT id FROM deploy_pipeline_overrides WHERE pipeline_id = ? AND to_stage_id = ?')
        .all(fx.pipeline.id, toStageId);

      return {
        directError,
        batchResult,
        orphanRowCount: orphanRows.length,
      };
    });
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.directError?.status, 409);
  assert.equal(out.directError?.code, 'stage_changed');
  assert.equal(out.directError?.message, '编排已被修改，请刷新后重试');
  assert.equal(out.orphanRowCount, 0, '阶段已被删除时绝不能写入任何孤儿覆盖行');
  assert.equal(out.batchResult.updated, 0);
  assert.equal(out.batchResult.failed, 2);
  assert.ok(
    out.batchResult.results.every(
      (r) => r.status === 'failed' && r.code === 'write_failed' && r.message === '编排已被修改，请刷新后重试'
    )
  );
});

test('批量自动同步覆盖：写入后联动 resolveEffectiveAutoSync 与自动同步触发判定', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-batch-ov-trigger-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runIsolatedScript(root, `
    ${FIXTURE_SNIPPET}
    const res = await runRequestContext(teamACtx, async () => {
      const fx = await seedFixture();
      const toStageId = fx.pipeline.stages[1].id;

      // 边默认关闭，批量设 microA=on、microB=off
      await batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, {
        toStageId,
        autoSync: 'on',
        sourceTargetIds: [fx.tSitMicroA.id],
      });
      await batchSvc.batchSetPipelineOverrideAutoSync(fx.pipeline.id, {
        toStageId,
        autoSync: 'off',
        sourceTargetIds: [fx.tSitMicroB.id],
      });

      const matrix = await resolver.buildPipelineMatrix(fx.pipeline.id, { toStageId });
      const rowA = matrix.rows.find((r) => r.sourceTarget.id === fx.tSitMicroA.id);
      const rowB = matrix.rows.find((r) => r.sourceTarget.id === fx.tSitMicroB.id);

      let nowMs = 1_760_000_000_000;
      const timers = [];
      autoSync.__resetAutoSyncForTests();
      autoSync.__setAutoSyncRuntimeForTests({
        setTimeout: (fn, ms) => {
          const item = { due: nowMs + Math.max(0, Number(ms || 0)), fn, active: true };
          timers.push(item);
          return item;
        },
        clearTimeout: (item) => { if (item) item.active = false; },
        now: () => nowMs,
      });
      const scheduledTargets = [];
      autoSync.configureAutoSync({
        scheduleTargetTask: async (opts) => {
          scheduledTargets.push(opts.targetId);
          return {
            task: { persistentId: 'b-task-' + scheduledTargets.length, queued: false, currentStage: 'validate' },
            promise: Promise.resolve({ id: 9900 + scheduledTargets.length, status: 'success' }),
          };
        },
      });

      const db = await store.getDeployDb();
      const recA = await store.createRecord({
        targetId: fx.tSitMicroA.id, projectId: fx.tSitMicroA.projectId, projectName: fx.tSitMicroA.projectName,
        envName: fx.tSitMicroA.envName, action: 'deploy', status: 'success', branch: 'dev', commitSha: 'batchShaA', operator: 'tester',
      });
      await store.updateRecord(recA.id, { status: 'success', finishedAt: new Date().toISOString() });
      db.prepare('UPDATE deploy_records SET release_state = ?, release_state_at = ? WHERE id = ?')
        .run('effective', new Date().toISOString(), recA.id);

      const recB = await store.createRecord({
        targetId: fx.tSitMicroB.id, projectId: fx.tSitMicroB.projectId, projectName: fx.tSitMicroB.projectName,
        envName: fx.tSitMicroB.envName, action: 'deploy', status: 'success', branch: 'dev', commitSha: 'batchShaB', operator: 'tester',
      });
      await store.updateRecord(recB.id, { status: 'success', finishedAt: new Date().toISOString() });
      db.prepare('UPDATE deploy_records SET release_state = ?, release_state_at = ? WHERE id = ?')
        .run('effective', new Date().toISOString(), recB.id);

      await autoSync.handleReleaseEffective({ record: await store.getRecord(recA.id), requestContext: teamACtx });
      await autoSync.handleReleaseEffective({ record: await store.getRecord(recB.id), requestContext: teamACtx });

      nowMs += 15_000;
      for (const tm of timers.slice()) {
        if (tm.active && tm.due <= nowMs) {
          tm.active = false;
          tm.fn();
        }
      }
      await autoSync.__waitForAutoSyncIdleForTests();
      autoSync.__resetAutoSyncForTests();

      return {
        rowAAutoSync: rowA?.autoSync,
        rowAOverride: rowA?.override?.autoSync,
        rowBAutoSync: rowB?.autoSync,
        rowBOverride: rowB?.override?.autoSync,
        scheduledTargets,
        expectedUatMicroAId: fx.tUatMicroA.id,
      };
    });
    console.log(JSON.stringify(res));
  `);

  assert.equal(out.rowAAutoSync, true);
  assert.equal(out.rowAOverride, 'on');
  assert.equal(out.rowBAutoSync, false);
  assert.equal(out.rowBOverride, 'off');
  assert.deepEqual(out.scheduledTargets, [out.expectedUatMicroAId]);
});

test('HTTP 路由 PUT /pipelines/:id/overrides/auto-sync-batch：部分失败返回 200 及 RBAC 权限门禁（viewer 403 / operator & admin 200）', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-batch-ov-http-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const out = runIsolatedScript(root, `
    ${FIXTURE_SNIPPET}

    let currentRole = 'operator';
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      runRequestContext({ ...teamACtx, role: currentRole }, () => next());
    });
    app.use(guard.guardCentralDeployRequest);
    app.use(deployRouter);

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    async function httpPut(urlPath, body, role = 'operator') {
      currentRole = role;
      const resp = await fetch(\`http://127.0.0.1:\${port}\${urlPath}\`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: resp.status, body: await resp.json() };
    }

    try {
      const fx = await runRequestContext(teamACtx, () => seedFixture());
      const toStageId = fx.pipeline.stages[1].id;

      const viewerResp = await httpPut(\`/pipelines/\${fx.pipeline.id}/overrides/auto-sync-batch\`, {
        toStageId, autoSync: 'on', sourceTargetIds: [fx.tSitMicroA.id],
      }, 'viewer');

      const operatorPartialResp = await httpPut(\`/pipelines/\${fx.pipeline.id}/overrides/auto-sync-batch\`, {
        toStageId, autoSync: 'on', sourceTargetIds: [fx.tSitMicroA.id, 777777],
      }, 'operator');

      const adminResp = await httpPut(\`/pipelines/\${fx.pipeline.id}/overrides/auto-sync-batch\`, {
        toStageId, autoSync: 'off', sourceTargetIds: [fx.tSitMicroB.id],
      }, 'admin');

      const badReqResp = await httpPut(\`/pipelines/\${fx.pipeline.id}/overrides/auto-sync-batch\`, {
        toStageId, autoSync: 'bad', sourceTargetIds: [fx.tSitMicroA.id],
      }, 'operator');

      console.log(JSON.stringify({
        guardRoles: guard.getRequiredRoles('PUT', '/pipelines/1/overrides/auto-sync-batch'),
        viewerStatus: viewerResp.status,
        viewerCode: viewerResp.body?.error?.code || '',
        operatorStatus: operatorPartialResp.status,
        operatorData: operatorPartialResp.body?.data || null,
        adminStatus: adminResp.status,
        badReqStatus: badReqResp.status,
      }));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  `);

  assert.deepEqual(out.guardRoles, ['operator', 'admin']);
  assert.equal(out.viewerStatus, 403);
  assert.equal(out.viewerCode, 'forbidden_role');
  assert.equal(out.operatorStatus, 200, '部分失败时 HTTP 仍应返回 200');
  assert.equal(out.operatorData.updated, 1);
  assert.equal(out.operatorData.failed, 1);
  assert.equal(out.adminStatus, 200);
  assert.equal(out.badReqStatus, 400);
});
