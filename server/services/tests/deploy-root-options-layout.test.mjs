import test from 'node:test';
import assert from 'node:assert/strict';
import { decorateDeployRootOptions } from '../deploy-root-options-service.mjs';

const scanResult = {
  rootExists: true,
  rootHasIndex: true,
  truncated: false,
  directories: [
    { name: 'chinalife-hk-dashboard', path: '/home/app/frontend/html/chinalife-hk-dashboard' },
    { name: 'dataService', path: '/home/app/frontend/html/dataService' },
  ],
};

test('下拉布局：返回同物理机目标的主应用标记，跨工作区目标脱敏，编辑时排除自身', () => {
  const own = [
    { id: 1, teamId: 'a', deployRoot: '/home/app/frontend/html/chinalife-hk-dashboard', projectName: '国寿海外驾驶舱', defaultBranch: 'dev', envName: '测试', projectType: 'frontend', applicationKind: 'micro' },
  ];
  const physical = [
    ...own,
    { id: 2, teamId: 'a', deployRoot: '/home/app/frontend/html', projectName: '门户', projectDescription: '门户主应用', projectType: 'frontend', applicationKind: '' },
    { id: 3, teamId: 'b', deployRoot: '/home/app/frontend/html/dataService', projectName: '隐私项目B', projectDescription: '', projectType: 'frontend', applicationKind: '' },
    { id: 4, teamId: 'b', deployRoot: '/srv/backend/api', projectName: '隐私后端B', projectType: 'backend', applicationKind: '' },
    { id: 5, teamId: 'a', deployRoot: '/srv/main-kind', projectName: 'portal', projectType: 'frontend', applicationKind: 'main' },
    { id: 6, teamId: 'a', deployRoot: '/srv/fake-main', projectName: '伪主应用', projectType: 'frontend', applicationKind: 'micro' },
  ];
  const out = decorateDeployRootOptions('/home/app/frontend/html', scanResult, own, 0, { currentTeamId: 'a', physicalTargets: physical });
  const byPath = Object.fromEntries(out.existingTargets.map((t) => [t.path, t]));
  assert.equal(out.existingTargets.length, 6);
  assert.equal(byPath['/home/app/frontend/html'].isMain, true);
  assert.equal(byPath['/srv/main-kind'].isMain, true);
  assert.equal(byPath['/srv/fake-main'].isMain, false);
  assert.equal(byPath['/home/app/frontend/html/dataService'].sameWorkspace, false);
  assert.equal(byPath['/home/app/frontend/html/dataService'].projectName, undefined);
  assert.equal(byPath['/srv/backend/api'].projectType, 'backend');
  assert.equal(JSON.stringify(out).includes('隐私'), false, '跨工作区项目名不能出现在下拉数据中');

  // 跨工作区同路径前端目标标记占用，但不带名称
  const crossOccupied = out.items.find((item) => item.path.endsWith('/dataService'));
  assert.equal(crossOccupied.occupied, true);
  assert.equal(crossOccupied.occupiedBy[0].projectName, '');
  assert.equal(crossOccupied.occupiedBy[0].crossWorkspace, true);
  // 同工作区主应用自身占用根目录；后端目标不计入前端占用
  assert.equal(out.items.find((item) => item.kind === 'root').occupied, true);
  const backendOnly = decorateDeployRootOptions('/home/app/frontend/html', scanResult, [], 0, {
    currentTeamId: 'a',
    physicalTargets: [{ id: 4, teamId: 'b', deployRoot: '/home/app/frontend/html', projectName: '隐私后端B', projectType: 'backend' }],
  });
  assert.equal(backendOnly.items.find((item) => item.kind === 'root').occupied, false);
  assert.equal(backendOnly.existingTargets[0].projectType, 'backend');

  const editing = decorateDeployRootOptions('/home/app/frontend/html', scanResult, own, 2, { currentTeamId: 'a', physicalTargets: physical });
  assert.equal(editing.existingTargets.some((t) => t.targetId === 2), false);
});

test('下拉布局：未提供物理机目标时退回当前工作区目标列表', () => {
  const own = [
    { id: 1, deployRoot: '/home/app/frontend/html', projectName: '门户主应用', defaultBranch: 'dev', envName: '测试' },
  ];
  const out = decorateDeployRootOptions('/home/app/frontend/html', scanResult, own, 0);
  assert.equal(out.existingTargets.length, 1);
  assert.equal(out.existingTargets[0].isMain, true);
  assert.equal(out.items.find((item) => item.kind === 'root').occupied, true);
});
