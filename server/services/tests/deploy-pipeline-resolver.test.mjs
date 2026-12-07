import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  computeRowDiffStatus,
  deriveDownstreamDeployRoot,
  inferPairBaseDeployRoots,
  inferServerBaseRootCandidates,
  normalizeRepositoryKey,
  resolveRelativeDeploySubPath,
  validateRelativeSubPath,
} from '../deploy-pipeline-resolver.mjs';

/** 在独立子进程中执行 resolver 集成脚本。 */
function runResolverScript(root, source) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DEPLOY_DATA_DIR: root,
      DEPLOY_DB_PATH: path.join(root, 'deploy.sqlite'),
      DEPLOY_SECRET_KEY: 'test-secret-key-pipeline-resolver',
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const line = result.stdout.trim().split('\n').filter(Boolean).at(-1);
  return line ? JSON.parse(line) : null;
}

test('deploy-pipeline-resolver: 相对路径解析、推导与越界防护纯函数', () => {
  assert.equal(resolveRelativeDeploySubPath('/www/sit/portal', '/www/sit/portal/micro-order'), 'micro-order');
  assert.equal(resolveRelativeDeploySubPath('/www/sit/portal/', '/www/sit/portal/apps/order/'), 'apps/order');
  assert.equal(resolveRelativeDeploySubPath('/www/sit/portal', '/www/sit/portal'), '');
  assert.equal(resolveRelativeDeploySubPath('/www/sit/portal', '/www/sit/portal-other/a'), '');

  assert.equal(deriveDownstreamDeployRoot('/www/uat/portal', 'micro-order'), '/www/uat/portal/micro-order');
  assert.equal(deriveDownstreamDeployRoot('/www/uat/portal/', 'apps/order'), '/www/uat/portal/apps/order');

  assert.throws(() => validateRelativeSubPath('../escape'), /目录穿越/);
  assert.throws(() => validateRelativeSubPath('/abs/path'), /斜杠开头/);
  assert.throws(() => validateRelativeSubPath('.yuyan-state/x'), /保留目录/);
  assert.throws(() => deriveDownstreamDeployRoot('/www/uat/portal', 'a/../../etc'), /目录穿越/);

  assert.equal(
    normalizeRepositoryKey('https://user:token@git.example.com/Fe/Order.git/'),
    normalizeRepositoryKey('git@git.example.com:fe/order.git')
  );

  assert.equal(computeRowDiffStatus({ mappingStatus: 'excluded', sourceVersion: null, downstreamVersion: null }), 'excluded');
  assert.equal(computeRowDiffStatus({ mappingStatus: 'ambiguous', sourceVersion: { commitSha: 'aaa' }, downstreamVersion: null }), 'ambiguous');
  assert.equal(computeRowDiffStatus({ mappingStatus: 'matched', sourceVersion: null, downstreamVersion: null }), 'sourceNotDeployed');
  assert.equal(computeRowDiffStatus({ mappingStatus: 'autoCreate', sourceVersion: { commitSha: 'aaa' }, downstreamVersion: null }), 'notDeployed');
  assert.equal(computeRowDiffStatus({ mappingStatus: 'matched', sourceVersion: { commitSha: 'abc123' }, downstreamVersion: { commitSha: 'ABC123' } }), 'aligned');
  assert.equal(computeRowDiffStatus({ mappingStatus: 'matched', sourceVersion: { commitSha: 'bbb222' }, downstreamVersion: { commitSha: 'aaa111' } }), 'ahead');
});

test('deploy-pipeline-resolver: 门户微应用自动发现、矩阵版本对比、歧义检测与托管目标幂等派生', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-pipeline-resolver-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const res = runResolverScript(root, `
    const store = await import('./server/services/deploy-store.mjs');
    const pStore = await import('./server/services/deploy-pipeline-store.mjs');
    const resolver = await import('./server/services/deploy-pipeline-resolver.mjs');
    const { runRequestContext } = await import('./server/services/request-context.mjs');

    const ctx = { accountId: 'a1', userId: 'u1', deviceId: 'd1', teamId: 'team-r', role: 'admin', client: 'desktop' };

    const out = await runRequestContext(ctx, async () => {
      const sSit = await store.createServer({ name: 'SIT', host: '10.0.1.1', port: 22, username: 'root', authType: 'password', secret: 'p' });
      const sUat = await store.createServer({ name: 'UAT', host: '10.0.1.2', port: 22, username: 'root', authType: 'password', secret: 'p' });
      const iSit = await store.createNginxInstance(sSit.id, { name: 'sit-ngx', instanceType: 'external', defaultDeployRoot: '/www/sit', defaultNginxConfPath: '/etc/nginx/sit.conf' });
      const iUat = await store.createNginxInstance(sUat.id, { name: 'uat-ngx', instanceType: 'external', defaultDeployRoot: '/www/uat', defaultNginxConfPath: '/etc/nginx/uat.conf' });

      const tSitMain = await store.createTarget({
        projectId: 10, projectName: 'portal', projectPath: 'fe/portal', repositoryUrl: 'https://git.local/fe/portal.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'main', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal', nginxConfPath: '/etc/nginx/sit.conf', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tUatMain = await store.createTarget({
        projectId: 10, projectName: 'portal', projectPath: 'fe/portal', repositoryUrl: 'https://git.local/fe/portal.git',
        defaultBranch: 'uat', envName: 'UAT', applicationKind: 'main', serverId: sUat.id, nginxInstanceId: iUat.id,
        deployRoot: '/www/uat/portal', nginxConfPath: '/etc/nginx/uat.conf', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });

      // 微应用 1：SIT 已发新版，UAT 已有对应目录但版本落后 (ahead)
      const tSitOrder = await store.createTarget({
        projectId: 11, projectName: 'micro-order', projectPath: 'fe/micro-order', repositoryUrl: 'https://git.local/fe/micro-order.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal/micro-order', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tUatOrder = await store.createTarget({
        projectId: 11, projectName: 'micro-order', projectPath: 'fe/micro-order', repositoryUrl: 'https://git.local/fe/micro-order.git',
        defaultBranch: 'uat', envName: 'UAT', applicationKind: 'micro', serverId: sUat.id, nginxInstanceId: iUat.id,
        deployRoot: '/www/uat/portal/micro-order', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });

      // 微应用 2：SIT 已发版，UAT 尚无目标 (autoCreate + notDeployed)
      const tSitBill = await store.createTarget({
        projectId: 12, projectName: 'micro-bill', projectPath: 'fe/micro-bill', repositoryUrl: 'https://git.local/fe/micro-bill.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal/micro-bill', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });

      // 微应用 3：UAT 存在两个同仓库候选目录 (ambiguous)
      const tSitDup = await store.createTarget({
        projectId: 13, projectName: 'micro-dup', projectPath: 'fe/micro-dup', repositoryUrl: 'https://git.local/fe/micro-dup.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal/micro-dup', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      await store.createTarget({
        projectId: 13, projectName: 'micro-dup-a', projectPath: 'fe/micro-dup', repositoryUrl: 'https://git.local/fe/micro-dup.git',
        defaultBranch: 'uat', envName: 'UAT', applicationKind: 'micro', serverId: sUat.id, nginxInstanceId: iUat.id,
        deployRoot: '/www/uat/portal/dup-a', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      await store.createTarget({
        projectId: 13, projectName: 'micro-dup-b', projectPath: 'fe/micro-dup', repositoryUrl: 'https://git.local/fe/micro-dup.git',
        defaultBranch: 'uat', envName: 'UAT', applicationKind: 'micro', serverId: sUat.id, nginxInstanceId: iUat.id,
        deployRoot: '/www/uat/portal/dup-b', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });

      // 写入发布记录
      await store.createRecord({ targetId: tSitMain.id, projectId: 10, projectName: 'portal', envName: 'SIT', branch: 'dev', commitSha: 'sha-main-1', status: 'success' });
      await store.createRecord({ targetId: tUatMain.id, projectId: 10, projectName: 'portal', envName: 'UAT', branch: 'dev', commitSha: 'sha-main-1', status: 'success' });
      await store.createRecord({ targetId: tSitOrder.id, projectId: 11, projectName: 'micro-order', envName: 'SIT', branch: 'dev', commitSha: 'sha-order-2', status: 'success' });
      await store.createRecord({ targetId: tUatOrder.id, projectId: 11, projectName: 'micro-order', envName: 'UAT', branch: 'dev', commitSha: 'sha-order-1', status: 'success' });
      await store.createRecord({ targetId: tSitBill.id, projectId: 12, projectName: 'micro-bill', envName: 'SIT', branch: 'dev', commitSha: 'sha-bill-1', status: 'success' });
      await store.createRecord({ targetId: tSitDup.id, projectId: 13, projectName: 'micro-dup', envName: 'SIT', branch: 'dev', commitSha: 'sha-dup-1', status: 'success' });

      const pipeline = await pStore.createPipeline({
        name: '主门户 SIT→UAT',
        stages: [
          { envLabel: 'SIT', serverId: sSit.id, anchorTargetId: tSitMain.id },
          { envLabel: 'UAT', serverId: sUat.id, anchorTargetId: tUatMain.id, syncMode: 'artifactSync' },
        ],
      });

      const matrix = await resolver.buildPipelineMatrix(pipeline.id);
      const contexts = await resolver.resolveTargetPromotionContexts(tSitBill.id);

      // 幂等派生托管 UAT 目标（连续调用两次应返回同一目标）
      const firstEnsure = await resolver.ensureDownstreamManagedTarget({
        pipeline,
        toStage: pipeline.stages[1],
        toAnchorTarget: tUatMain,
        sourceTarget: tSitBill,
        derivedDeployRoot: '/www/uat/portal/micro-bill',
        operator: 'tester',
      });
      const secondEnsure = await resolver.ensureDownstreamManagedTarget({
        pipeline,
        toStage: pipeline.stages[1],
        toAnchorTarget: tUatMain,
        sourceTarget: tSitBill,
        derivedDeployRoot: '/www/uat/portal/micro-bill',
        operator: 'tester',
      });

      return { matrix, contexts, firstEnsure, secondEnsure };
    });

    console.log(JSON.stringify(out));
  `);

  assert.equal(res.matrix.rows.length, 4);
  assert.equal(res.matrix.rows[0].role, 'anchor', '主应用必须置顶');
  assert.equal(res.matrix.rows[0].diffStatus, 'aligned');

  const orderRow = res.matrix.rows.find((r) => r.sourceTarget.projectName === 'micro-order');
  assert.equal(orderRow.diffStatus, 'ahead');
  assert.equal(orderRow.downstreamStatus, 'matched');
  assert.equal(orderRow.canPromote, true);

  const billRow = res.matrix.rows.find((r) => r.sourceTarget.projectName === 'micro-bill');
  assert.equal(billRow.diffStatus, 'notDeployed');
  assert.equal(billRow.downstreamStatus, 'autoCreate');
  assert.equal(billRow.derivedDeployRoot, '/www/uat/portal/micro-bill');
  assert.equal(billRow.willAutoCreateTarget, true);
  assert.equal(billRow.canPromote, true);

  const dupRow = res.matrix.rows.find((r) => r.sourceTarget.projectName === 'micro-dup');
  assert.equal(dupRow.diffStatus, 'ambiguous');
  assert.equal(dupRow.candidates.length, 2);
  assert.equal(dupRow.canPromote, false);

  assert.equal(res.contexts.length, 1);
  assert.equal(res.contexts[0].toStage.envLabel, 'UAT');
  assert.equal(res.contexts[0].derivedDeployRoot, '/www/uat/portal/micro-bill');

  assert.equal(res.firstEnsure.created, true);
  assert.equal(res.firstEnsure.target.managedByPipelineId, res.matrix.pipeline.id);
  assert.equal(res.firstEnsure.target.applicationKind, 'micro');
  assert.equal(res.firstEnsure.target.nginxSiteManaged, false);
  assert.equal(res.secondEnsure.created, false);
  assert.equal(res.secondEnsure.target.id, res.firstEnsure.target.id, '幂等派生必须返回同一目标');
});

test('deploy-pipeline-resolver: 整服前端合并、兄弟目录规律反推、UAT仅配门户按需同步与一键生成推荐', async (t) => {
  // 纯函数验证：跨服务器共享后缀反推不误剥 html 容器段
  const pairRule = inferPairBaseDeployRoots({
    fromServer: { id: 1, name: '国寿海外星河系统', defaultDeployRoot: '/home/app/frontend/html' },
    toServer: { id: 2, name: '国寿UAT环境(60)', defaultDeployRoot: '/opt/yuyan/html' },
    fromTargets: [
      { id: 1, serverId: 1, projectId: 100, projectName: 'portal', repositoryUrl: 'https://git/portal.git', deployRoot: '/home/app/frontend/html', applicationKind: 'main' },
      { id: 2, serverId: 1, projectId: 101, projectName: 'data-middle-data-service', repositoryUrl: 'https://git/dm-svc.git', deployRoot: '/home/app/frontend/html/dmDataService', applicationKind: 'micro' },
      { id: 3, serverId: 1, projectId: 102, projectName: 'rbc-filing', repositoryUrl: 'https://git/rbc.git', deployRoot: '/home/app/frontend/html/rbcFiling', applicationKind: 'micro' },
      { id: 4, serverId: 1, projectId: 103, projectName: 'mobile', repositoryUrl: 'https://git/mobile.git', deployRoot: '/home/app/frontend/single/mobile', applicationKind: '' },
    ],
    toTargets: [
      { id: 20, serverId: 2, projectId: 101, projectName: 'data-middle-data-service', repositoryUrl: 'https://git/dm-svc.git', deployRoot: '/opt/yuyan/html/dmDataService', applicationKind: 'micro' },
    ],
  });
  assert.equal(pairRule.fromBaseRoot, '/home/app/frontend/html');
  assert.equal(pairRule.toBaseRoot, '/opt/yuyan/html');
  assert.equal(pairRule.matchedByRule, true);

  const serverRootInfo = inferServerBaseRootCandidates({
    server: { id: 1, name: 'SIT' },
    targets: [
      { id: 1, serverId: 1, projectName: 'a', deployRoot: '/home/app/frontend/html/app-a', applicationKind: 'main' },
      { id: 2, serverId: 1, projectName: 'b', deployRoot: '/home/app/frontend/html/app-b', applicationKind: 'micro' },
      { id: 3, serverId: 1, projectName: 'c', deployRoot: '/home/app/frontend/html/app-c', applicationKind: 'micro' },
      { id: 4, serverId: 1, projectName: 'm', deployRoot: '/home/app/frontend/single/m', applicationKind: '' },
    ],
  });
  assert.equal(serverRootInfo.recommendedRoot, '/home/app/frontend/html', '兄弟目录众数投票应准确识别公共父目录');

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-pipeline-server-scope-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const res = runResolverScript(root, `
    const store = await import('./server/services/deploy-store.mjs');
    const pStore = await import('./server/services/deploy-pipeline-store.mjs');
    const resolver = await import('./server/services/deploy-pipeline-resolver.mjs');
    const { runRequestContext } = await import('./server/services/request-context.mjs');

    const ctx = { accountId: 'a2', userId: 'u2', deviceId: 'd2', teamId: 'team-s', role: 'admin', client: 'desktop' };

    const out = await runRequestContext(ctx, async () => {
      const sSit = await store.createServer({ name: '国寿海外星河系统', host: '127.0.0.1', port: 22, username: 'root', authType: 'password', secret: 'p', defaultDeployRoot: '/home/app/frontend/html' });
      const sUat = await store.createServer({ name: '国寿UAT环境(60)', host: '10.0.0.60', port: 22, username: 'root', authType: 'password', secret: 'p', defaultDeployRoot: '/opt/yuyan/html' });
      const iSit = await store.createNginxInstance(sSit.id, { name: 'sit-ngx', instanceType: 'external', defaultDeployRoot: '/home/app/frontend/html', defaultNginxConfPath: '/etc/nginx/sit.conf' });
      const iUat = await store.createNginxInstance(sUat.id, { name: 'uat-ngx', instanceType: 'external', defaultDeployRoot: '/opt/yuyan/html', defaultNginxConfPath: '/etc/nginx/uat.conf' });

      // SIT：主应用 8090 + 同仓库第二入口 8050 + 2 个微应用 + 1 个目录外移动端
      const tSitMain8090 = await store.createTarget({
        projectId: 100, projectName: 'Yss Datamiddle Frontend Ai', projectPath: 'fe/main', repositoryUrl: 'https://git.local/fe/main.git',
        defaultBranch: 'dev-guoshou', envName: 'SIT', remark: '8090 账密登陆', listenPort: 8090, applicationKind: 'main',
        serverId: sSit.id, nginxInstanceId: iSit.id, deployRoot: '/home/app/frontend/html', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tSitMain8050 = await store.createTarget({
        projectId: 100, projectName: 'Yss Datamiddle Frontend Ai', projectPath: 'fe/main', repositoryUrl: 'https://git.local/fe/main.git',
        defaultBranch: 'dev-guoshou', envName: 'SIT', remark: '门户登陆', listenPort: 8050, applicationKind: 'main',
        serverId: sSit.id, nginxInstanceId: iSit.id, deployRoot: '/home/app/frontend/html-portal', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tSitMicroA = await store.createTarget({
        projectId: 101, projectName: 'data-middle-data-service', projectPath: 'fe/dm-svc', repositoryUrl: 'https://git.local/fe/dm-svc.git',
        defaultBranch: 'index-dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/home/app/frontend/html/dmDataService', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tSitMicroB = await store.createTarget({
        projectId: 102, projectName: 'rbc-filing', projectPath: 'fe/rbc', repositoryUrl: 'https://git.local/fe/rbc.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/home/app/frontend/html/rbc-filing', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tSitMobile = await store.createTarget({
        projectId: 103, projectName: 'chinalife-hk-dashboard-mobile', projectPath: 'fe/mobile', repositoryUrl: 'https://git.local/fe/mobile.git',
        defaultBranch: 'dev-rm', envName: 'SIT', applicationKind: '', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/home/app/frontend/single/mobile', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });

      // UAT：只配了门户主应用，微应用均未在雨燕配置！
      const tUatMain = await store.createTarget({
        projectId: 100, projectName: 'Yss Datamiddle Frontend Ai', projectPath: 'fe/main', repositoryUrl: 'https://git.local/fe/main.git',
        defaultBranch: 'dev-guoshou', envName: 'UAT', applicationKind: 'main', serverId: sUat.id, nginxInstanceId: iUat.id,
        deployRoot: '/opt/yuyan/html', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });

      await store.createRecord({ targetId: tSitMain8090.id, projectId: 100, projectName: 'Yss Datamiddle Frontend Ai', envName: 'SIT', branch: 'dev-guoshou', commitSha: 'sha-main-1', status: 'success' });
      await store.createRecord({ targetId: tUatMain.id, projectId: 100, projectName: 'Yss Datamiddle Frontend Ai', envName: 'UAT', branch: 'dev-guoshou', commitSha: 'sha-main-1', status: 'success' });
      await store.createRecord({ targetId: tSitMicroA.id, projectId: 101, projectName: 'data-middle-data-service', envName: 'SIT', branch: 'index-dev', commitSha: 'sha-a-new', status: 'success' });
      await store.createRecord({ targetId: tSitMicroB.id, projectId: 102, projectName: 'rbc-filing', envName: 'SIT', branch: 'dev', commitSha: 'sha-b-new', status: 'success' });
      await store.createRecord({ targetId: tSitMobile.id, projectId: 103, projectName: 'chinalife-hk-dashboard-mobile', envName: 'SIT', branch: 'dev-rm', commitSha: 'sha-m-new', status: 'success' });

      // 1. 智能推荐与草稿规则预览（未落库）
      const suggestRes = await resolver.suggestDeployPipelines();
      const draftPreview = await resolver.previewDraftPipeline({
        stages: [
          { envLabel: 'SIT', serverId: sSit.id, scopeMode: 'server', baseDeployRoot: '/home/app/frontend/html' },
          { envLabel: 'UAT', serverId: sUat.id, scopeMode: 'server', baseDeployRoot: '/opt/yuyan/html' },
        ],
        overrides: [
          { sourceTargetId: tSitMobile.id, toStageOrder: 1, customDeployRoot: '/opt/yuyan/single/mobile' },
        ],
      });

      // 2. 一键创建整服模式编排（同时原子写入初始 overrides：排除 8050 门户，给移动端设下游目录）
      const pipeline = await pStore.createPipeline({
        name: '国寿星河 → 国寿UAT(60) 整服编排',
        stages: [
          { envLabel: 'SIT', serverId: sSit.id, scopeMode: 'server', baseDeployRoot: '/home/app/frontend/html' },
          { envLabel: 'UAT', serverId: sUat.id, scopeMode: 'server', baseDeployRoot: '/opt/yuyan/html', syncMode: 'artifactSync' },
        ],
        overrides: [
          { sourceTargetId: tSitMain8050.id, toStageOrder: 1, excluded: true },
          { sourceTargetId: tSitMobile.id, toStageOrder: 1, customDeployRoot: '/opt/yuyan/single/mobile' },
        ],
      });

      const matrix = await resolver.buildPipelineMatrix(pipeline.id);
      const microAContexts = await resolver.resolveTargetPromotionContexts(tSitMicroA.id);

      // 3. 单独只派生微应用 A（无需下游有 anchorTarget）
      const microAEnsured = await resolver.ensureDownstreamManagedTarget({
        pipeline,
        toStage: pipeline.stages[1],
        toAnchorTarget: null,
        sourceTarget: tSitMicroA,
        derivedDeployRoot: '/opt/yuyan/html/dmDataService',
        operator: 'tester',
      });

      return {
        suggestRes,
        draftPreview,
        matrix,
        microAContexts,
        microAEnsured,
        ids: {
          main8090: tSitMain8090.id,
          main8050: tSitMain8050.id,
          microA: tSitMicroA.id,
          microB: tSitMicroB.id,
          mobile: tSitMobile.id,
          uatMain: tUatMain.id,
          uatNgx: iUat.id,
        },
      };
    });

    console.log(JSON.stringify(out));
  `);

  // 智能推荐命中 SIT -> UAT
  assert.ok(res.suggestRes.suggestions.length >= 1, '应至少推荐 1 条 SIT -> UAT 编排');
  const firstSug = res.suggestRes.suggestions[0];
  assert.equal(firstSug.stages[0].scopeMode, 'server');
  assert.equal(firstSug.stages[0].baseDeployRoot, '/home/app/frontend/html');
  assert.equal(firstSug.stages[1].baseDeployRoot, '/opt/yuyan/html');
  assert.equal(firstSug.summary.total, 5);

  // 草稿预览：8050 未排除时不应误抢 8090 已精确占用的 UAT 门户
  const draft8050 = res.draftPreview.transitions[0].rows.find((r) => r.sourceTarget.id === res.ids.main8050);
  assert.equal(draft8050.downstreamStatus, 'ambiguous', '同仓库第二入口不应误抢已精确占用的 UAT 门户');
  const draftMobile = res.draftPreview.transitions[0].rows.find((r) => r.sourceTarget.id === res.ids.mobile);
  assert.equal(draftMobile.downstreamStatus, 'autoCreate');
  assert.equal(draftMobile.derivedDeployRoot, '/opt/yuyan/single/mobile');

  // 落库矩阵：全部 5 个前端合并在同一张矩阵里
  assert.equal(res.matrix.rows.length, 5);
  const row8090 = res.matrix.rows.find((r) => r.sourceTarget.id === res.ids.main8090);
  assert.equal(row8090.downstreamStatus, 'matched');
  assert.equal(row8090.downstreamTarget.id, res.ids.uatMain);
  assert.equal(row8090.sourceTarget.remark, '8090 账密登陆');
  assert.equal(row8090.sourceTarget.listenPort, 8090);

  const row8050 = res.matrix.rows.find((r) => r.sourceTarget.id === res.ids.main8050);
  assert.equal(row8050.diffStatus, 'excluded');

  const rowMicroA = res.matrix.rows.find((r) => r.sourceTarget.id === res.ids.microA);
  assert.equal(rowMicroA.downstreamStatus, 'autoCreate');
  assert.equal(rowMicroA.derivedDeployRoot, '/opt/yuyan/html/dmDataService');
  assert.equal(rowMicroA.canPromote, true);

  const rowMicroB = res.matrix.rows.find((r) => r.sourceTarget.id === res.ids.microB);
  assert.equal(rowMicroB.downstreamStatus, 'autoCreate');
  assert.equal(rowMicroB.derivedDeployRoot, '/opt/yuyan/html/rbc-filing');

  const rowMobile = res.matrix.rows.find((r) => r.sourceTarget.id === res.ids.mobile);
  assert.equal(rowMobile.downstreamStatus, 'autoCreate');
  assert.equal(rowMobile.derivedDeployRoot, '/opt/yuyan/single/mobile');
  assert.equal(rowMobile.canPromote, true);

  // 反查入口：在部署中心发完微应用 A 即可直接同步至 UAT
  assert.equal(res.microAContexts.length, 1);
  assert.equal(res.microAContexts[0].derivedDeployRoot, '/opt/yuyan/html/dmDataService');
  assert.equal(res.microAContexts[0].canPromote, true);

  // 无 toAnchorTarget 时自动继承 UAT 服务器默认 Nginx 实例
  assert.equal(res.microAEnsured.created, true);
  assert.equal(res.microAEnsured.target.nginxInstanceId, res.ids.uatNgx);
  assert.equal(res.microAEnsured.target.deployRoot, '/opt/yuyan/html/dmDataService');
});
