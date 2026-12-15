import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUTO_SYNC_OVERRIDE_OPTIONS,
  AUTO_SYNC_REBUILD_DISABLED_TIP,
  areSelectedKeysEqual,
  buildAppAutoSyncRunItems,
  canEnableEdgeAutoSync,
  canToggleEdgeAutoSync,
  describeRowAutoSync,
  formatAutoSyncDateTime,
  formatAutoSyncLastRunMeta,
  formatBatchAutoSyncFailureReason,
  getAutoSyncOverrideLabel,
  getEdgeAutoSyncToggleTitle,
  nextSelectionAfterBatch,
  normalizeAutoSyncOverride,
  reconcileSelectedKeys,
  resolveBatchAutoSyncReason,
  resolveEffectiveAutoSync,
  summarizeAutoSyncError,
  summarizeBatchAutoSyncResult,
} from '../pipelineAutoSyncPolicy.ts';

test('normalizeAutoSyncOverride 仅接受 on/off，其余归一为空串', () => {
  assert.equal(normalizeAutoSyncOverride('on'), 'on');
  assert.equal(normalizeAutoSyncOverride('off'), 'off');
  assert.equal(normalizeAutoSyncOverride(''), '');
  assert.equal(normalizeAutoSyncOverride(undefined), '');
  assert.equal(normalizeAutoSyncOverride(null), '');
  assert.equal(normalizeAutoSyncOverride('ON'), '');
  assert.equal(normalizeAutoSyncOverride('invalid'), '');
});

test('canEnableEdgeAutoSync 与 canToggleEdgeAutoSync：仅阻止 rebuildCommit 开启，任何模式均允许关闭', () => {
  assert.equal(canEnableEdgeAutoSync('artifactSync'), true);
  assert.equal(canEnableEdgeAutoSync(undefined), true);
  assert.equal(canEnableEdgeAutoSync('rebuildCommit'), false);

  assert.equal(canToggleEdgeAutoSync('artifactSync', false), true);
  assert.equal(canToggleEdgeAutoSync('artifactSync', true), true);
  assert.equal(canToggleEdgeAutoSync('rebuildCommit', false), false);
  assert.equal(canToggleEdgeAutoSync('rebuildCommit', true), true);
});

test('resolveEffectiveAutoSync 正确计算 边开关 × 应用覆盖三态 矩阵', () => {
  // 边开
  assert.equal(resolveEffectiveAutoSync(true, ''), true);
  assert.equal(resolveEffectiveAutoSync(true, 'on'), true);
  assert.equal(resolveEffectiveAutoSync(true, 'off'), false);
  // 边关
  assert.equal(resolveEffectiveAutoSync(false, ''), false);
  assert.equal(resolveEffectiveAutoSync(false, 'on'), true);
  assert.equal(resolveEffectiveAutoSync(false, 'off'), false);
  // 非法覆盖值回退为继承边开关
  assert.equal(resolveEffectiveAutoSync(true, 'bad'), true);
  assert.equal(resolveEffectiveAutoSync(false, 'bad'), false);
});

test('getAutoSyncOverrideLabel 与 getEdgeAutoSyncToggleTitle 返回清晰中文提示', () => {
  assert.equal(getAutoSyncOverrideLabel(''), '跟随流转边');
  assert.equal(getAutoSyncOverrideLabel('on'), '强制开启');
  assert.equal(getAutoSyncOverrideLabel('off'), '强制关闭');

  assert.equal(getEdgeAutoSyncToggleTitle('rebuildCommit', false), AUTO_SYNC_REBUILD_DISABLED_TIP);
  assert.match(getEdgeAutoSyncToggleTitle('rebuildCommit', true), /自动同步仅支持复用产物直推/);
  assert.match(getEdgeAutoSyncToggleTitle('rebuildCommit', true), /点击可关闭/);
  assert.match(getEdgeAutoSyncToggleTitle('artifactSync', true), /已开启/);
  assert.match(getEdgeAutoSyncToggleTitle('artifactSync', false), /已关闭/);
});

test('formatAutoSyncDateTime 与 summarizeAutoSyncError 处理空值、换行与截断', () => {
  assert.equal(formatAutoSyncDateTime(''), '');
  assert.equal(formatAutoSyncDateTime(null), '');
  assert.equal(formatAutoSyncDateTime('not-a-date'), 'not-a-date');
  assert.match(formatAutoSyncDateTime('2026-12-09T09:05:06.000Z'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

  assert.equal(summarizeAutoSyncError(''), '');
  assert.equal(summarizeAutoSyncError('  line1\n  line2\tline3  '), 'line1 line2 line3');
  const longText = '错误'.repeat(80);
  const summary = summarizeAutoSyncError(longText, 20);
  assert.equal(summary.length, 20);
  assert.ok(summary.endsWith('…'));
});

test('formatAutoSyncLastRunMeta 映射全部状态并拼装 tooltip', () => {
  assert.equal(formatAutoSyncLastRunMeta(null), null);
  assert.equal(formatAutoSyncLastRunMeta(undefined), null);

  const cases: Array<[string, string, string]> = [
    ['success', '成功', 'success'],
    ['failed', '失败', 'error'],
    ['needs_confirmation', '需人工确认', 'warning'],
    ['retry_wait', '重试中', 'processing'],
    ['running', '同步中', 'processing'],
    ['pending', '待执行', 'processing'],
    ['skipped', '已跳过', 'default'],
    ['superseded', '已取代', 'default'],
    ['interrupted', '已中断', 'warning'],
    ['custom_state', 'custom_state', 'default'],
  ];

  for (const [status, expectedLabel, expectedTone] of cases) {
    const view = formatAutoSyncLastRunMeta({
      status,
      sourceRecordId: 10,
      batchId: 'batch-1',
      errorCode: status === 'needs_confirmation' ? 'extra_cleanup_confirmation_required' : '',
      lastError: status === 'failed' ? 'SSH 连接超时\n请检查网络' : '',
      attempts: status === 'retry_wait' ? 2 : 1,
      updatedAt: '2026-12-09T10:00:00.000Z',
    });
    assert.ok(view, `status=${status}`);
    assert.equal(view.label, expectedLabel);
    assert.equal(view.tone, expectedTone);
    assert.ok(view.timeText.length > 0);
    assert.match(view.tooltip, new RegExp(`最近自动同步：${expectedLabel}`));
    if (status === 'retry_wait') {
      assert.match(view.tooltip, /第 2 次/);
    }
    if (status === 'failed') {
      assert.equal(view.errorSummary, 'SSH 连接超时 请检查网络');
      assert.match(view.tooltip, /SSH 连接超时 请检查网络/);
    }
  }
});

test('formatAutoSyncLastRunMeta 正确识别重启补同步成功/进行中/终态与中断状态', () => {
  const reconcileSuccess = formatAutoSyncLastRunMeta({
    status: 'success',
    triggerKind: 'reconcile',
    sourceRecordId: 21,
    batchId: 'batch-r1',
    errorCode: '',
    lastError: '',
    attempts: 1,
    updatedAt: '2026-12-15T08:30:00.000Z',
  });
  assert.ok(reconcileSuccess);
  assert.equal(reconcileSuccess.label, '重启后已补同步');
  assert.equal(reconcileSuccess.tone, 'success');
  assert.equal(reconcileSuccess.isReconcile, true);
  assert.match(reconcileSuccess.sourceNote, /重启后自动对账补同步/);
  assert.match(reconcileSuccess.tooltip, /重启后已补同步/);
  assert.match(reconcileSuccess.tooltip, /时间：/);

  for (const inProgressStatus of ['pending', 'running', 'retry_wait']) {
    const view = formatAutoSyncLastRunMeta({
      status: inProgressStatus,
      triggerKind: 'reconcile',
      sourceRecordId: 22,
      batchId: '',
      errorCode: '',
      lastError: '',
      attempts: inProgressStatus === 'retry_wait' ? 2 : 1,
      updatedAt: '2026-12-15T08:31:00.000Z',
    });
    assert.ok(view, `reconcile status=${inProgressStatus}`);
    assert.equal(view.label, '重启补同步中');
    assert.equal(view.tone, 'processing');
    assert.equal(view.isReconcile, true);
    assert.match(view.sourceNote, /重启后自动对账补同步/);
    assert.match(view.tooltip, /重启补同步中/);
  }

  const reconcileFailed = formatAutoSyncLastRunMeta({
    status: 'failed',
    triggerKind: 'reconcile',
    sourceRecordId: 23,
    batchId: 'batch-r3',
    errorCode: 'ssh_error',
    lastError: 'SSH 连接失败',
    attempts: 4,
    updatedAt: '2026-12-15T08:32:00.000Z',
  });
  assert.ok(reconcileFailed);
  assert.equal(reconcileFailed.label, '失败');
  assert.equal(reconcileFailed.tone, 'error');
  assert.equal(reconcileFailed.isReconcile, true);
  assert.match(reconcileFailed.tooltip, /来源：.*重启后自动对账补同步/);
  assert.match(reconcileFailed.tooltip, /说明：SSH 连接失败/);

  const interrupted = formatAutoSyncLastRunMeta({
    status: 'interrupted',
    triggerKind: '',
    sourceRecordId: 24,
    batchId: '',
    errorCode: 'service_restarted',
    lastError: '雨燕服务重启，自动同步任务已中断',
    attempts: 1,
    updatedAt: '2026-12-15T08:33:00.000Z',
  });
  assert.ok(interrupted);
  assert.equal(interrupted.label, '已中断');
  assert.equal(interrupted.tone, 'warning');
  assert.equal(interrupted.isReconcile, false);
  assert.equal(interrupted.sourceNote, '');
  assert.match(interrupted.tooltip, /雨燕服务重启，自动同步任务已中断/);
});

test('buildAppAutoSyncRunItems 过滤无记录应用、按更新时间倒序并格式化标签', () => {
  assert.deepEqual(buildAppAutoSyncRunItems(null), []);
  assert.deepEqual(buildAppAutoSyncRunItems([]), []);

  const items = buildAppAutoSyncRunItems([
    {
      key: '1:10',
      sourceTarget: { id: 1, projectName: 'portal', remark: '主门户' } as never,
      autoSyncLastRun: null,
    },
    {
      key: '2:10',
      sourceTarget: { id: 2, projectName: 'micro-a', remark: '' } as never,
      autoSyncLastRun: {
        status: 'interrupted',
        triggerKind: '',
        sourceRecordId: 101,
        batchId: '',
        errorCode: 'service_restarted',
        lastError: '服务重启中断',
        attempts: 1,
        updatedAt: '2026-12-15T08:00:00.000Z',
      },
    },
    {
      key: '3:10',
      sourceTarget: { id: 3, projectName: 'micro-b', remark: '订单' } as never,
      autoSyncLastRun: {
        status: 'success',
        triggerKind: 'reconcile',
        sourceRecordId: 102,
        batchId: 'batch-2',
        errorCode: '',
        lastError: '',
        attempts: 1,
        updatedAt: '2026-12-15T09:00:00.000Z',
      },
    },
    {
      key: '4:10',
      sourceTarget: { id: 4, projectName: '', remark: '' } as never,
      autoSyncLastRun: {
        status: 'running',
        triggerKind: 'reconcile',
        sourceRecordId: 103,
        batchId: 'batch-3',
        errorCode: '',
        lastError: '',
        attempts: 1,
        updatedAt: '2026-12-15T08:30:00.000Z',
      },
    },
  ]);

  assert.equal(items.length, 3);
  assert.deepEqual(
    items.map((i) => ({ name: i.projectName, label: i.display.label, tone: i.display.tone })),
    [
      { name: 'micro-b', label: '重启后已补同步', tone: 'success' },
      { name: '目标 #4', label: '重启补同步中', tone: 'processing' },
      { name: 'micro-a', label: '已中断', tone: 'warning' },
    ]
  );
});

test('describeRowAutoSync 准确区分跟随/覆盖开启、关闭与重建模式受阻', () => {
  const inheritedOn = describeRowAutoSync({
    syncMode: 'artifactSync',
    rowAutoSync: true,
    stageAutoSync: true,
    overrideAutoSync: '',
  });
  assert.equal(inheritedOn.enabled, true);
  assert.equal(inheritedOn.isRebuildBlocked, false);
  assert.match(inheritedOn.tooltip, /跟随流转边开启/);

  const forcedOn = describeRowAutoSync({
    syncMode: 'artifactSync',
    stageAutoSync: false,
    overrideAutoSync: 'on',
  });
  assert.equal(forcedOn.enabled, true);
  assert.match(forcedOn.tooltip, /应用强制开启/);

  const forcedOff = describeRowAutoSync({
    syncMode: 'artifactSync',
    stageAutoSync: true,
    overrideAutoSync: 'off',
  });
  assert.equal(forcedOff.enabled, false);
  assert.match(forcedOff.tooltip, /强制关闭/);

  const rebuildBlocked = describeRowAutoSync({
    syncMode: 'rebuildCommit',
    rowAutoSync: true,
    stageAutoSync: true,
    overrideAutoSync: '',
  });
  assert.equal(rebuildBlocked.enabled, true);
  assert.equal(rebuildBlocked.isRebuildBlocked, true);
  assert.match(rebuildBlocked.tooltip, /同 Commit 重建/);
  assert.match(rebuildBlocked.tooltip, /自动同步仅支持复用产物直推/);
});

test('AUTO_SYNC_OVERRIDE_OPTIONS 与 resolveBatchAutoSyncReason 按优先级返回禁用原因', () => {
  assert.deepEqual(
    AUTO_SYNC_OVERRIDE_OPTIONS.map((o) => o.value),
    ['', 'on', 'off']
  );
  assert.ok(AUTO_SYNC_OVERRIDE_OPTIONS.every((o) => o.title && o.description));

  assert.equal(resolveBatchAutoSyncReason({ readonly: true, centralUnavailable: true, selectedCount: 0 }), '当前角色无权限');
  assert.match(
    resolveBatchAutoSyncReason({ readonly: false, centralUnavailable: true, selectedCount: 0 }),
    /中心服务暂不可用/
  );
  assert.match(
    resolveBatchAutoSyncReason({ readonly: false, centralUnavailable: false, selectedCount: 0 }),
    /勾选/
  );
  assert.equal(resolveBatchAutoSyncReason({ readonly: false, centralUnavailable: false, selectedCount: 2 }), '');
});

test('summarizeBatchAutoSyncResult 与 formatBatchAutoSyncFailureReason 区分全成功/部分失败/全部失败', () => {
  assert.equal(formatBatchAutoSyncFailureReason('target_not_found'), '目标不存在或无权访问');
  assert.equal(formatBatchAutoSyncFailureReason('not_frontend_target'), '非前端部署目标');
  assert.equal(formatBatchAutoSyncFailureReason('not_in_pipeline'), '不在当前编排源环境范围内');
  assert.equal(formatBatchAutoSyncFailureReason('write_failed'), '批量保存失败（已回滚）');
  assert.equal(formatBatchAutoSyncFailureReason('unknown_code', '自定义错误'), '自定义错误');

  const allUpdated = summarizeBatchAutoSyncResult(
    {
      total: 2,
      updated: 2,
      unchanged: 0,
      failed: 0,
      results: [
        { sourceTargetId: 1, projectName: 'a', status: 'updated' },
        { sourceTargetId: 2, projectName: 'b', status: 'updated' },
      ],
    },
    '强制开启'
  );
  assert.equal(allUpdated.level, 'success');
  assert.match(allUpdated.message, /2 个应用设为「强制开启」/);
  assert.deepEqual(allUpdated.failedLines, []);

  const allUnchanged = summarizeBatchAutoSyncResult(
    {
      total: 2,
      updated: 0,
      unchanged: 2,
      failed: 0,
      results: [
        { sourceTargetId: 1, projectName: 'a', status: 'unchanged' },
        { sourceTargetId: 2, projectName: 'b', status: 'unchanged' },
      ],
    },
    '跟随流转边'
  );
  assert.equal(allUnchanged.level, 'success');
  assert.match(allUnchanged.message, /无需变更/);

  const partial = summarizeBatchAutoSyncResult(
    {
      total: 3,
      updated: 1,
      unchanged: 1,
      failed: 1,
      results: [
        { sourceTargetId: 1, projectName: 'portal', status: 'updated' },
        { sourceTargetId: 2, projectName: 'micro-a', status: 'unchanged' },
        { sourceTargetId: 3, projectName: 'order-be', status: 'failed', code: 'not_frontend_target' },
      ],
    },
    '强制关闭'
  );
  assert.equal(partial.level, 'warning');
  assert.match(partial.message, /部分失败/);
  assert.deepEqual(partial.failedLines, ['order-be：非前端部署目标']);

  const allFailed = summarizeBatchAutoSyncResult(
    {
      total: 2,
      updated: 0,
      unchanged: 0,
      failed: 2,
      results: [
        { sourceTargetId: 10, projectName: '', status: 'failed', code: 'target_not_found' },
        { sourceTargetId: 11, projectName: 'micro-b', status: 'failed', code: 'write_failed' },
      ],
    },
    '强制开启'
  );
  assert.equal(allFailed.level, 'error');
  assert.deepEqual(allFailed.failedLines, [
    '目标 #10：目标不存在或无权访问',
    'micro-b：批量保存失败（已回滚）',
  ]);
});

test('reconcileSelectedKeys、areSelectedKeysEqual 与 nextSelectionAfterBatch 保证选区与批次后勾选正确', () => {
  assert.deepEqual(reconcileSelectedKeys([3, 1, 2, 1, 9], [1, 2, 4]), [1, 2]);
  assert.deepEqual(reconcileSelectedKeys([1, 2], new Set([5])), []);

  assert.equal(areSelectedKeysEqual([1, 2], [2, 1]), true);
  assert.equal(areSelectedKeysEqual([1, 2, 2], [2, 1]), true);
  assert.equal(areSelectedKeysEqual([1, 2], [1, 3]), false);

  assert.deepEqual(
    nextSelectionAfterBatch({
      failed: 0,
      results: [{ sourceTargetId: 1, projectName: 'a', status: 'updated' }],
    }),
    []
  );
  assert.deepEqual(
    nextSelectionAfterBatch({
      failed: 2,
      results: [
        { sourceTargetId: 1, projectName: 'a', status: 'updated' },
        { sourceTargetId: 2, projectName: 'b', status: 'failed', code: 'not_in_pipeline' },
        { sourceTargetId: 3, projectName: 'c', status: 'failed', code: 'write_failed' },
        { sourceTargetId: 2, projectName: 'b', status: 'failed', code: 'not_in_pipeline' },
      ],
    }),
    [2, 3]
  );
});
