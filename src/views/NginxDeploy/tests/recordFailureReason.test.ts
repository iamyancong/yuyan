import assert from 'node:assert/strict';
import test from 'node:test';
import { describeRecordFailureReason, getDeployRecordStatusPresentation, recordColumns, RELOAD_OUTCOME_UNKNOWN_TIP } from '../constant.ts';

test('发布记录列表不设独立「失败原因」列，原因改由状态列悬浮展示', () => {
  const column = recordColumns.find((item) => item.field === 'errorSummary');
  assert.equal(column, undefined, '不应有独立的失败原因列');
  const statusColumn = recordColumns.find((item) => item.field === 'status');
  assert.ok(statusColumn, '应有状态列');
});

test('失败记录展示后端落库的分类与原因，悬浮提示带细节', () => {
  const view = describeRecordFailureReason({
    status: 'failed',
    errorSummary: {
      category: '依赖解析失败',
      title: '找不到依赖 axios',
      violation: 'axios',
      fileLocation: 'src/api/index.ts',
      failedStep: 'vite build',
      exitCode: 1,
      suggestion: '安装 axios 后重试',
    },
  });
  assert.equal(view?.category, '依赖解析失败');
  assert.equal(view?.title, '找不到依赖 axios');
  assert.equal(
    view?.tooltip,
    ['依赖解析失败：找不到依赖 axios', '涉及：axios', '位置：src/api/index.ts', '失败步骤：vite build', '退出码：1', '建议：安装 axios 后重试'].join('\n')
  );
});

test('成功记录、旧记录（无根因）不展示', () => {
  assert.equal(describeRecordFailureReason({ status: 'success', errorSummary: { category: 'x', title: 'y' } }), null);
  assert.equal(describeRecordFailureReason({ status: 'failed', errorSummary: null }), null);
  assert.equal(describeRecordFailureReason({ status: 'failed' }), null);
  assert.equal(describeRecordFailureReason(null), null);
});

test('状态列展示：旧数据（无 releaseState）与以前一致', () => {
  assert.deepEqual(getDeployRecordStatusPresentation({ status: 'success' }), { label: '成功', color: 'success', tooltip: '' });
  assert.deepEqual(getDeployRecordStatusPresentation({ status: 'stopped', releaseState: '' }), { label: '已停止', color: 'default', tooltip: '' });
  assert.deepEqual(getDeployRecordStatusPresentation({ status: 'success', releaseState: 'effective' }), { label: '成功', color: 'success', tooltip: '' });
  assert.equal(getDeployRecordStatusPresentation(null).label, '-');
});

test('状态列展示：reload 结果未知、补记成功、已生效待确认可被识别', () => {
  const unknown = getDeployRecordStatusPresentation({ status: 'failed', releaseState: 'reload_unknown' });
  assert.equal(unknown.label, '结果未知');
  assert.equal(unknown.color, 'warning');
  assert.equal(unknown.tooltip, RELOAD_OUTCOME_UNKNOWN_TIP);
  assert.ok(unknown.tooltip.includes('请人工确认线上版本'));
  const reconciled = getDeployRecordStatusPresentation({ status: 'success', releaseState: 'reconciled' });
  assert.equal(reconciled.label, '成功（补记）');
  assert.equal(reconciled.color, 'success');
  assert.ok(reconciled.tooltip);
  const pending = getDeployRecordStatusPresentation({ status: 'stopped', releaseState: 'effective' });
  assert.equal(pending.label, '已生效·待确认');
  // 仍在执行中时不提前展示分界状态
  assert.equal(getDeployRecordStatusPresentation({ status: 'running', releaseState: 'effective' }).label, '执行中');
  assert.equal(getDeployRecordStatusPresentation({ status: 'running', releaseState: 'reload_unknown' }).label, '执行中');
});
