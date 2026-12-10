import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTransferMetrics,
  formatBytes,
  formatDurationMs,
  formatThroughput,
} from '../deploy-transfer-metrics.mjs';

test('formatDurationMs: 处理 0、负数、NaN、Infinity 与超大值边界，不出现 NaN/Infinity', () => {
  assert.equal(formatDurationMs(0), '0.00 s');
  assert.equal(formatDurationMs(-100), '0.00 s');
  assert.equal(formatDurationMs(Number.NaN), '0.00 s');
  assert.equal(formatDurationMs(Number.POSITIVE_INFINITY), '0.00 s');
  assert.equal(formatDurationMs(Number.NEGATIVE_INFINITY), '0.00 s');
  assert.equal(formatDurationMs(undefined), '0.00 s');
  assert.equal(formatDurationMs(null), '0.00 s');

  assert.equal(formatDurationMs(50), '0.05 s');
  assert.equal(formatDurationMs(1234), '1.23 s');
  assert.equal(formatDurationMs(65432), '65.43 s');

  const huge = formatDurationMs(Number.MAX_VALUE);
  assert.ok(!huge.includes('NaN') && !huge.includes('Infinity'), `超大值不应出现 NaN/Infinity: ${huge}`);
});

test('formatBytes: 处理 0、负数、NaN、Infinity、各单位阶梯与超大值边界', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-512), '0 B');
  assert.equal(formatBytes(Number.NaN), '0 B');
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.00 KB');
  assert.equal(formatBytes(1536), '1.50 KB');
  assert.equal(formatBytes(1024 * 1024), '1.00 MB');
  assert.equal(formatBytes(2.5 * 1024 * 1024), '2.50 MB');
  assert.equal(formatBytes(1024 ** 3), '1.00 GB');
  assert.equal(formatBytes(1024 ** 4), '1.00 TB');

  const huge = formatBytes(Number.MAX_SAFE_INTEGER);
  assert.ok(!huge.includes('NaN') && !huge.includes('Infinity'), `超大字节值不应出现 NaN/Infinity: ${huge}`);
  assert.match(huge, /TB$/);
});

test('formatThroughput: bytes<=0、ms<=0、NaN 与溢出返回「—」，正常值正确格式化', () => {
  assert.equal(formatThroughput(0, 1000), '—');
  assert.equal(formatThroughput(1024, 0), '—');
  assert.equal(formatThroughput(0, 0), '—');
  assert.equal(formatThroughput(-100, 1000), '—');
  assert.equal(formatThroughput(1024, -10), '—');
  assert.equal(formatThroughput(Number.NaN, 1000), '—');
  assert.equal(formatThroughput(1024, Number.NaN), '—');
  assert.equal(formatThroughput(Number.POSITIVE_INFINITY, 1000), '—');
  assert.equal(formatThroughput(Number.MAX_VALUE, 0.0001), '—');

  assert.equal(formatThroughput(500, 1000), '500 B/s');
  assert.equal(formatThroughput(512 * 1024, 1000), '512.00 KB/s');
  assert.equal(formatThroughput(10 * 1024 * 1024, 2000), '5.00 MB/s');
  assert.equal(formatThroughput(2 * 1024 ** 3, 1000), '2.00 GB/s');
});

test('createTransferMetrics: end 幂等仅生效一次、缺失项省略、logSummary 只列发生阶段且合计准确', () => {
  let clockMs = 1000;
  const logs = [];
  const metrics = createTransferMetrics({
    log: (level, message, stage) => logs.push({ level, message, stage }),
    stage: 'upload',
    now: () => clockMs,
  });

  // 合并上游阶段（不重复输出单阶段日志）
  metrics.addPhase({ key: 'extractPack', label: '提取打包', durationMs: 400, files: 12 });
  metrics.addPhase({ key: 'extractDownload', label: '中转下载', durationMs: 600, bytes: 1024 * 1024 });
  assert.equal(logs.length, 0, 'addPhase 不应重复打印单阶段日志');

  // 备份阶段：仅耗时，无 files/bytes
  const endBackup = metrics.startPhase('backup', '备份');
  clockMs += 250;
  const backupRec1 = endBackup();
  clockMs += 500;
  const backupRec2 = endBackup({ files: 999 }); // 重复调用必须忽略
  assert.deepEqual(backupRec1, backupRec2);
  assert.equal(backupRec1.durationMs, 250);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, 'info');
  assert.equal(logs[0].stage, 'upload');
  assert.equal(logs[0].message, '[耗时] 备份：0.25 s');

  // 上传阶段：含 files + bytes + archiveBytes，也支持 handle.end() 调用形式
  const uploadHandle = metrics.startPhase('upload', '上传');
  clockMs += 1000;
  uploadHandle.end({
    files: 20,
    bytes: 5 * 1024 * 1024,
    archiveBytes: 1.5 * 1024 * 1024,
  });
  uploadHandle({ files: 1 }); // 再次调用忽略
  assert.equal(logs.length, 2);
  assert.equal(
    logs[1].message,
    '[耗时] 上传：1.00 s，20 个文件，5.00 MB，压缩包 1.50 MB，吞吐 5.00 MB/s'
  );

  // 未执行 Nginx 校验与 Reload，总览只列实际发生的 4 个阶段，合计 = 400 + 600 + 250 + 1000 = 2250ms = 2.25 s
  const summaryLine = metrics.logSummary();
  assert.equal(
    summaryLine,
    '[耗时总览] 提取打包 0.40 s · 中转下载 0.60 s · 备份 0.25 s · 上传 1.00 s · 合计 2.25 s'
  );
  assert.equal(logs.at(-1).message, summaryLine);
  assert.ok(!summaryLine.includes('Nginx 校验'));
  assert.ok(!summaryLine.includes('Reload'));

  // 失败前标题格式 + 墙钟全程耗时（正值展示，非法/<=0 省略）
  const failureSummary = metrics.logSummary('失败前', { wallClockMs: 3750 });
  assert.equal(
    failureSummary,
    '[耗时总览（失败前）] 提取打包 0.40 s · 中转下载 0.60 s · 备份 0.25 s · 上传 1.00 s · 合计 2.25 s · 全程 3.75 s'
  );
  const objSummary = metrics.logSummary({ title: '失败前', wallClockMs: 5000 });
  assert.equal(
    objSummary,
    '[耗时总览（失败前）] 提取打包 0.40 s · 中转下载 0.60 s · 备份 0.25 s · 上传 1.00 s · 合计 2.25 s · 全程 5.00 s'
  );
  for (const invalidWallClock of [0, -100, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
    const omitted = metrics.logSummary(undefined, { wallClockMs: invalidWallClock });
    assert.ok(!omitted.includes('全程'), `wallClockMs=${String(invalidWallClock)} 应省略全程：${omitted}`);
  }

  // phases() 返回副本，修改外部数组不影响内部状态
  const snapshot = metrics.phases();
  assert.equal(snapshot.length, 4);
  snapshot[0].label = '被篡改';
  assert.equal(metrics.phases()[0].label, '提取打包');
});

test('createTransferMetrics: 空阶段不打印总览，log 抛错与非法入参绝不外抛异常', () => {
  const emptyLogs = [];
  const emptyMetrics = createTransferMetrics({
    log: (level, message) => emptyLogs.push({ level, message }),
  });
  assert.equal(emptyMetrics.logSummary(), '');
  assert.equal(emptyLogs.length, 0);

  const throwingMetrics = createTransferMetrics({
    log: () => {
      throw new Error('模拟日志回调异常');
    },
  });

  assert.doesNotThrow(() => {
    throwingMetrics.addPhase(null);
    throwingMetrics.addPhase({});
    throwingMetrics.addPhase({ key: 'backup', label: '备份', durationMs: Number.NaN });
    const end = throwingMetrics.startPhase('upload', '上传');
    end({ files: 3, bytes: 0 });
    end({ files: 99 });
    const list = throwingMetrics.phases();
    assert.equal(list.length, 2);
    const summary = throwingMetrics.logSummary('失败前');
    assert.match(summary, /^\[耗时总览（失败前）\]/);
    assert.ok(!summary.includes('NaN') && !summary.includes('Infinity'));
  });
});
