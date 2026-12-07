import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** 在独立子进程中执行数据库脚本，保证测试环境变量隔离。 */
function runStoreScript(root, source) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DEPLOY_DATA_DIR: root,
      DEPLOY_DB_PATH: path.join(root, 'deploy.sqlite'),
      DEPLOY_SECRET_KEY: 'test-secret-key-pipeline-store',
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const line = result.stdout.trim().split('\n').filter(Boolean).at(-1);
  return line ? JSON.parse(line) : null;
}

test('deploy-pipeline-store: 迁移 v8、多租户隔离、阶段更新保留 ID、锚点删除保护', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-pipeline-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const res = runStoreScript(root, `
    const store = await import('./server/services/deploy-store.mjs');
    const pStore = await import('./server/services/deploy-pipeline-store.mjs');
    const { runRequestContext } = await import('./server/services/request-context.mjs');

    const ctxA = { accountId: 'a1', userId: 'u1', deviceId: 'd1', teamId: 'team-a', role: 'admin', client: 'desktop' };
    const ctxB = { accountId: 'b1', userId: 'u2', deviceId: 'd2', teamId: 'team-b', role: 'admin', client: 'desktop' };

    const db = await store.getDeployDb();
    const v8 = db.prepare('SELECT version, name FROM schema_migrations WHERE version = 8').get();
    const targetCols = db.prepare("PRAGMA table_info('deploy_targets')").all().map((c) => c.name);
    const recordCols = db.prepare("PRAGMA table_info('deploy_records')").all().map((c) => c.name);

    const setup = await runRequestContext(ctxA, async () => {
      const sSit = await store.createServer({ name: 'SIT服务器', host: '10.0.0.11', port: 22, username: 'root', authType: 'password', secret: 'p1' });
      const sUat = await store.createServer({ name: 'UAT服务器', host: '10.0.0.12', port: 22, username: 'root', authType: 'password', secret: 'p2' });
      const iSit = await store.createNginxInstance(sSit.id, { name: 'sit-nginx', instanceType: 'external', defaultDeployRoot: '/www/sit', defaultNginxConfPath: '/etc/nginx/sit.conf' });
      const iUat = await store.createNginxInstance(sUat.id, { name: 'uat-nginx', instanceType: 'external', defaultDeployRoot: '/www/uat', defaultNginxConfPath: '/etc/nginx/uat.conf' });

      const tSitMain = await store.createTarget({
        projectId: 1, projectName: 'portal-main', projectPath: 'fe/portal-main', repositoryUrl: 'https://git.local/fe/portal-main.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'main', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal', nginxConfPath: '/etc/nginx/sit.conf', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tUatMain = await store.createTarget({
        projectId: 1, projectName: 'portal-main', projectPath: 'fe/portal-main', repositoryUrl: 'https://git.local/fe/portal-main.git',
        defaultBranch: 'uat', envName: 'UAT', applicationKind: 'main', serverId: sUat.id, nginxInstanceId: iUat.id,
        deployRoot: '/www/uat/portal', nginxConfPath: '/etc/nginx/uat.conf', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tSitMicro = await store.createTarget({
        projectId: 2, projectName: 'micro-order', projectPath: 'fe/micro-order', repositoryUrl: 'https://git.local/fe/micro-order.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal/micro-order', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });

      const created = await pStore.createPipeline({
        name: '门户标准链路',
        description: 'SIT 到 UAT 产物同步',
        stages: [
          { envLabel: 'SIT', serverId: sSit.id, anchorTargetId: tSitMain.id },
          { envLabel: 'UAT', serverId: sUat.id, anchorTargetId: tUatMain.id, syncMode: 'artifactSync' },
        ],
      });

      const override = await pStore.upsertPipelineOverride(created.id, {
        sourceTargetId: tSitMicro.id,
        toStageId: created.stages[1].id,
        syncMode: 'rebuildCommit',
      });

      // 更新链路时传回原阶段 ID，确认 stage.id 稳定且 override 不丢失
      const updated = await pStore.updatePipeline(created.id, {
        name: '门户标准链路-改名',
        stages: [
          { id: created.stages[0].id, envLabel: 'SIT', serverId: sSit.id, anchorTargetId: tSitMain.id },
          { id: created.stages[1].id, envLabel: 'UAT', serverId: sUat.id, anchorTargetId: tUatMain.id, syncMode: 'artifactSync' },
        ],
      });

      // 验证锚点目标与服务器删除保护
      let targetDeleteBlocked = '';
      try {
        await store.deleteTarget(tSitMain.id);
      } catch (e) {
        targetDeleteBlocked = e.message;
      }
      let serverDeleteBlocked = '';
      try {
        await store.deleteServer(sSit.id);
      } catch (e) {
        serverDeleteBlocked = e.message;
      }

      // 先创建上一版本记录，再创建带 promote action 与 promotion 元数据的记录，验证可回滚
      const prevRec = await store.createRecord({
        targetId: tUatMain.id,
        projectId: 1,
        projectName: 'portal-main',
        envName: 'UAT',
        branch: 'uat',
        commitSha: 'prev0001',
        status: 'success',
      });
      const promoteRec = await store.createRecord({
        targetId: tUatMain.id,
        projectId: 1,
        projectName: 'portal-main',
        envName: 'UAT',
        branch: 'dev',
        commitSha: 'abc12345',
        status: 'success',
        backupPath: '/www/uat/.yuyan-state/backups/20260101',
        backupRecordId: prevRec.id,
        action: 'promote',
        promotionPipelineId: created.id,
        promotionFromRecordId: 99,
        promotionFromTargetId: tSitMain.id,
        promotionMode: 'artifactSync',
      });

      return { created, override, updated, targetDeleteBlocked, serverDeleteBlocked, promoteRec, tUatMainId: tUatMain.id };
    });

    // 另一团队不可见 team-a 的编排链路
    const teamBList = await runRequestContext(ctxB, () => pStore.listPipelines());
    const teamBGet = await runRequestContext(ctxB, () => pStore.getPipeline(setup.created.id));

    // 删除链路后：托管目标解绑但不删除，链路清空
    const afterDelete = await runRequestContext(ctxA, async () => {
      const del = await pStore.deletePipeline(setup.created.id);
      const list = await pStore.listPipelines();
      return { del, listCount: list.length };
    });

    console.log(JSON.stringify({ v8, targetCols, recordCols, setup, teamBList, teamBGet, afterDelete }));
  `);

  assert.equal(res.v8.version, 8);
  assert.ok(res.targetCols.includes('managed_by_pipeline_id'));
  assert.ok(res.targetCols.includes('origin_target_id'));
  assert.ok(res.recordCols.includes('promotion_pipeline_id'));
  assert.ok(res.recordCols.includes('promotion_mode'));

  assert.equal(res.setup.created.stages.length, 2);
  assert.equal(res.setup.updated.name, '门户标准链路-改名');
  assert.equal(res.setup.updated.stages[1].id, res.setup.created.stages[1].id, '更新链路应保留阶段 ID');
  assert.equal(res.setup.updated.overrides.length, 1, '保留阶段 ID 后单项目覆盖不丢失');
  assert.equal(res.setup.updated.overrides[0].syncMode, 'rebuildCommit');

  assert.match(res.setup.targetDeleteBlocked, /发布编排/);
  assert.match(res.setup.serverDeleteBlocked, /发布编排/);

  assert.equal(res.setup.promoteRec.action, 'promote');
  assert.equal(res.setup.promoteRec.promotionMode, 'artifactSync');
  assert.equal(res.setup.promoteRec.isCurrentVersion, true);
  assert.equal(res.setup.promoteRec.canRollback, true, 'promote 成功且有备份的当前版本应原生支持回滚');

  assert.equal(res.teamBList.length, 0, '多租户隔离：其他团队看不到编排');
  assert.equal(res.teamBGet, null);
  assert.equal(res.afterDelete.del.deletedPipelines, 1);
  assert.equal(res.afterDelete.listCount, 0);
});
