import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRecordRowMetaMap,
  TABLE_VIRTUAL_X_CONFIG,
  TABLE_VIRTUAL_Y_CONFIG,
} from '../recordTablePolicy.ts';

test('发布历史表格滚动配置：关闭 X 轴虚拟滚动，Y 轴使用原生 scroll 模式且仅在超过 50 行时按需启用', () => {
  assert.equal(TABLE_VIRTUAL_X_CONFIG.enabled, false, '仅 13 列应走原生横向合成滚动，禁止反复卸载重建单元格');
  assert.equal(TABLE_VIRTUAL_Y_CONFIG.enabled, true);
  assert.equal(TABLE_VIRTUAL_Y_CONFIG.mode, 'scroll', '必须使用 scroll 模式，防止 WKWebView 滚轮劫持吞位移');
  assert.ok(TABLE_VIRTUAL_Y_CONFIG.gt >= 50, '常规 20/50 条分页不应强制开启纵向虚拟滚动');
  assert.ok(TABLE_VIRTUAL_Y_CONFIG.oSize >= 8, '大分页开启纵向虚拟滚动时需配置缓冲区避免边缘抖动');
});

test('buildRecordRowMetaMap：预计算各行元数据并复用稳定的 actionScope 与 failureTipPayload 引用', () => {
  const rows = [
    { id: 1, status: 'success', sha: 'abc12345' },
    { id: 2, status: 'failed', sha: 'def67890' },
  ];

  const metaMap = buildRecordRowMetaMap(rows, {
    buildCommitUrl: (r) => `https://git.local/commit/${r.sha}`,
    getStatusLabel: (r) => (r.status === 'failed' ? '失败' : '成功'),
    getStatusColor: (r) => (r.status === 'failed' ? 'error' : 'success'),
    getFailureTooltip: (r) => (r.status === 'failed' ? '构建失败\n退出码：1' : ''),
  });

  const okMeta = metaMap.get(1);
  assert.ok(okMeta);
  assert.equal(okMeta.commitUrl, 'https://git.local/commit/abc12345');
  assert.equal(okMeta.statusLabel, '成功');
  assert.equal(okMeta.statusColor, 'success');
  assert.equal(okMeta.failureTipPayload, undefined);
  assert.equal(okMeta.actionScope.row, rows[0]);

  const failMeta = metaMap.get(2);
  assert.ok(failMeta);
  assert.deepEqual(failMeta.failureTipPayload, {
    title: '构建失败\n退出码：1',
    placement: 'topLeft',
    maxWidth: 520,
    preLine: true,
  });
  assert.equal(failMeta.actionScope, metaMap.get(2)?.actionScope);
});
