import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTargetPipelineBadgeMap,
  countPendingPromotionApps,
  filterPipelineMatrixRows,
  filterTargetsByManagedVisibility,
  getPromotionSyncModeLabel,
  isPipelineRowBatchSelectable,
} from '../pipelineMatrixPolicy.ts';
import type { DeployPipeline, PipelineMatrixRow } from '@/api/deployPipeline';

function makeRow(overrides: Partial<PipelineMatrixRow>): PipelineMatrixRow {
  return {
    key: '1:2',
    role: 'micro',
    relativePath: 'micro-order',
    sourceTarget: {
      id: 1,
      projectId: 10,
      projectName: 'micro-order',
      projectDescription: '订单中心',
      projectPath: 'fe/micro-order',
      repositoryUrl: 'https://git.local/fe/micro-order.git',
      defaultBranch: 'dev',
      envName: 'SIT',
      applicationKind: 'micro',
      serverId: 1,
      serverName: 'SIT',
      serverHost: '10.0.0.1',
      deployRoot: '/www/sit/portal/micro-order',
      uploadStrategy: 'overlayKeepAssets',
      visitUrl: '',
      managedByPipelineId: null,
      originTargetId: null,
    },
    sourceVersion: {
      recordId: 101,
      commitSha: 'aaaa1111',
      commitMessage: 'feat: order',
      branch: 'dev',
      action: 'deploy',
      operator: 'dev',
      finishedAt: '2026-12-01T00:00:00Z',
    },
    downstreamStatus: 'matched',
    matchSource: 'path',
    downstreamTarget: null,
    downstreamVersion: null,
    derivedDeployRoot: '/www/uat/portal/micro-order',
    willAutoCreateTarget: false,
    syncMode: 'artifactSync',
    candidates: [],
    reason: '',
    diffStatus: 'ahead',
    canPromote: true,
    override: null,
    ...overrides,
  };
}

test('pipelineMatrixPolicy: 状态筛选胶囊、关键字搜索与批量可选规则', () => {
  const rows: PipelineMatrixRow[] = [
    makeRow({ key: '1', diffStatus: 'ahead', canPromote: true }),
    makeRow({ key: '2', diffStatus: 'notDeployed', canPromote: true, sourceTarget: { ...makeRow({}).sourceTarget, id: 2, projectName: 'micro-bill' } }),
    makeRow({ key: '3', diffStatus: 'aligned', canPromote: true, sourceTarget: { ...makeRow({}).sourceTarget, id: 3, projectName: 'portal-main' } }),
    makeRow({ key: '4', diffStatus: 'ambiguous', canPromote: false, sourceTarget: { ...makeRow({}).sourceTarget, id: 4, projectName: 'micro-dup' } }),
    makeRow({ key: '5', diffStatus: 'sourceNotDeployed', canPromote: false, sourceTarget: { ...makeRow({}).sourceTarget, id: 5, projectName: 'micro-empty' } }),
  ];

  assert.equal(filterPipelineMatrixRows(rows, 'pending').length, 2);
  assert.equal(filterPipelineMatrixRows(rows, 'aligned').length, 1);
  assert.equal(filterPipelineMatrixRows(rows, 'all', 'bill').length, 1);
  assert.equal(countPendingPromotionApps({ ahead: 3, notDeployed: 2 }), 5);

  assert.equal(isPipelineRowBatchSelectable(rows[0]), true);
  assert.equal(isPipelineRowBatchSelectable(rows[1]), true);
  assert.equal(isPipelineRowBatchSelectable(rows[3]), false);
  assert.equal(isPipelineRowBatchSelectable(rows[4]), false);
  assert.equal(getPromotionSyncModeLabel('artifactSync'), '复用产物直推');
  assert.equal(getPromotionSyncModeLabel('rebuildCommit'), '同 Commit 重建');
});

test('pipelineMatrixPolicy: 托管目标折叠与目标列表下游编排徽标映射', () => {
  const targets = [
    { id: 1, serverId: 1, deployRoot: '/www/sit/portal', projectType: 'frontend' as const, managedByPipelineId: null },
    { id: 2, serverId: 1, deployRoot: '/www/sit/portal/micro-order', projectType: 'frontend' as const, managedByPipelineId: null },
    { id: 3, serverId: 1, deployRoot: '/www/sit/portal/micro-excluded', projectType: 'frontend' as const, managedByPipelineId: null },
    { id: 4, serverId: 2, deployRoot: '/www/uat/portal/micro-order', projectType: 'frontend' as const, managedByPipelineId: 9 },
  ];

  const collapsed = filterTargetsByManagedVisibility(targets, false);
  assert.equal(collapsed.visibleTargets.length, 3);
  assert.equal(collapsed.hiddenManagedCount, 1);

  const expanded = filterTargetsByManagedVisibility(targets, true);
  assert.equal(expanded.visibleTargets.length, 4);
  assert.equal(expanded.hiddenManagedCount, 0);

  const pipeline: DeployPipeline = {
    id: 9,
    name: '主门户链路',
    description: '',
    enabled: true,
    createdBy: 'admin',
    createdAt: '',
    updatedAt: '',
    stages: [
      {
        id: 11, pipelineId: 9, stageOrder: 0, envLabel: 'SIT', scopeMode: 'anchor', baseDeployRoot: '', serverId: 1, serverName: 'SIT', serverHost: '10.0.0.1',
        anchorTargetId: 1, anchorTargetName: 'portal', anchorProjectPath: 'fe/portal', anchorDeployRoot: '/www/sit/portal',
        anchorApplicationKind: 'main', anchorNginxInstanceId: 1, anchorVisitUrl: '', syncMode: 'artifactSync', createdAt: '', updatedAt: '',
      },
      {
        id: 12, pipelineId: 9, stageOrder: 1, envLabel: 'UAT', scopeMode: 'anchor', baseDeployRoot: '', serverId: 2, serverName: 'UAT', serverHost: '10.0.0.2',
        anchorTargetId: 99, anchorTargetName: 'portal', anchorProjectPath: 'fe/portal', anchorDeployRoot: '/www/uat/portal',
        anchorApplicationKind: 'main', anchorNginxInstanceId: 2, anchorVisitUrl: '', syncMode: 'artifactSync', createdAt: '', updatedAt: '',
      },
    ],
    overrides: [
      {
        id: 1, pipelineId: 9, sourceTargetId: 3, toStageId: 12, targetId: null, syncMode: '', excluded: true, customRelativePath: '', customDeployRoot: '', createdAt: '', updatedAt: '',
      },
    ],
  };

  const badgeMap = buildTargetPipelineBadgeMap([pipeline], targets);
  assert.equal(badgeMap.get(1)?.[0]?.toEnvLabel, 'UAT');
  assert.equal(badgeMap.get(2)?.[0]?.toEnvLabel, 'UAT');
  assert.equal(badgeMap.has(3), false, '已排除的微应用不展示下游流转入口');
  assert.equal(badgeMap.has(4), false, 'UAT 末阶段目标无下游流转入口');
});

test('pipelineMatrixPolicy: 整服前端与目录空间模式自动为同服兄弟目录及独立前端生成下游同步徽标', () => {
  const targets = [
    { id: 10, serverId: 1, deployRoot: '/home/app/frontend/html/main', projectType: 'frontend' as const, managedByPipelineId: null },
    { id: 11, serverId: 1, deployRoot: '/home/app/frontend/html/dmDataService', projectType: 'frontend' as const, managedByPipelineId: null },
    { id: 12, serverId: 1, deployRoot: '/home/app/frontend/single/mobile', projectType: 'frontend' as const, managedByPipelineId: null },
  ];

  const serverScopePipeline: DeployPipeline = {
    id: 20,
    name: '整服 SIT → UAT',
    description: '',
    enabled: true,
    createdBy: 'admin',
    createdAt: '',
    updatedAt: '',
    stages: [
      {
        id: 21, pipelineId: 20, stageOrder: 0, envLabel: 'SIT', scopeMode: 'server', baseDeployRoot: '/home/app/frontend/html',
        serverId: 1, serverName: 'SIT', serverHost: '127.0.0.1', anchorTargetId: null, anchorTargetName: '', anchorProjectPath: '',
        anchorDeployRoot: '', anchorApplicationKind: '', anchorNginxInstanceId: 0, anchorVisitUrl: '', syncMode: 'artifactSync', createdAt: '', updatedAt: '',
      },
      {
        id: 22, pipelineId: 20, stageOrder: 1, envLabel: 'UAT', scopeMode: 'server', baseDeployRoot: '/opt/yuyan/html',
        serverId: 2, serverName: 'UAT', serverHost: '10.0.0.60', anchorTargetId: null, anchorTargetName: '', anchorProjectPath: '',
        anchorDeployRoot: '', anchorApplicationKind: '', anchorNginxInstanceId: 0, anchorVisitUrl: '', syncMode: 'artifactSync', createdAt: '', updatedAt: '',
      },
    ],
    overrides: [],
  };

  const serverBadges = buildTargetPipelineBadgeMap([serverScopePipeline], targets);
  assert.equal(serverBadges.get(10)?.[0]?.toEnvLabel, 'UAT');
  assert.equal(serverBadges.get(11)?.[0]?.toEnvLabel, 'UAT');
  assert.equal(serverBadges.get(12)?.[0]?.toEnvLabel, 'UAT', '整服模式包含目录外独立应用');

  const rootScopePipeline: DeployPipeline = {
    ...serverScopePipeline,
    id: 21,
    stages: serverScopePipeline.stages.map((st) => ({ ...st, scopeMode: 'root' as const })),
  };
  const rootBadges = buildTargetPipelineBadgeMap([rootScopePipeline], targets);
  assert.equal(rootBadges.get(10)?.[0]?.toEnvLabel, 'UAT');
  assert.equal(rootBadges.get(11)?.[0]?.toEnvLabel, 'UAT');
  assert.equal(rootBadges.has(12), false, '目录空间模式不自动纳入目录外独立应用');
});
