import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveBatchPromoteReason,
  resolveCreateReason,
  resolveDeployActionReason,
  resolveMatrixWriteReason,
  ROW_ACTION_ROLE_KEY,
} from '../deployActionReasons.ts';

const DENIED = '当前角色无权限';

test('viewer：所有写操作置灰并提示「当前角色无权限」', () => {
  for (const key of Object.keys(ROW_ACTION_ROLE_KEY)) {
    assert.equal(resolveDeployActionReason(key, { role: 'viewer' }), DENIED, key);
  }
});

test('viewer：只读入口与预检入口不被误灰（同步下游只打开预检，后端对全角色开放）', () => {
  for (const key of ['progress', 'serviceLogs', 'logs', 'browseFs', 'nginxManage', 'promote']) {
    assert.equal(resolveDeployActionReason(key, { role: 'viewer' }), '', key);
  }
});

test('operator：可发布/编辑/回滚/启停，但不能删除目标、管理服务器', () => {
  for (const key of ['deploy', 'edit', 'syncSite', 'startService', 'openapi', 'rollback', 'undoRollback', 'promote']) {
    assert.equal(resolveDeployActionReason(key, { role: 'operator' }), '', key);
  }
  for (const key of ['delete', 'test', 'nginxInit', 'serverEdit', 'serverDelete']) {
    assert.equal(resolveDeployActionReason(key, { role: 'operator' }), DENIED, key);
  }
});

test('admin 与空角色（网页/本机会话）不灰显', () => {
  for (const role of ['admin', '', undefined, null]) {
    for (const key of Object.keys(ROW_ACTION_ROLE_KEY)) {
      assert.equal(resolveDeployActionReason(key, { role }), '', `${String(role)}:${key}`);
    }
  }
});

test('原因优先级：无权限 > 中心不可用 > 目标运行中 > 表单忙', () => {
  assert.equal(resolveDeployActionReason('deploy', { role: 'viewer', centralUnavailable: true }), DENIED);
  assert.match(resolveDeployActionReason('deploy', { role: 'admin', centralUnavailable: true }), /中心服务暂不可用/);
  assert.match(resolveDeployActionReason('deploy', { role: 'operator', targetRuntimeUnconfirmed: true }), /正在确认部署目标运行状态/);
  assert.match(resolveDeployActionReason('edit', { role: 'admin', targetRunning: true, formBusy: true }), /正在执行任务/);
  assert.match(resolveDeployActionReason('edit', { role: 'admin', formBusy: true }), /正在保存/);
  assert.match(resolveDeployActionReason('promote', { role: 'viewer', centralUnavailable: true }), /中心服务暂不可用/);
});

test('头部「新增」：新增服务器仅 admin，新增部署目标 operator 及以上', () => {
  assert.equal(resolveCreateReason('server', 'viewer'), DENIED);
  assert.equal(resolveCreateReason('server', 'operator'), DENIED);
  assert.equal(resolveCreateReason('server', 'admin'), '');
  assert.equal(resolveCreateReason('target', 'viewer'), DENIED);
  assert.equal(resolveCreateReason('target', 'operator'), '');
  assert.equal(resolveCreateReason('target', ''), '');
});

test('批量同步按钮：按原因区分文案（无权限 > 中心不可用 > 未勾选）', () => {
  assert.equal(resolveBatchPromoteReason({ selectedCount: 0 }), '请先勾选要同步的应用');
  assert.equal(resolveBatchPromoteReason({ selectedCount: 3, readonly: true }), DENIED);
  assert.equal(resolveBatchPromoteReason({ selectedCount: 0, readonly: true }), DENIED);
  assert.match(resolveBatchPromoteReason({ selectedCount: 2, centralUnavailable: true }), /中心服务暂不可用/);
  assert.match(resolveBatchPromoteReason({ selectedCount: 0, centralUnavailable: true }), /中心服务暂不可用/);
  assert.equal(resolveBatchPromoteReason({ selectedCount: 2 }), '');
});

test('矩阵行内改写规则 / 纳管应用：viewer 置灰，中心不可用同样置灰', () => {
  assert.equal(resolveMatrixWriteReason({ readonly: true }), DENIED);
  assert.match(resolveMatrixWriteReason({ centralUnavailable: true }), /中心服务暂不可用/);
  assert.equal(resolveMatrixWriteReason({}), '');
});
