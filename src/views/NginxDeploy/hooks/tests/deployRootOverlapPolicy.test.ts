import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assessDeployRootPathLayout,
  createDeployRootSelectOptions,
  isCurrentDeployTargetMain,
} from '../deployRootRecommendationPolicy.ts';
import type { DeployRootOptionsResult, DeployRootTargetLayout } from '../../../../api/deploy';

const scan = (paths: string[]) => ({
  kind: 'application' as const,
  exists: true,
  hasIndexHtml: true,
  occupied: false,
  occupiedBy: [],
  name: '',
  path: '',
});

function result(existingTargets: DeployRootTargetLayout[], dirs: string[]): DeployRootOptionsResult {
  return {
    configuredRoot: '/home/app/frontend/html',
    nginxInstanceId: 1,
    truncated: false,
    existingTargets,
    items: [
      { kind: 'root', name: 'html', path: '/home/app/frontend/html', exists: true, hasIndexHtml: true, occupied: false, occupiedBy: [] },
      ...dirs.map((p) => ({ ...scan([]), name: p.split('/').pop() || p, path: p })),
    ],
  };
}

const children: DeployRootTargetLayout[] = [
  { targetId: 1, path: '/home/app/frontend/html/chinalife-hk-dashboard', projectType: 'frontend', isMain: false, sameWorkspace: true, projectName: '国寿海外驾驶舱', branch: 'dev', envName: '测试' },
  { targetId: 2, path: '/home/app/frontend/html/dataService', projectType: 'frontend', isMain: false, sameWorkspace: true, projectName: 'dm-data-service', branch: 'dev', envName: '测试' },
];

test('主应用判定与服务端一致：识别结果优先，其次 applicationKind，最后名称/描述', () => {
  assert.equal(isCurrentDeployTargetMain({ status: 'resolved', kind: 'main' } as never, { applicationKind: 'micro' }), true);
  assert.equal(isCurrentDeployTargetMain({ status: 'resolved', kind: 'micro' } as never, { projectName: '门户主应用' }), false);
  assert.equal(isCurrentDeployTargetMain(null, { applicationKind: 'main' }), true);
  assert.equal(isCurrentDeployTargetMain(null, { applicationKind: '', projectDescription: '数据中台主应用' }), true);
  assert.equal(isCurrentDeployTargetMain(null, { projectName: 'child' }), false);
});

test('主应用推荐共享根目录：包含子应用时不禁用，并说明包含子应用', () => {
  const options = createDeployRootSelectOptions(
    result(children, children.map((c) => c.path)),
    '/home/app/frontend/html',
    { status: 'resolved', kind: 'main', reason: '项目名称或描述已标注为主应用' } as never,
    { projectName: 'Yss Datamiddle Frontend Ai' }
  );
  const recommended = options[0];
  assert.equal(recommended.value, '/home/app/frontend/html');
  assert.equal(recommended.disabled, false);
  assert.equal(recommended.section, '智能推荐 · 共享目录');
  assert.match(recommended.description, /包含子应用（已有 2 个）/);
  const child = options.find((o) => o.value.endsWith('/dataService'));
  assert.equal(child?.disabled, true);
  assert.equal(child?.section, '已占用');
});

test('子应用目录位于主应用目录下：说明位于主应用目录下且不禁用', () => {
  const targets: DeployRootTargetLayout[] = [
    { targetId: 9, path: '/home/app/frontend/html', projectType: 'frontend', isMain: true, sameWorkspace: true, projectName: '门户主应用' },
  ];
  const options = createDeployRootSelectOptions(
    result(targets, ['/home/app/frontend/html/new-app']),
    '/home/app/frontend/html/new-app',
    { status: 'resolved', kind: 'micro', appName: 'new-app' } as never,
    { applicationKind: 'micro' }
  );
  assert.equal(options[0].disabled, false);
  assert.match(options[0].description, /位于主应用目录下/);
  const rootOption = options.find((o) => o.value === '/home/app/frontend/html');
  assert.equal(rootOption?.disabled, true);
  assert.equal(rootOption?.section, '已占用');
});

test('会被拒绝的嵌套在保存前禁用并说明：非主应用包含子目录、位于非主应用目录下、后端重叠', () => {
  const nonMain = assessDeployRootPathLayout('/home/app/frontend/html', children, false);
  assert.equal(nonMain.disabled, true);
  assert.equal(nonMain.section, '目录冲突');
  assert.match(nonMain.description, /保存将被拒绝/);

  const underNonMain = assessDeployRootPathLayout('/home/app/frontend/html/dataService/inner', children, true);
  assert.equal(underNonMain.disabled, true);
  assert.match(underNonMain.description, /位于非主应用「dm-data-service」目录下/);

  const backend: DeployRootTargetLayout[] = [
    { path: '/srv/backend/api', projectType: 'backend', isMain: false, sameWorkspace: true, projectName: '订单服务' },
  ];
  const backendNested = assessDeployRootPathLayout('/srv/backend', backend, true);
  assert.equal(backendNested.disabled, true);
  assert.match(backendNested.description, /后端目标「订单服务」/);
});

test('孙目录：祖先链上存在非主应用时拒绝', () => {
  const targets: DeployRootTargetLayout[] = [
    { path: '/srv/html', projectType: 'frontend', isMain: true, sameWorkspace: true, projectName: '主' },
    { path: '/srv/html/a', projectType: 'frontend', isMain: false, sameWorkspace: true, projectName: 'a' },
  ];
  assert.equal(assessDeployRootPathLayout('/srv/html/a/b', targets, false).disabled, true);
  assert.equal(assessDeployRootPathLayout('/srv/html/b', targets, false).disabled, false);
});

test('跨工作区目标不泄露项目名', () => {
  const targets: DeployRootTargetLayout[] = [
    { path: '/srv/html/x', projectType: 'frontend', isMain: false, sameWorkspace: false },
    { path: '/srv/other', projectType: 'frontend', isMain: false, sameWorkspace: false },
  ];
  const nested = assessDeployRootPathLayout('/srv/html', targets, false);
  assert.equal(nested.disabled, true);
  assert.match(nested.description, /其他工作区/);
  const same = assessDeployRootPathLayout('/srv/other', targets, false);
  assert.equal(same.status, 'occupied');
  assert.equal(same.description, '已被同服务器其他工作区的部署目标占用');
});

test('旧接口没有 existingTargets 时仍按 occupied 标记已占用', () => {
  const legacy: DeployRootOptionsResult = {
    configuredRoot: '/srv/html', nginxInstanceId: 1, truncated: false,
    items: [{ kind: 'root', name: 'html', path: '/srv/html', exists: true, hasIndexHtml: true, occupied: true, occupiedBy: [{ targetId: 1, projectName: '门户', branch: 'main', envName: '测试' }] }],
  };
  const options = createDeployRootSelectOptions(legacy, '/srv/html', { status: 'resolved', kind: 'main' } as never);
  assert.equal(options[0].disabled, true);
  assert.match(options[0].description, /已由 门户 · main · 测试 使用/);
});
