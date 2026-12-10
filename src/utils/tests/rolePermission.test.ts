import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEPLOY_ACTION_ENDPOINTS,
  NO_PERMISSION_REASON,
  canRoleCall,
  canRoleDo,
  getRequiredRoles,
  normalizeRole,
  roleDeniedReason,
  type DeployActionKey,
} from '../rolePermission.ts';
import { resolvePipelinePermissions } from '../../views/NginxDeploy/hooks/pipelinePermissionPolicy.ts';
// 后端门禁：前端矩阵必须与它保持一致（parity）
// @ts-expect-error 后端 .mjs 没有类型声明
import { getRequiredRoles as serverRequiredRoles } from '../../../server/services/central-deploy-guard.mjs';

/** 覆盖后端路由矩阵里每一类规则的样本。 */
const SAMPLES: Array<[string, string]> = [
  ['GET', '/targets'], ['HEAD', '/targets'], ['GET', '/central-backup'],
  ['POST', '/targets'], ['POST', '/targets/1/deploy'], ['POST', '/targets/1/deploy/stop'], ['PUT', '/targets/1'],
  ['PUT', '/targets/1/nginx-conf'], ['POST', '/targets/1/nginx-site/sync'], ['POST', '/targets/1/service-actions/restart'],
  ['POST', '/targets/1/openapi/generate'], ['POST', '/targets/1/storage/orphan-assets/preview'], ['DELETE', '/targets/1'],
  ['POST', '/records/1/rollback'], ['POST', '/records/1/undo-rollback'],
  ['POST', '/servers'], ['PUT', '/servers/1'], ['DELETE', '/servers/1'], ['POST', '/servers/1/fs/download-ticket'],
  ['POST', '/servers/1/fs/size'], ['POST', '/servers/1/nginx-runtime/init'], ['POST', '/servers/1/exec'],
  ['POST', '/nginx-instances'], ['PUT', '/environments/1'], ['POST', '/java-runtimes/1'], ['POST', '/jdks'],
  ['POST', '/pipelines'], ['PUT', '/pipelines/1'], ['DELETE', '/pipelines/1'],
  ['POST', '/pipelines/preview-draft'], ['POST', '/pipelines/1/preview'], ['POST', '/pipelines/1/batch-preview'],
  ['POST', '/pipelines/1/promote'], ['POST', '/pipelines/1/batch-promote'], ['POST', '/pipelines/batches/9/retry-failed'],
  ['PUT', '/pipelines/1/overrides'], ['PUT', '/pipelines/1/overrides/auto-sync-batch'], ['DELETE', '/pipelines/1/overrides/2'],
  ['PUT', '/central-backup/settings'], ['POST', '/central-backup/run'], ['POST', '/central-backup/patrol'],
];

test('前端角色矩阵与后端 getRequiredRoles 逐条一致（parity）', () => {
  for (const [method, path] of SAMPLES) {
    assert.deepEqual(getRequiredRoles(method, path), serverRequiredRoles(method, path), `${method} ${path}`);
  }
});

test('viewer：预检类 POST（preview / batch-preview / preview-draft）允许，不能被误灰；真正的写操作被拒', () => {
  assert.equal(canRoleCall('viewer', 'POST', '/pipelines/1/preview'), true);
  assert.equal(canRoleCall('viewer', 'POST', '/pipelines/1/batch-preview'), true);
  assert.equal(canRoleCall('viewer', 'POST', '/pipelines/preview-draft'), true);
  assert.equal(canRoleCall('viewer', 'POST', '/servers/1/fs/download-ticket'), true);
  assert.equal(canRoleDo('viewer', 'previewPromotion'), true);
  assert.equal(canRoleDo('viewer', 'previewBatch'), true);
  for (const action of ['deploy', 'promote', 'editTarget', 'createTarget', 'deleteTarget', 'syncSite', 'serviceAction', 'rollback',
    'createServer', 'deleteServer', 'saveNginxConfig', 'editPipeline', 'deletePipeline', 'saveOverride', 'batchSaveOverride', 'deleteOverride', 'batchPromote'] as DeployActionKey[]) {
    assert.equal(canRoleDo('viewer', action), false, action);
    assert.equal(roleDeniedReason('viewer', action), NO_PERMISSION_REASON, action);
  }
});

test('operator：可发布/同步/编辑/回滚/覆盖规则，不能删除、不能管理服务器；admin 全部可用', () => {
  for (const action of ['deploy', 'promote', 'editTarget', 'createTarget', 'syncSite', 'serviceAction', 'rollback', 'editPipeline', 'saveOverride', 'batchSaveOverride', 'deleteOverride', 'batchPromote'] as DeployActionKey[]) {
    assert.equal(canRoleDo('operator', action), true, action);
  }
  for (const action of ['deleteTarget', 'deleteServer', 'createServer', 'deletePipeline'] as DeployActionKey[]) {
    assert.equal(canRoleDo('operator', action), false, action);
  }
  for (const action of Object.keys(DEPLOY_ACTION_ENDPOINTS) as DeployActionKey[]) {
    assert.equal(canRoleDo('admin', action), true, action);
  }
});

test('空角色（网页 GitLab / 本机会话）与未知角色不灰显，交给后端校验；角色大小写与空白被规范化', () => {
  for (const role of ['', null, undefined, 'guest']) {
    assert.equal(canRoleDo(role, 'deploy'), true, String(role));
    assert.equal(roleDeniedReason(role, 'deleteTarget'), '', String(role));
  }
  assert.equal(normalizeRole(' Viewer '), 'viewer');
  assert.equal(canRoleDo(' VIEWER ', 'deploy'), false);
});

test('发布编排权限策略与矩阵一致：viewer / operator / admin', () => {
  for (const role of ['viewer', 'operator', 'admin'] as const) {
    const p = resolvePipelinePermissions(role);
    assert.equal(p.canEdit, canRoleDo(role, 'editPipeline'), `${role} canEdit`);
    assert.equal(p.canPromote, canRoleDo(role, 'promote'), `${role} canPromote`);
    assert.equal(p.canPromote, canRoleDo(role, 'batchPromote'), `${role} batch`);
    assert.equal(p.canEditOverride, canRoleDo(role, 'saveOverride'), `${role} override`);
    assert.equal(p.canEditOverride, canRoleDo(role, 'batchSaveOverride'), `${role} batchSaveOverride`);
    assert.equal(p.canEditOverride, canRoleDo(role, 'deleteOverride'), `${role} deleteOverride`);
    assert.equal(p.canDeletePipeline, canRoleDo(role, 'deletePipeline'), `${role} delete`);
  }
});
