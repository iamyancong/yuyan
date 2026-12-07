import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PIPELINE_DELETE_ADMIN_REASON,
  PIPELINE_READONLY_REASON,
  resolvePipelinePermissions,
} from '../pipelinePermissionPolicy.ts';

test('viewer 只读：不能新建、编辑、删除、同步或调整覆盖规则', () => {
  const p = resolvePipelinePermissions('viewer');
  assert.equal(p.readonly, true);
  assert.equal(p.canEdit, false);
  assert.equal(p.canPromote, false);
  assert.equal(p.canEditOverride, false);
  assert.equal(p.canDeletePipeline, false);
  assert.equal(p.readonlyReason, PIPELINE_READONLY_REASON);
  assert.equal(resolvePipelinePermissions(' Viewer ').readonly, true);
});

test('operator 可编辑与同步，但不能删除整条编排', () => {
  const p = resolvePipelinePermissions('operator');
  assert.equal(p.readonly, false);
  assert.equal(p.canEdit, true);
  assert.equal(p.canPromote, true);
  assert.equal(p.canEditOverride, true);
  assert.equal(p.canDeletePipeline, false);
  assert.equal(p.deleteReason, PIPELINE_DELETE_ADMIN_REASON);
});

test('admin 与网页/本机会话（空角色）拥有全部操作', () => {
  for (const role of ['admin', '', null, undefined]) {
    const p = resolvePipelinePermissions(role);
    assert.equal(p.readonly, false, String(role));
    assert.equal(p.canDeletePipeline, true, String(role));
    assert.equal(p.readonlyReason, '');
    assert.equal(p.deleteReason, '');
  }
});
