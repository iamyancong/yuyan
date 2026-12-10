import assert from 'node:assert/strict';
import test from 'node:test';
import {
  autoLayoutLinearGraph,
  buildAssetDockGroups,
  buildGraphFromPipeline,
  buildServerPortalAssets,
  buildServerScopeAssets,
  buildTemplateGraph,
  connectCanvasEdge,
  countStageScopedApps,
  discoverNestedMicroApps,
  inferLocalServerBaseRoot,
  inferUniqueEnvLabel,
  resolveLinearStagesFromGraph,
} from '../pipelineCanvasPolicy.ts';
import type { DeployServer, DeployTarget } from '@/api/deploy';
import type { DeployPipeline } from '@/api/deployPipeline';

const mockServers: DeployServer[] = [
  { id: 1, name: '国寿星河 SIT', host: '192.168.165.13', port: 22, username: 'root', authType: 'password' } as DeployServer,
  { id: 2, name: '国寿 UAT(60)', host: '192.168.165.60', port: 22, username: 'root', authType: 'password' } as DeployServer,
  { id: 3, name: '国寿 PROD(80)', host: '192.168.165.80', port: 22, username: 'root', authType: 'password' } as DeployServer,
];

const mockTargets: DeployTarget[] = [
  {
    id: 101,
    projectName: 'chinalife-portal',
    projectType: 'frontend',
    applicationKind: 'main',
    serverId: 1,
    serverName: '国寿星河 SIT',
    serverHost: '192.168.165.13',
    deployRoot: '/opt/html/portal',
    envName: 'SIT',
  } as DeployTarget,
  {
    id: 102,
    projectName: 'micro-funds',
    projectType: 'frontend',
    applicationKind: 'micro',
    serverId: 1,
    deployRoot: '/opt/html/portal/micro-funds',
    envName: 'SIT',
  } as DeployTarget,
  {
    id: 201,
    projectName: 'chinalife-portal',
    projectType: 'frontend',
    applicationKind: 'main',
    serverId: 2,
    serverName: '国寿 UAT(60)',
    serverHost: '192.168.165.60',
    deployRoot: '/opt/yuyan/html/portal',
    envName: 'UAT',
  } as DeployTarget,
  {
    id: 301,
    projectName: 'chinalife-portal',
    projectType: 'frontend',
    applicationKind: 'main',
    serverId: 3,
    serverName: '国寿 PROD(80)',
    serverHost: '192.168.165.80',
    deployRoot: '/srv/www/portal',
    envName: 'PROD',
  } as DeployTarget,
];

test('discoverNestedMicroApps 与 buildServerPortalAssets 正确统计微应用并置顶门户主应用', () => {
  const microApps = discoverNestedMicroApps(mockTargets[0], mockTargets);
  assert.equal(microApps.length, 1);
  assert.equal(microApps[0].id, 102);

  const assets = buildServerPortalAssets(mockServers, mockTargets);
  assert.equal(assets[0].applicationKind, 'main');
  assert.equal(assets[0].anchorTargetId, 101);
  assert.equal(assets[0].microAppCount, 1);
});

test('inferUniqueEnvLabel 优先识别标准环境简称并避开已占用名称', () => {
  assert.equal(inferUniqueEnvLabel('国寿 SIT 环境', []), 'SIT');
  assert.equal(inferUniqueEnvLabel('国寿 SIT 环境', ['SIT']), 'UAT');
  assert.equal(inferUniqueEnvLabel('custom-qa', ['SIT', 'UAT']), 'custom-qa');
});

test('buildGraphFromPipeline 保留已存坐标并为缺省坐标自动横向排布', () => {
  const pipeline: DeployPipeline = {
    id: 10,
    name: '核心门户 SIT → UAT',
    description: '',
    enabled: true,
    createdBy: 'dev',
    createdAt: '',
    updatedAt: '',
    overrides: [],
    stages: [
      {
        id: 11,
        pipelineId: 10,
        stageOrder: 0,
        envLabel: 'SIT',
        scopeMode: 'anchor',
        baseDeployRoot: '',
        serverId: 1,
        serverName: '国寿星河 SIT',
        serverHost: '192.168.165.13',
        anchorTargetId: 101,
        anchorTargetName: 'chinalife-portal',
        anchorProjectPath: '',
        anchorDeployRoot: '/opt/html/portal',
        anchorApplicationKind: 'main',
        anchorNginxInstanceId: 0,
        anchorVisitUrl: '',
        syncMode: 'artifactSync',
        positionX: 120,
        positionY: 220,
        createdAt: '',
        updatedAt: '',
      },
      {
        id: 12,
        pipelineId: 10,
        stageOrder: 1,
        envLabel: 'UAT',
        scopeMode: 'anchor',
        baseDeployRoot: '',
        serverId: 2,
        serverName: '国寿 UAT(60)',
        serverHost: '192.168.165.60',
        anchorTargetId: 201,
        anchorTargetName: 'chinalife-portal',
        anchorProjectPath: '',
        anchorDeployRoot: '/opt/yuyan/html/portal',
        anchorApplicationKind: 'main',
        anchorNginxInstanceId: 0,
        anchorVisitUrl: '',
        syncMode: 'rebuildCommit',
        positionX: null,
        positionY: null,
        createdAt: '',
        updatedAt: '',
      },
    ],
  };

  const { nodes, edges } = buildGraphFromPipeline(pipeline, { allTargets: mockTargets });
  assert.equal(nodes.length, 2);
  assert.deepEqual(nodes[0].position, { x: 120, y: 220 });
  assert.equal(nodes[0].data.microAppCount, 1);
  assert.equal(edges.length, 1);
  assert.equal(edges[0].data?.syncMode, 'rebuildCommit');
});

test('connectCanvasEdge 拦截自环与闭环，并平滑替换同源旧出边', () => {
  const template = buildTemplateGraph('sit-uat-prod', mockServers, mockTargets);
  const [n1, n2, n3] = template.nodes;

  // 自环拦截
  const selfRes = connectCanvasEdge({ source: n1.id, target: n1.id }, template.nodes, template.edges);
  assert.equal(selfRes.ok, false);

  // 闭环拦截（n3 -> n1 会与 n1 -> n2 -> n3 成环）
  const cycleRes = connectCanvasEdge({ source: n3.id, target: n1.id }, template.nodes, template.edges);
  assert.equal(cycleRes.ok, false);
  assert.match(cycleRes.reason || '', /闭环/);

  // 改连 n1 -> n3 应替换旧出边 n1 -> n2 和旧入边 n2 -> n3
  const rewireRes = connectCanvasEdge({ source: n1.id, target: n3.id }, template.nodes, template.edges);
  assert.equal(rewireRes.ok, true);
  assert.equal(rewireRes.replacedCount, 2);
  assert.equal(rewireRes.edges.length, 1);
  assert.equal(rewireRes.edges[0].source, n1.id);
  assert.equal(rewireRes.edges[0].target, n3.id);
});

test('resolveLinearStagesFromGraph 能反解有序阶段并定位孤立或未配置节点', () => {
  const template = buildTemplateGraph('sit-uat-prod', mockServers, mockTargets);
  const okResult = resolveLinearStagesFromGraph(template.nodes, template.edges);
  assert.equal(okResult.ok, true);
  if (okResult.ok) {
    assert.deepEqual(
      okResult.stages.map((s) => s.envLabel),
      ['SIT', 'UAT', 'PROD']
    );
    assert.equal(okResult.stages[0].anchorTargetId, 101);
    assert.equal(okResult.stages[1].anchorTargetId, 201);
    assert.equal(okResult.stages[2].anchorTargetId, 301);
  }

  // 断开第二条边后应识别未连通节点
  const disconnected = resolveLinearStagesFromGraph(template.nodes, [template.edges[0]]);
  assert.equal(disconnected.ok, false);
  if (!disconnected.ok) {
    assert.equal(disconnected.focusNodeId, template.nodes[2].id);
  }

  // 自动排版将主链与孤立节点分离排布
  const laidOut = autoLayoutLinearGraph(template.nodes, [template.edges[0]]);
  assert.ok(laidOut[2].position.y > laidOut[0].position.y);
});

test('buildAssetDockGroups 默认过滤子微应用、支持按项目/按服务器分组、微应用搜索穿透与同门户置顶', () => {
  const extendedTargets: DeployTarget[] = [
    ...mockTargets,
    // 未标注 applicationKind 但路径嵌套在门户根目录下的历史子微应用，也应自动去噪
    {
      id: 103,
      projectName: '国寿海外驾驶舱',
      projectType: 'frontend',
      applicationKind: '',
      serverId: 1,
      deployRoot: '/opt/html/portal/cockpit',
      envName: 'SIT',
    } as DeployTarget,
    // 同服务器上的独立部署前端应用（不在门户目录下），应保留
    {
      id: 104,
      projectName: 'Yssschedulerfront',
      projectType: 'frontend',
      applicationKind: '',
      serverId: 1,
      deployRoot: '/opt/scheduler-web/html',
      envName: 'SIT',
    } as DeployTarget,
    // 另一套门户主应用（位于服务器 2），用于验证画布同门户置顶排序
    {
      id: 202,
      projectName: 'alpha-portal',
      projectType: 'frontend',
      applicationKind: 'main',
      serverId: 2,
      deployRoot: '/opt/yuyan/alpha',
      envName: 'UAT',
    } as DeployTarget,
    {
      id: 302,
      projectName: 'alpha-portal',
      projectType: 'frontend',
      applicationKind: 'main',
      serverId: 3,
      deployRoot: '/srv/www/alpha',
      envName: 'PROD',
    } as DeployTarget,
  ];

  const assets = buildServerPortalAssets(mockServers, extendedTargets);

  // 102（显式 micro）与 103（子路径未标 kind）均被识别为子微应用；104 独立应用保留
  const micro102 = assets.find((a) => a.anchorTargetId === 102);
  const micro103 = assets.find((a) => a.anchorTargetId === 103);
  const standalone104 = assets.find((a) => a.anchorTargetId === 104);
  const portal101 = assets.find((a) => a.anchorTargetId === 101);
  assert.equal(micro102?.isNestedMicroApp, true);
  assert.equal(micro103?.isNestedMicroApp, true);
  assert.equal(micro103?.parentAnchorTargetName, 'chinalife-portal');
  assert.equal(standalone104?.isNestedMicroApp, false);
  assert.deepEqual(portal101?.nestedMicroAppNames.slice().sort(), ['micro-funds', '国寿海外驾驶舱']);

  // 1) 按项目分组：画布中已放 chinalife-portal(101)，应置顶 chinalife-portal（即便字母顺序在 alpha-portal 之后）
  const byProject = buildAssetDockGroups(assets, {
    groupBy: 'project',
    usedAnchorTargetIds: [101],
  });
  assert.equal(byProject.hiddenMicroAppCount, 2);
  assert.equal(byProject.visibleBaseCount, 6);
  assert.deepEqual(
    byProject.groups.map((g) => g.title),
    ['chinalife-portal', 'alpha-portal', 'Yssschedulerfront']
  );
  assert.equal(byProject.groups[0].isCanvasRelated, true);
  assert.equal(byProject.groups[0].totalCount, 3);
  assert.equal(byProject.groups[0].usedCount, 1);
  assert.equal(byProject.groups[0].availableCount, 2);

  // 2) 开启「隐藏已入画布」后，同门户剩余 2 个环境仍应置顶且保留同门户标识
  const hideUsedRes = buildAssetDockGroups(assets, {
    groupBy: 'project',
    usedAnchorTargetIds: [101],
    hideUsed: true,
  });
  assert.equal(hideUsedRes.groups[0].title, 'chinalife-portal');
  assert.equal(hideUsedRes.groups[0].isCanvasRelated, true);
  assert.equal(hideUsedRes.groups[0].totalCount, 2);

  // 3) 默认隐藏子微应用时，搜索子微应用名「驾驶舱」应穿透命中其父门户并带出 matchedMicroAppNames
  const microSearchRes = buildAssetDockGroups(assets, {
    groupBy: 'project',
    keyword: '驾驶舱',
  });
  assert.equal(microSearchRes.groups.length, 1);
  assert.equal(microSearchRes.groups[0].items.length, 1);
  assert.equal(microSearchRes.groups[0].items[0].asset.anchorTargetId, 101);
  assert.deepEqual(microSearchRes.groups[0].items[0].matchedMicroAppNames, ['国寿海外驾驶舱']);

  // 4) 按服务器分组 + 展开含子微应用
  const byServerWithMicro = buildAssetDockGroups(assets, {
    groupBy: 'server',
    usedAnchorTargetIds: [202],
    showNestedMicroApps: true,
  });
  // 服务器 2 含画布节点 202，服务器 3 含同门户 alpha-portal(302)，均标记为画布关联置顶于服务器 1 之前
  assert.equal(byServerWithMicro.groups[0].isCanvasRelated, true);
  const server1Group = byServerWithMicro.groups.find((g) => g.key === 'server:1');
  assert.equal(server1Group?.totalCount, 4);
  assert.equal(server1Group?.items[0].asset.anchorTargetId, 101);
});

test('buildTemplateGraph 自动避开子微应用作为阶段锚点', () => {
  // 只有 1 个主应用 + 1 个子微应用，套用 SIT -> UAT 模板时 UAT 不应误绑子微应用
  const onlyOnePortalTargets = mockTargets.filter((t) => t.id === 101 || t.id === 102);
  const template = buildTemplateGraph('sit-uat', mockServers, onlyOnePortalTargets);
  assert.equal(template.nodes[0].data.anchorTargetId, 101);
  assert.equal(template.nodes[1].data.anchorTargetId, undefined);
  assert.equal(template.nodes[0].data.scopeMode, 'server');
  assert.equal(template.nodes[1].data.serverId, 2);
});

test('inferLocalServerBaseRoot / countStageScopedApps / buildServerScopeAssets 支持整服合并与无锚点 UAT 校验', () => {
  const flatTargets: DeployTarget[] = [
    { id: 1, projectName: 'portal', projectType: 'frontend', applicationKind: 'main', serverId: 1, deployRoot: '/home/app/frontend/html', envName: 'SIT' } as DeployTarget,
    { id: 2, projectName: 'dm-svc', projectType: 'frontend', applicationKind: 'micro', serverId: 1, deployRoot: '/home/app/frontend/html/dmDataService', envName: 'SIT' } as DeployTarget,
    { id: 3, projectName: 'rbc', projectType: 'frontend', applicationKind: 'micro', serverId: 1, deployRoot: '/home/app/frontend/html/rbc', envName: 'SIT' } as DeployTarget,
    { id: 4, projectName: 'mobile', projectType: 'frontend', applicationKind: '', serverId: 1, deployRoot: '/home/app/frontend/single/mobile', envName: 'SIT' } as DeployTarget,
  ];

  const rootInfo = inferLocalServerBaseRoot(mockServers[0], flatTargets);
  assert.equal(rootInfo.recommendedRoot, '/home/app/frontend/html');

  const serverCount = countStageScopedApps(
    { serverId: 1, scopeMode: 'server', baseDeployRoot: '/home/app/frontend/html' },
    flatTargets
  );
  assert.equal(serverCount.appCount, 4);
  assert.equal(serverCount.mainAppCount, 1);
  assert.equal(serverCount.microAppCount, 2);
  assert.equal(serverCount.linkedAppCount, 1);

  const rootOnlyCount = countStageScopedApps(
    { serverId: 1, scopeMode: 'root', baseDeployRoot: '/home/app/frontend/html' },
    flatTargets
  );
  assert.equal(rootOnlyCount.appCount, 3, '目录空间模式仅纳入基准目录下的 3 个应用');

  const scopeAssets = buildServerScopeAssets(mockServers, flatTargets);
  assert.equal(scopeAssets[0].serverId, 1);
  assert.equal(scopeAssets[0].frontendTargetCount, 4);
  assert.equal(scopeAssets[0].recommendedBaseRoot, '/home/app/frontend/html');

  // 整服模式下即使 UAT 还没有任何前端目标（无 anchorTargetId），也能合法通过画布反解
  const tpl = buildTemplateGraph('sit-uat', mockServers, flatTargets);
  const resolved = resolveLinearStagesFromGraph(tpl.nodes, tpl.edges);
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.stages[0].scopeMode, 'server');
    assert.equal(resolved.stages[1].serverId, 2);
    assert.equal(resolved.stages[1].anchorTargetId, null);
  }
});

test('buildGraphFromPipeline 与 resolveLinearStagesFromGraph 正确透传 autoSync 与 autoSyncLastRun', () => {
  const lastRun = {
    status: 'needs_confirmation',
    sourceRecordId: 88,
    batchId: 'batch-88',
    errorCode: 'extra_cleanup_confirmation_required',
    lastError: '检测到额外清理项，需要人工确认',
    attempts: 1,
    updatedAt: '2026-12-09T11:30:00.000Z',
  };
  const pipeline: DeployPipeline = {
    id: 20,
    name: '自动同步链路',
    description: '',
    enabled: true,
    createdBy: 'dev',
    createdAt: '',
    updatedAt: '',
    overrides: [],
    stages: [
      {
        id: 21,
        pipelineId: 20,
        stageOrder: 0,
        envLabel: 'SIT',
        scopeMode: 'anchor',
        baseDeployRoot: '',
        serverId: 1,
        serverName: 'SIT',
        serverHost: '192.168.165.13',
        anchorTargetId: 101,
        anchorTargetName: 'chinalife-portal',
        anchorProjectPath: '',
        anchorDeployRoot: '/opt/html/portal',
        anchorApplicationKind: 'main',
        anchorNginxInstanceId: 0,
        anchorVisitUrl: '',
        syncMode: 'artifactSync',
        autoSync: false,
        autoSyncLastRun: null,
        createdAt: '',
        updatedAt: '',
      },
      {
        id: 22,
        pipelineId: 20,
        stageOrder: 1,
        envLabel: 'UAT',
        scopeMode: 'anchor',
        baseDeployRoot: '',
        serverId: 2,
        serverName: 'UAT',
        serverHost: '192.168.165.60',
        anchorTargetId: 201,
        anchorTargetName: 'chinalife-portal',
        anchorProjectPath: '',
        anchorDeployRoot: '/opt/yuyan/html/portal',
        anchorApplicationKind: 'main',
        anchorNginxInstanceId: 0,
        anchorVisitUrl: '',
        syncMode: 'artifactSync',
        autoSync: true,
        autoSyncLastRun: lastRun,
        createdAt: '',
        updatedAt: '',
      },
    ],
  };

  const { nodes, edges } = buildGraphFromPipeline(pipeline, { allTargets: mockTargets });
  assert.equal(edges.length, 1);
  assert.equal(edges[0].data?.autoSync, true);
  assert.deepEqual(edges[0].data?.autoSyncLastRun, lastRun);

  const resolved = resolveLinearStagesFromGraph(nodes, edges);
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.stages[0].autoSync, false);
    assert.equal(resolved.stages[1].autoSync, true);
  }
});
