/**
 * 前端发布编排自动同步调度服务（SIT 发布生效 → 触发即落库 → 去抖合批 → 自动同步至 UAT 等下游阶段；
 * 服务重启后非阻塞自动对账补同步）。
 * @description 监听 deploy-release-hooks 发布生效事件，校验全局熔断、记录状态、链路流转边与应用级覆盖开关，
 * 触发即幂等落库（pending）并取代同链路其他 pending/retry_wait 任务，以固定时间窗去抖并合并批量晋级；
 * 支持原子认领防并发重复、遇忙/下游租约/SSH 瞬断指数退避重试、清理门禁识别、事件通知与重启后自动对账补同步。
 *
 * 相关环境变量配置：
 * - `YUYAN_AUTO_SYNC_ENABLED`：自动同步全局熔断开关（默认开启；`0`/`false`/`off`/`no` 关闭，不区分大小写）
 * - `YUYAN_AUTO_SYNC_RECONCILE_ENABLED`：服务重启后自动对账补同步开关（默认开启；`0`/`false`/`off`/`no` 关闭，不区分大小写；关闭时保持「标 interrupted 不恢复」）
 * - `YUYAN_AUTO_SYNC_DEBOUNCE_MS`：固定窗口去抖毫秒数（默认 `15000`）
 * - `YUYAN_AUTO_SYNC_MAX_RETRIES`：瞬态异常最大重试次数（默认 `3`）
 * - `YUYAN_AUTO_SYNC_RETRY_BASE_MS`：指数退避基准时间毫秒数（默认 `30000`，依次 1x/2x/4x，上限 10 分钟）
 * - `YUYAN_AUTO_SYNC_MAX_LEASE_WAIT_MS`：下游目标租约占用（target_locked）最长累计等待毫秒数（默认 `1800000` 即 30 分钟，不计入常规失败重试次数上限）
 * - `YUYAN_AUTO_SYNC_RECONCILE_CONCURRENCY`：启动对账补同步并发条目上限（默认 `2`，最小 `1`）
 */

import {
  appendRecordLogs,
  getCurrentVersionsByTarget,
  getDeployDb,
  getRecord,
  listTargets,
  RECORD_RELEASE_STATES,
} from './deploy-store.mjs';
import {
  getPipeline,
  listPipelines,
  normalizePromotionSyncMode,
  PROMOTION_SYNC_MODES,
  resolveEffectiveAutoSync,
} from './deploy-pipeline-store.mjs';
import {
  acquireAutoSyncReconcileLease,
  AUTO_SYNC_RUN_STATUSES,
  AUTO_SYNC_TRIGGER_KINDS,
  claimInterruptedAutoSyncRunForRetry,
  claimPendingAutoSyncRun,
  claimRetryWaitAutoSyncRun,
  finalizePendingRunsForChainTarget,
  getAutoSyncRun,
  getAutoSyncRunByKey,
  hasActiveDownstreamTargetLease,
  hasInterruptedAutoSyncRunForChainTarget,
  insertAutoSyncRunIfAbsent,
  inspectDownstreamTargetActivity,
  listEnabledPipelineTeamIds,
  normalizeAutoSyncTriggerKind,
  RECLAIMABLE_INTERRUPTED_ERROR_CODES as RECLAIMABLE_INTERRUPTED_ERROR_CODE_LIST,
  reclaimAutoSyncRunForReconcile,
  reclaimInterruptedAutoSyncRunToPending,
  supersedeOlderPendingAutoSyncRuns,
  updateAutoSyncRun,
  updateAutoSyncRunConditionally,
} from './deploy-auto-sync-store.mjs';
import { discoverStageApps } from './deploy-pipeline-resolver.mjs';
import { resolvePromotionContext, startBatchPromotion } from './deploy-promotion-service.mjs';
import { registerReleaseEffectiveListener } from './deploy-release-hooks.mjs';
import { notifyAutoSyncEvent } from './deploy-auto-sync-notifier.mjs';
import { publishDeployEvent } from './deploy-event-service.mjs';
import { getRequestContext, getRequestTeamId, runRequestContext } from './request-context.mjs';
import { isSshConnectionError } from './ssh-errors.mjs';
import { isTestHookAllowed } from './test-hooks.mjs';

/** 默认去抖固定窗口（毫秒） */
const DEFAULT_DEBOUNCE_MS = 15_000;
/** 默认最大重试次数 */
const DEFAULT_MAX_RETRIES = 3;
/** 默认指数退避基准时间（毫秒） */
const DEFAULT_RETRY_BASE_MS = 30_000;
/** 指数退避上限（10 分钟） */
const MAX_RETRY_DELAY_MS = 10 * 60_000;
/** 下游目标租约（target_locked）最长累计等待时间（30 分钟） */
const DEFAULT_MAX_TARGET_LOCKED_WAIT_MS = 30 * 60_000;
/** 启动对账补同步默认并发条目上限 */
const DEFAULT_RECONCILE_CONCURRENCY = 2;
/** 启动对账跨进程租约默认有效期（毫秒） */
const DEFAULT_RECONCILE_LEASE_TTL_MS = 60_000;
/** 启动对账拿不到跨进程租约时的最大延迟重试次数 */
const DEFAULT_MAX_RECONCILE_LEASE_RETRIES = 3;
/** 租约到期后延迟重试的额外余量（毫秒） */
const RECONCILE_LEASE_RETRY_BUFFER_MS = 1_500;
/** 多实例下 prior_status='running' 遇下游活跃执行时的最大延后重评估次数 */
const DEFAULT_MAX_DEFERRED_RUNNING_RECHECKS = 6;
/** 启动对账补同步操作人展示文案 */
export const AUTO_SYNC_RECONCILE_OPERATOR = '自动同步（重启补同步）';

/** 全局关闭开关取值集合（不区分大小写） */
const DISABLED_FLAG_VALUES = new Set(['0', 'false', 'off', 'no']);

/** 允许触发自动同步的生效状态集合 */
const ELIGIBLE_RELEASE_STATES = new Set([
  RECORD_RELEASE_STATES.effective,
  RECORD_RELEASE_STATES.reconciled,
]);

/** 清理范围门禁错误码集合（统一归类为 needs_confirmation，严禁自动重试或自动放行） */
const CLEANUP_GATE_ERROR_CODES = new Set([
  'extra_cleanup_confirmation_required',
  'fingerprint_mismatch',
  'first_confirmation_required',
  'scope_changed_confirmation_required',
  'cleanup_gate_blocked',
]);

/** 可由启动对账或存活进程内存任务重新认领的 interrupted 错误码集合 */
const RECLAIMABLE_INTERRUPTED_ERROR_CODES = new Set(RECLAIMABLE_INTERRUPTED_ERROR_CODE_LIST);

/** 由控制器注入的后台目标任务调度函数 */
let configuredScheduleTargetTask = null;
/** 已注册的发布生效监听注销函数（避免重复注册） */
let unregisterReleaseListener = null;

/** 去抖分组：key = `${teamId}:${pipelineId}:${toStageId}` */
const debounceGroups = new Map();
/** 进程内并发与重试链锁：key = `${teamId}:${pipelineId}:${toStageId}:${sourceTargetId}` */
const activeChains = new Map();
/** 启动对账在途槽位集合（元素为 runId，用于限制补同步并发上限） */
const activeReconcileRunIds = new Set();
/** 启动对账等待并发槽位的待入队队列 */
const reconcilePendingQueue = [];
/** 启动对账拿不到跨进程租约时的延迟重试定时器 */
let reconcileLeaseRetryTimer = null;
/** 多实例下 prior_status='running' 延后重评估定时器：key = `${teamId}:${pipelineId}:${toStageId}:${sourceTargetId}` */
const deferredReconcileTimers = new Map();
/** 正在执行的异步任务集合（仅用于测试等待空闲，避免轮询抖动） */
const inFlightTasks = new Set();

/** 可替换运行时定时与时钟适配器（仅测试允许替换） */
let runtime = {
  setTimeout: (fn, ms) => {
    const timer = globalThis.setTimeout(fn, ms);
    timer?.unref?.();
    return timer;
  },
  clearTimeout: (timer) => {
    globalThis.clearTimeout(timer);
  },
  now: () => Date.now(),
  onRunInserted: null,
};

/**
 * 追踪后台异步执行（供测试确定性等待）。
 * @param {Promise<*>} promise - 异步任务
 * @returns {Promise<*>} 原 Promise
 */
function trackInFlight(promise) {
  inFlightTasks.add(promise);
  promise.finally(() => {
    inFlightTasks.delete(promise);
  });
  return promise;
}

/**
 * 读取非负整数配置（调用时动态读取环境变量，非法回退默认，负数按 0）。
 * @param {string} envName - 环境变量名
 * @param {number} defaultValue - 默认值
 * @returns {number} 解析结果
 */
function readNonNegativeIntEnv(envName, defaultValue) {
  const raw = process.env[envName];
  if (raw === undefined || raw === null || String(raw).trim() === '') return defaultValue;
  const num = Number(raw);
  if (!Number.isFinite(num)) return defaultValue;
  if (num < 0) return 0;
  return Math.floor(num);
}

/**
 * 读取正整数配置（调用时动态读取环境变量，非法或小于最小值时回退默认/最小值）。
 * @param {string} envName - 环境变量名
 * @param {number} defaultValue - 默认值
 * @param {number} [minValue=1] - 最小值
 * @returns {number} 解析结果
 */
function readPositiveIntEnv(envName, defaultValue, minValue = 1) {
  const raw = process.env[envName];
  if (raw === undefined || raw === null || String(raw).trim() === '') return defaultValue;
  const num = Number(raw);
  if (!Number.isFinite(num)) return defaultValue;
  return Math.max(minValue, Math.floor(num));
}

/**
 * 解析布尔开关环境变量（默认开启；0/false/off/no 关闭，大小写不敏感）。
 * @param {string} envName - 环境变量名
 * @returns {boolean} 是否开启
 */
function readEnabledFlagEnv(envName) {
  const raw = String(process.env[envName] ?? '').trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_FLAG_VALUES.has(raw);
}

/**
 * 读取自动同步全局熔断开关（默认开启；0/false/off/no 关闭，大小写不敏感）。
 * @returns {boolean} 是否开启
 */
export function isAutoSyncGloballyEnabled() {
  return readEnabledFlagEnv('YUYAN_AUTO_SYNC_ENABLED');
}

/**
 * 读取启动对账补同步开关（默认开启；0/false/off/no 关闭，大小写不敏感）。
 * 关闭时不做对账补同步，保持启动收口后「标 interrupted 不恢复」的行为。
 * @returns {boolean} 是否开启
 */
export function isAutoSyncReconcileEnabled() {
  return readEnabledFlagEnv('YUYAN_AUTO_SYNC_RECONCILE_ENABLED');
}

/**
 * 读取去抖固定窗口毫秒数（默认 15000）。
 * @returns {number} 毫秒
 */
export function getAutoSyncDebounceMs() {
  return readNonNegativeIntEnv('YUYAN_AUTO_SYNC_DEBOUNCE_MS', DEFAULT_DEBOUNCE_MS);
}

/**
 * 读取最大重试次数（默认 3）。
 * @returns {number} 次数
 */
export function getAutoSyncMaxRetries() {
  return readNonNegativeIntEnv('YUYAN_AUTO_SYNC_MAX_RETRIES', DEFAULT_MAX_RETRIES);
}

/**
 * 读取指数退避基准时间毫秒数（默认 30000）。
 * @returns {number} 毫秒
 */
export function getAutoSyncRetryBaseMs() {
  return readNonNegativeIntEnv('YUYAN_AUTO_SYNC_RETRY_BASE_MS', DEFAULT_RETRY_BASE_MS);
}

/**
 * 读取下游目标租约占用（target_locked）最长累计等待毫秒数（默认 30 分钟）。
 * @returns {number} 毫秒
 */
export function getAutoSyncMaxLeaseWaitMs() {
  return readPositiveIntEnv('YUYAN_AUTO_SYNC_MAX_LEASE_WAIT_MS', DEFAULT_MAX_TARGET_LOCKED_WAIT_MS, 1_000);
}

/**
 * 读取启动对账补同步并发条目上限（默认 2，最小 1）。
 * @returns {number} 最大并发条目数
 */
export function getAutoSyncReconcileConcurrency() {
  return readPositiveIntEnv('YUYAN_AUTO_SYNC_RECONCILE_CONCURRENCY', DEFAULT_RECONCILE_CONCURRENCY, 1);
}

/**
 * 计算第 retryIndex 次（从 1 开始）重试的指数退避延迟（上限 10 分钟）。
 * @param {number} retryIndex - 第几次重试（1 -> 1x, 2 -> 2x, 3 -> 4x）
 * @returns {number} 延迟毫秒
 */
export function computeAutoSyncRetryDelayMs(retryIndex) {
  const baseMs = getAutoSyncRetryBaseMs();
  const idx = Math.max(1, Math.floor(Number(retryIndex || 1)));
  return Math.min(MAX_RETRY_DELAY_MS, baseMs * 2 ** (idx - 1));
}

/**
 * 根据租约/活跃任务到期 ISO 时间计算延迟重试等待毫秒数（附带少量余量并限制上下界）。
 * @param {string} expiresAtIso - 到期时间 ISO 字符串
 * @param {{ minMs?: number, maxMs?: number, fallbackMs?: number }} [bounds={}] - 边界限制
 * @returns {number} 延迟毫秒数
 */
function computeDelayUntilExpiryMs(
  expiresAtIso,
  { minMs = 1_000, maxMs = DEFAULT_RECONCILE_LEASE_TTL_MS + 5_000, fallbackMs = 5_000 } = {}
) {
  const parsed = Date.parse(String(expiresAtIso || ''));
  if (!Number.isFinite(parsed)) {
    return Math.max(minMs, Math.min(maxMs, fallbackMs));
  }
  const remaining = parsed - runtime.now();
  const target = Math.max(0, remaining) + RECONCILE_LEASE_RETRY_BUFFER_MS;
  return Math.max(minMs, Math.min(maxMs, target));
}

/**
 * 生成当前 ISO 时间戳。
 * @returns {string} ISO 字符串
 */
function nowIso() {
  return new Date(runtime.now()).toISOString();
}

/**
 * 安全向 SIT 触发记录追加一条自动同步阶段日志。
 * @param {number} recordId - SIT 发布记录 ID
 * @param {string} level - 日志级别
 * @param {string} message - 日志内容
 * @param {{ dedupeLast?: boolean }} [options={}] - 可选去重配置（避免重复对账追加完全相同日志）
 */
async function appendSitLog(recordId, level, message, options = {}) {
  if (!recordId || !message) return;
  if (options.dedupeLast) {
    try {
      const existing = await getRecord(recordId);
      const autoSyncLogs = (existing?.logs || []).filter((log) => log?.stage === 'auto-sync');
      if (autoSyncLogs.length > 0 && autoSyncLogs[autoSyncLogs.length - 1]?.message === message) {
        return;
      }
    } catch {
      // 读取失败不阻断日志写入
    }
  }
  await appendRecordLogs(recordId, [
    {
      level,
      message,
      stage: 'auto-sync',
      timestamp: nowIso(),
    },
  ]);
}

/**
 * 格式化自动同步操作人展示文案。
 * @param {string[]} operators - 触发人列表
 * @param {string} [triggerKind=''] - 触发来源类型
 * @returns {string} 操作人文案
 */
function formatAutoSyncOperator(operators = [], triggerKind = AUTO_SYNC_TRIGGER_KINDS.normal) {
  if (normalizeAutoSyncTriggerKind(triggerKind) === AUTO_SYNC_TRIGGER_KINDS.reconcile) {
    return AUTO_SYNC_RECONCILE_OPERATOR;
  }
  const unique = [...new Set(operators.map((op) => String(op || '').trim() || '未知'))];
  const joined = unique.length ? unique.join('、') : '未知';
  return `自动同步（触发人：${joined}）`;
}

/**
 * 构建写入下游 UAT 记录的自动同步来源说明。
 * @param {Object} params - 来源参数
 * @returns {string} 说明文本
 */
function buildAutoSyncNote({ pipelineName, fromEnvLabel, toEnvLabel, sourceRecordId, triggerOperator, triggerKind = '' }) {
  if (normalizeAutoSyncTriggerKind(triggerKind) === AUTO_SYNC_TRIGGER_KINDS.reconcile) {
    return `本次由自动同步（重启补同步）触发：链路 ${pipelineName} ${fromEnvLabel}→${toEnvLabel}，来源 ${fromEnvLabel} 发布记录 #${sourceRecordId}（原触发人 ${triggerOperator || '未知'}）`;
  }
  return `本次由自动同步触发：链路 ${pipelineName} ${fromEnvLabel}→${toEnvLabel}，来源 ${fromEnvLabel} 发布记录 #${sourceRecordId}（触发人 ${triggerOperator || '未知'}）`;
}

/**
 * 判断错误是否为清理范围门禁拦截错误。
 * @param {any} error - 错误对象
 * @param {string} errorCode - 错误码
 * @returns {boolean} 是否门禁错误
 */
function isCleanupGateError(error, errorCode) {
  return Boolean(error?.cleanupGate) || CLEANUP_GATE_ERROR_CODES.has(String(errorCode || '').trim());
}

/**
 * 判断错误是否为可自动重试的瞬态错误（目标忙、租约占用、队列满或 SSH 连接错误）。
 * @param {any} error - 错误对象
 * @param {string} errorCode - 错误码
 * @returns {boolean} 是否可重试
 */
function isRetryableAutoSyncError(error, errorCode) {
  const code = String(errorCode || error?.code || '').trim();
  if (code === 'DEPLOY_TARGET_BUSY' || code === 'DEPLOY_QUEUE_FULL' || code === 'target_locked') return true;
  if (isSshConnectionError(error) || error?.name === 'SshConnectionError') return true;
  return false;
}

/**
 * 校验发布记录是否满足自动同步触发条件（必须为成功、deploy 且已生效/补记生效）。
 * @param {Object|null} record - 发布记录
 * @returns {boolean} 是否符合触发条件
 */
function isEligibleDeployRecord(record) {
  if (!record) return false;
  if (record.status !== 'success') return false;
  if (record.action !== 'deploy') return false;
  return ELIGIBLE_RELEASE_STATES.has(String(record.releaseState || ''));
}

/**
 * 安全将仍处于 pending 状态的预落库记录收敛到指定终态（条件更新，不覆写非 pending 记录）。
 * @param {number} runId - 运行记录 ID
 * @param {Object} patch - 目标状态与说明
 * @returns {Promise<{ updated: boolean, run: Object|null }>} 更新结果
 */
async function finalizePendingRun(runId, patch = {}) {
  if (!runId) return { updated: false, run: null };
  const result = await updateAutoSyncRunConditionally(runId, {
    ...patch,
    onlyIfStatuses: [AUTO_SYNC_RUN_STATUSES.pending],
  });
  if (result.updated) {
    publishDeployEvent({ domains: ['pipelines'] });
  }
  return result;
}

/**
 * 启动对账并发槽位生命周期说明（严防槽位泄漏导致 reconcilePendingQueue 永久阻塞）：
 * 1. 申请：仅在 pumpReconcileQueue() 出队放行时将 runId 加入 activeReconcileRunIds，并以 reconcileSlotRunId 绑定到去抖项；
 * 2. 传递（所有权单一转移，绝不重复持有或误释放他人槽位）：
 *    - enqueueDebounceEvent 覆写旧项时：若旧项与新项 reconcileSlotRunId 不同，释放旧项槽位，新项保留自己的槽位（普通触发为 0，对账为自身 runId）；
 *    - flushDebounceGroup 组级提前退出：finalizeWholeDebounceGroup 释放组内全部项槽位；
 *    - flushDebounceGroup 单项提前退出或未占链抛错：finally 释放 slotRunId（校验不等于当前活跃链自身槽位，防止重复同版本误释放）；
 *    - prepareChainSlot 返回 busy（不同版本登记 pendingRecheck）：槽位所有权移交至 active.pendingRecheck.reconcileSlotRunId；若覆盖了更旧的 pendingRecheck，立即释放被覆盖项的槽位；
 *    - claimPendingAutoSyncRun 占链成功：槽位所有权移交至 activeChains[chainKey].reconcileSlotRunId；
 * 3. 释放：
 *    - releaseChain 正常释放当前链时：释放 active.reconcileSlotRunId（若存在挂起的 pendingRecheck，保留 pendingRecheck 自己的槽位随其重新入队）；若 entry.runId !== active.runId 提前返回，仅在 entry 槽位与 active 槽位不同时释放 entry 槽位；
 *    - supersedeOlderPendingAutoSyncRuns 取代旧 pending 行时：同步对全部 supersededRunIds 调用 releaseReconcileSlot（一并清理尚未出队的 reconcilePendingQueue 条目）；
 *    - 新版本取消 retry_wait 或刷新 pendingRecheck 时：同步释放旧槽位。
 */

/**
 * 从启动对账等待队列中按并发上限放行条目进入去抖管道。
 */
function pumpReconcileQueue() {
  const limit = getAutoSyncReconcileConcurrency();
  while (activeReconcileRunIds.size < limit && reconcilePendingQueue.length > 0) {
    const next = reconcilePendingQueue.shift();
    if (!next || !next.runId) continue;
    if (activeReconcileRunIds.has(next.runId)) continue;
    activeReconcileRunIds.add(next.runId);
    enqueueDebounceEvent({
      ...next,
      reconcileSlotRunId: next.runId,
    });
  }
}

/**
 * 将一条启动对账补同步条目加入限流队列并尝试立即放行。
 * @param {Object} event - 对账入队事件
 */
function enqueueReconcileEvent(event) {
  const runId = Number(event?.runId || 0);
  if (!runId) return;
  if (activeReconcileRunIds.has(runId)) return;
  if (reconcilePendingQueue.some((item) => Number(item.runId) === runId)) return;
  reconcilePendingQueue.push(event);
  pumpReconcileQueue();
}

/**
 * 释放一条启动对账补同步槽位（同时清理仍在等待队列中的对应条目），并拉起后续排队的补同步条目。
 * @param {number} runId - 对应的 runId
 */
function releaseReconcileSlot(runId) {
  const id = Number(runId || 0);
  if (!id) return;
  for (let i = reconcilePendingQueue.length - 1; i >= 0; i -= 1) {
    if (Number(reconcilePendingQueue[i]?.runId) === id) {
      reconcilePendingQueue.splice(i, 1);
    }
  }
  if (activeReconcileRunIds.delete(id)) {
    pumpReconcileQueue();
  }
}

/**
 * 配置自动同步服务（注入任务调度器并幂等注册发布生效监听）。
 * @param {{ scheduleTargetTask: Function }} options - 注入依赖
 */
export function configureAutoSync({ scheduleTargetTask } = {}) {
  if (typeof scheduleTargetTask === 'function') {
    configuredScheduleTargetTask = scheduleTargetTask;
  }
  if (!unregisterReleaseListener) {
    unregisterReleaseListener = registerReleaseEffectiveListener((payload) => {
      return trackInFlight(handleReleaseEffective(payload));
    });
  }
}

/**
 * 处理发布生效事件：校验熔断与记录状态、匹配所有启用编排的入边、触发即落库 pending，
 * 取代同链路其他 pending/retry_wait 任务，再进入固定窗口去抖队列。
 * @param {{ record: Object, requestContext?: Object }} payload - 事件负载
 */
export async function handleReleaseEffective(payload = {}) {
  const ctx = payload?.requestContext || getRequestContext();
  return runRequestContext(ctx, async () => {
    if (!isAutoSyncGloballyEnabled()) {
      console.info('[deploy-auto-sync] 全局开关 YUYAN_AUTO_SYNC_ENABLED 已关闭，跳过本次自动同步触发');
      return;
    }

    const recordId = Number(payload?.record?.id || 0);
    if (!recordId) return;

    const freshRecord = await getRecord(recordId);
    if (!isEligibleDeployRecord(freshRecord)) return;

    const sourceTargetId = Number(freshRecord.targetId || 0);
    if (!sourceTargetId) return;

    // 乱序防覆盖保护：若源目标当前线上已是更新记录，说明本次事件已过时，直接忽略（避免内存去抖覆写新版本或写入残留 pending）
    const db = await getDeployDb();
    const currentVersion = getCurrentVersionsByTarget(db, [sourceTargetId]).get(sourceTargetId) || null;
    if (currentVersion?.recordId && Number(currentVersion.recordId) !== Number(freshRecord.id)) {
      return;
    }

    const pipelines = (await listPipelines()).filter(
      (item) => item.enabled && Array.isArray(item.stages) && item.stages.length >= 2
    );
    if (!pipelines.length) return;

    const allTargets = await listTargets({ projectType: 'frontend' });
    const sourceTarget = allTargets.find((item) => Number(item.id) === sourceTargetId);
    if (!sourceTarget || (sourceTarget.projectType || 'frontend') !== 'frontend') return;

    const teamId = getRequestTeamId();
    const triggerOperator = String(freshRecord.operator || '').trim() || '未知';

    for (const pipeline of pipelines) {
      for (let index = 0; index < pipeline.stages.length - 1; index += 1) {
        const fromStage = pipeline.stages[index];
        const toStage = pipeline.stages[index + 1];
        if (Number(fromStage.serverId) !== Number(sourceTarget.serverId)) continue;

        const stageApps = discoverStageApps({
          stage: fromStage,
          toStageId: toStage.id,
          allTargets,
          overrides: pipeline.overrides,
        });
        if (!stageApps.some((app) => Number(app.target.id) === sourceTargetId)) continue;

        const override =
          (pipeline.overrides || []).find(
            (ov) => Number(ov.sourceTargetId) === sourceTargetId && Number(ov.toStageId) === Number(toStage.id)
          ) || null;
        if (override?.excluded) continue;

        const autoSyncEnabled = resolveEffectiveAutoSync(toStage.autoSync, override?.autoSync);
        if (!autoSyncEnabled) continue;

        const effectiveSyncMode = normalizePromotionSyncMode(
          override?.syncMode || toStage.syncMode,
          PROMOTION_SYNC_MODES.artifactSync
        );
        if (effectiveSyncMode === PROMOTION_SYNC_MODES.rebuildCommit) {
          await appendSitLog(
            freshRecord.id,
            'info',
            `自动同步已跳过：${pipeline.name} ${fromStage.envLabel}→${toStage.envLabel} 为「同 Commit 重新构建」模式，自动同步仅支持复用产物直推`
          );
          continue;
        }

        // 1. 触发即落库（INSERT OR IGNORE 幂等）：仅在 insert 失败时跳过；insert 成功后后续清理异常绝不阻断入队
        let persistedRun = null;
        try {
          const { inserted, run } = await insertAutoSyncRunIfAbsent({
            pipelineId: pipeline.id,
            toStageId: toStage.id,
            sourceTargetId,
            sourceRecordId: freshRecord.id,
            status: AUTO_SYNC_RUN_STATUSES.pending,
            triggerKind: AUTO_SYNC_TRIGGER_KINDS.normal,
            attempts: 0,
            triggerOperator,
          });
          if (!inserted || !run) {
            // 同键已存在终态或进行中/待执行记录：保持幂等，不覆盖也不重复入队，且不破坏已存在的去抖项
            continue;
          }
          persistedRun = run;
        } catch (insertError) {
          console.warn(
            `[deploy-auto-sync] 预落库自动同步记录异常 (pipeline=${pipeline.id}, toStage=${toStage.id}, sourceTarget=${sourceTargetId}):`,
            insertError?.message || insertError
          );
          continue;
        }

        // 2. 合并新版本与同步内存并发链（异常仅记日志，已落库的 persistedRun 必须继续进入去抖）
        try {
          // freshRecord 已核实为当前线上记录，使用 keepSourceRecordId 将同链路其他所有 pending 标为 superseded（兼容非单调 ID / 乱序）
          const { supersededRunIds } = await supersedeOlderPendingAutoSyncRuns({
            pipelineId: pipeline.id,
            toStageId: toStage.id,
            sourceTargetId,
            keepSourceRecordId: freshRecord.id,
            reason: '已有更新版本发布，旧版本待执行自动同步已取代',
            finishedAt: nowIso(),
          });
          for (const oldRunId of supersededRunIds) {
            releaseReconcileSlot(oldRunId);
          }

          // 与 prepareChainSlot 统一使用 !== 语义：同链路同应用到达不同版本（且已确认为当前线上版本）时取消旧 retry_wait / 刷新 pendingRecheck
          const chainKey = `${teamId}:${pipeline.id}:${toStage.id}:${sourceTargetId}`;
          const active = activeChains.get(chainKey);
          if (active && active.retryTimer && Number(active.sourceRecordId) !== Number(freshRecord.id)) {
            runtime.clearTimeout(active.retryTimer);
            active.retryTimer = null;
            const prevPendingSlot = Number(active.pendingRecheck?.reconcileSlotRunId || 0);
            active.pendingRecheck = null;
            const oldSlot = Number(active.reconcileSlotRunId || 0);
            activeChains.delete(chainKey);
            await updateAutoSyncRunConditionally(active.runId, {
              status: AUTO_SYNC_RUN_STATUSES.superseded,
              errorCode: 'SOURCE_VERSION_CHANGED',
              lastError: '已有新版本发布，旧版本重试已取消',
              finishedAt: nowIso(),
              onlyIfStatuses: [AUTO_SYNC_RUN_STATUSES.retryWait],
            }).catch(() => {});
            if (oldSlot) releaseReconcileSlot(oldSlot);
            if (prevPendingSlot) releaseReconcileSlot(prevPendingSlot);
          } else if (
            active &&
            active.pendingRecheck &&
            Number(active.pendingRecheck.triggerRecordId) !== Number(freshRecord.id)
          ) {
            if (active.pendingRecheck.reconcileSlotRunId) {
              releaseReconcileSlot(active.pendingRecheck.reconcileSlotRunId);
            }
            active.pendingRecheck = {
              sourceTargetId,
              triggerRecordId: freshRecord.id,
              triggerOperator,
              runId: persistedRun.id,
              triggerKind: AUTO_SYNC_TRIGGER_KINDS.normal,
              reconcileSlotRunId: 0,
            };
          }
        } catch (cleanupError) {
          console.warn(
            `[deploy-auto-sync] 取代旧版本待执行记录异常（新版本仍继续入队） (pipeline=${pipeline.id}, toStage=${toStage.id}, sourceTarget=${sourceTargetId}):`,
            cleanupError?.message || cleanupError
          );
        }

        publishDeployEvent({ domains: ['pipelines'] });

        enqueueDebounceEvent({
          teamId,
          requestContext: ctx,
          pipelineId: pipeline.id,
          pipelineName: pipeline.name,
          fromStage,
          toStage,
          sourceTargetId,
          triggerRecordId: freshRecord.id,
          triggerOperator,
          runId: persistedRun.id,
          triggerKind: AUTO_SYNC_TRIGGER_KINDS.normal,
          reconcileSlotRunId: 0,
        });
      }
    }
  });
}

/**
 * 将自动同步事件写入按 (teamId, pipelineId, toStageId) 分组的固定窗口去抖队列。
 * 窗口内新事件仅按 sourceTargetId 覆盖保留最新记录，绝不顺延定时器；覆盖时妥善交接/释放对账槽位。
 * @param {Object} event - 入队事件
 */
function enqueueDebounceEvent(event) {
  const groupKey = `${event.teamId}:${event.pipelineId}:${event.toStage.id}`;
  const existing = debounceGroups.get(groupKey);
  if (existing) {
    const prev = existing.itemsBySourceTarget.get(event.sourceTargetId);
    const incomingSlot = Number(event.reconcileSlotRunId || 0);
    const prevSlot = Number(prev?.reconcileSlotRunId || 0);
    if (prev && Number(prev.triggerRecordId) === Number(event.triggerRecordId)) {
      if (prevSlot && incomingSlot && prevSlot !== incomingSlot) {
        releaseReconcileSlot(prevSlot);
      }
      existing.itemsBySourceTarget.set(event.sourceTargetId, {
        sourceTargetId: event.sourceTargetId,
        triggerRecordId: event.triggerRecordId,
        triggerOperator: event.triggerOperator || prev.triggerOperator,
        runId: Number(event.runId || prev.runId || 0),
        triggerKind: normalizeAutoSyncTriggerKind(event.triggerKind || prev.triggerKind),
        reconcileSlotRunId: incomingSlot || prevSlot,
      });
      return;
    }
    if (prevSlot && prevSlot !== incomingSlot) {
      releaseReconcileSlot(prevSlot);
    }
    existing.itemsBySourceTarget.set(event.sourceTargetId, {
      sourceTargetId: event.sourceTargetId,
      triggerRecordId: event.triggerRecordId,
      triggerOperator: event.triggerOperator,
      runId: Number(event.runId || 0),
      triggerKind: normalizeAutoSyncTriggerKind(event.triggerKind),
      reconcileSlotRunId: incomingSlot,
    });
    return;
  }

  const group = {
    groupKey,
    teamId: event.teamId,
    requestContext: event.requestContext,
    pipelineId: event.pipelineId,
    pipelineName: event.pipelineName,
    fromStage: event.fromStage,
    toStage: event.toStage,
    itemsBySourceTarget: new Map([
      [
        event.sourceTargetId,
        {
          sourceTargetId: event.sourceTargetId,
          triggerRecordId: event.triggerRecordId,
          triggerOperator: event.triggerOperator,
          runId: Number(event.runId || 0),
          triggerKind: normalizeAutoSyncTriggerKind(event.triggerKind),
          reconcileSlotRunId: Number(event.reconcileSlotRunId || 0),
        },
      ],
    ]),
    timer: null,
  };

  const debounceMs = getAutoSyncDebounceMs();
  group.timer = runtime.setTimeout(() => {
    debounceGroups.delete(groupKey);
    trackInFlight(
      runRequestContext(group.requestContext, () => flushDebounceGroup(group)).catch((error) => {
        console.warn('[deploy-auto-sync] 去抖窗口执行异常:', error?.message || error);
      })
    );
  }, debounceMs);

  debounceGroups.set(groupKey, group);
}

/**
 * 释放进程内并发链锁与启动对账并发槽位；若该链条运行期间有更新版本挂起等待复检，自动重新入队去抖（保留挂起项自身槽位）。
 * @param {{ chainKey?: string, runId?: number, reconcileSlotRunId?: number, teamId?: string, requestContext?: Object, pipelineId?: number, pipelineName?: string, fromStage?: Object, toStage?: Object }} entry - 链条条目
 */
function releaseChain(entry) {
  const entrySlot = Number(entry?.reconcileSlotRunId || 0);
  if (!entry?.chainKey) {
    if (entrySlot) releaseReconcileSlot(entrySlot);
    return;
  }
  const active = activeChains.get(entry.chainKey);
  if (!active) {
    if (entrySlot) releaseReconcileSlot(entrySlot);
    return;
  }
  const activeSlot = Number(active.reconcileSlotRunId || 0);
  if (entry.runId && active.runId && Number(active.runId) !== Number(entry.runId)) {
    // 过期 entry 提前返回时，只释放不属于当前活跃链的槽位，绝不误释放活跃链自身槽位
    if (entrySlot && entrySlot !== activeSlot) {
      releaseReconcileSlot(entrySlot);
    }
    return;
  }
  if (active.retryTimer) {
    runtime.clearTimeout(active.retryTimer);
    active.retryTimer = null;
  }
  const pending = active.pendingRecheck || null;
  active.pendingRecheck = null;
  activeChains.delete(entry.chainKey);

  if (activeSlot) {
    releaseReconcileSlot(activeSlot);
  }
  if (entrySlot && entrySlot !== activeSlot) {
    releaseReconcileSlot(entrySlot);
  }

  if (pending) {
    enqueueDebounceEvent({
      teamId: active.teamId ?? entry.teamId,
      requestContext: active.requestContext ?? entry.requestContext,
      pipelineId: active.pipelineId ?? entry.pipelineId,
      pipelineName: active.pipelineName ?? entry.pipelineName,
      fromStage: active.fromStage ?? entry.fromStage,
      toStage: active.toStage ?? entry.toStage,
      sourceTargetId: pending.sourceTargetId,
      triggerRecordId: pending.triggerRecordId,
      triggerOperator: pending.triggerOperator,
      runId: Number(pending.runId || 0),
      triggerKind: normalizeAutoSyncTriggerKind(pending.triggerKind),
      reconcileSlotRunId: Number(pending.reconcileSlotRunId || 0),
    });
  }
}

/**
 * 进程内同链路同源目标并发链槽位判定：
 * - 无活跃链：直接放行；
 * - 旧版本处于 retry_wait 定时器等待：取消旧定时器、标为 superseded 并放行新版本；
 * - 旧版本处于 pending/running：在活跃链上登记 pendingRecheck（最新覆盖，DB 中新版本保持 pending）并写 SIT 日志，完成后由 releaseChain 自动重新入队；
 * - 同版本重复触发：直接跳过。
 * @param {string} chainKey - 并发链键
 * @param {number} incomingSourceRecordId - 本次有效源记录 ID
 * @param {Object} incomingMeta - 新事件上下文
 * @returns {Promise<'free'|'busy'>} 链条当前是否可用
 */
async function prepareChainSlot(chainKey, incomingSourceRecordId, incomingMeta) {
  const active = activeChains.get(chainKey);
  if (!active) return 'free';
  if (active.retryTimer && Number(active.sourceRecordId) !== Number(incomingSourceRecordId)) {
    runtime.clearTimeout(active.retryTimer);
    active.retryTimer = null;
    const prevPendingSlot = Number(active.pendingRecheck?.reconcileSlotRunId || 0);
    active.pendingRecheck = null;
    const oldSlot = Number(active.reconcileSlotRunId || 0);
    activeChains.delete(chainKey);
    await updateAutoSyncRunConditionally(active.runId, {
      status: AUTO_SYNC_RUN_STATUSES.superseded,
      errorCode: 'SOURCE_VERSION_CHANGED',
      lastError: '已有新版本发布，旧版本重试已取消',
      finishedAt: nowIso(),
      onlyIfStatuses: [AUTO_SYNC_RUN_STATUSES.retryWait],
    }).catch(() => {});
    if (oldSlot) releaseReconcileSlot(oldSlot);
    if (prevPendingSlot) releaseReconcileSlot(prevPendingSlot);
    publishDeployEvent({ domains: ['pipelines'] });
    return 'free';
  }
  if (Number(active.sourceRecordId) !== Number(incomingSourceRecordId)) {
    const prevRecheck = active.pendingRecheck;
    const incomingSlot = Number(incomingMeta.reconcileSlotRunId || 0);
    if (prevRecheck?.runId && Number(prevRecheck.runId) !== Number(incomingMeta.runId || 0)) {
      if (prevRecheck.reconcileSlotRunId && Number(prevRecheck.reconcileSlotRunId) !== incomingSlot) {
        releaseReconcileSlot(prevRecheck.reconcileSlotRunId);
      }
      await finalizePendingRun(prevRecheck.runId, {
        status: AUTO_SYNC_RUN_STATUSES.superseded,
        errorCode: 'SOURCE_VERSION_CHANGED',
        lastError: '已有更新版本排队，旧版本等待任务已取代',
        finishedAt: nowIso(),
      }).catch(() => {});
    }
    active.teamId = incomingMeta.teamId;
    active.requestContext = incomingMeta.requestContext;
    active.pipelineId = incomingMeta.pipelineId;
    active.pipelineName = incomingMeta.pipelineName;
    active.fromStage = incomingMeta.fromStage;
    active.toStage = incomingMeta.toStage;
    active.pendingRecheck = {
      sourceTargetId: incomingMeta.sourceTargetId,
      triggerRecordId: incomingSourceRecordId,
      triggerOperator: incomingMeta.triggerOperator,
      runId: Number(incomingMeta.runId || 0),
      triggerKind: normalizeAutoSyncTriggerKind(incomingMeta.triggerKind),
      reconcileSlotRunId: incomingSlot,
    };
    await appendSitLog(
      incomingSourceRecordId,
      'info',
      `${incomingMeta.toStage.envLabel} 正在同步上一版本，完成后将自动同步本版本`
    );
  }
  return 'busy';
}

/**
 * 收敛同一链路源应用下全部仍处于 pending 的行（兜底清除任何乱序残留的 pending），并释放它们占用的对账槽位。
 * @param {{ pipelineId: number, toStageId: number, sourceTargetId: number }} targetKey - 链路目标键
 * @param {Object} patch - 终态更新字段
 */
async function finalizeChainPendingRuns(targetKey, patch) {
  const { count, finalizedRunIds } = await finalizePendingRunsForChainTarget({
    ...targetKey,
    status: patch.status,
    errorCode: patch.errorCode,
    lastError: patch.lastError,
    finishedAt: patch.finishedAt,
  });
  for (const rid of finalizedRunIds) {
    releaseReconcileSlot(rid);
  }
  if (count > 0) {
    publishDeployEvent({ domains: ['pipelines'] });
  }
  return count;
}

/**
 * 将整个去抖分组中仍处于 pending 的预落库行批量收口，并释放它们占用的对账槽位。
 * @param {Object} group - 去抖分组
 * @param {Object} patch - 终态更新字段
 */
async function finalizeWholeDebounceGroup(group, patch) {
  for (const item of group.itemsBySourceTarget.values()) {
    if (item?.runId) {
      await finalizePendingRun(item.runId, patch).catch(() => {});
    }
    if (item?.sourceTargetId) {
      await finalizeChainPendingRuns(
        { pipelineId: group.pipelineId, toStageId: group.toStage.id, sourceTargetId: item.sourceTargetId },
        patch
      ).catch(() => {});
    }
    if (item?.reconcileSlotRunId) {
      releaseReconcileSlot(item.reconcileSlotRunId);
    }
  }
}

/**
 * 多进程共享 SQLite 保护：若本进程内存中仍在排队的去抖/pendingRecheck 任务对应的 DB 行被其他进程打开数据库时
 * 标成可恢复的 interrupted（service_restarted / target_locked_timeout / ''），用原子条件更新将其恢复回 pending
 * （保留原始 trigger_kind），避免存活进程丢任务；若恢复失败（已被他处改态）或错误码不可恢复则返回 null。
 * @param {Object|null} runRow - 当前数据库中的自动同步记录
 * @param {{ pipelineId?: number, toStageId?: number, sourceTargetId?: number, sourceRecordId?: number }} [context={}] - 日志上下文
 * @returns {Promise<Object|null>} 成功恢复后的 pending 记录，否则返回 null
 */
async function tryRecoverInterruptedPendingRun(runRow, context = {}) {
  if (!runRow || runRow.status !== AUTO_SYNC_RUN_STATUSES.interrupted) {
    return null;
  }
  const errorCode = String(runRow.errorCode || '').trim();
  if (!RECLAIMABLE_INTERRUPTED_ERROR_CODES.has(errorCode)) {
    return null;
  }
  const { reclaimed, run: recoveredRun } = await reclaimInterruptedAutoSyncRunToPending(runRow.id);
  if (!reclaimed || !recoveredRun) {
    return null;
  }
  console.info(
    `[deploy-auto-sync] 自动同步记录被其他进程启动收口为已中断，本进程内存任务仍有效，已恢复执行 (runId=${recoveredRun.id}, pipeline=${context.pipelineId || ''}, toStage=${context.toStageId || ''}, sourceTarget=${context.sourceTargetId || ''}, sourceRecord=${context.sourceRecordId || ''}, prevErrorCode=${errorCode || 'empty'})`
  );
  publishDeployEvent({ domains: ['pipelines'] });
  return recoveredRun;
}

/**
 * 去抖窗口到期后执行：逐项重读源线上最新记录、核验开关与对齐、原子认领 pending 行，并按触发来源分批发起晋级。
 * 所有提前跳过路径均会将预落库 pending 行收敛至合理终态（busy 登记 pendingRecheck 时保持 pending）。
 * @param {Object} group - 去抖分组
 */
async function flushDebounceGroup(group) {
  if (!isAutoSyncGloballyEnabled()) {
    await finalizeWholeDebounceGroup(group, {
      status: AUTO_SYNC_RUN_STATUSES.skipped,
      errorCode: 'auto_sync_disabled',
      lastError: '全局自动同步开关 YUYAN_AUTO_SYNC_ENABLED 已关闭',
      finishedAt: nowIso(),
    });
    return;
  }
  if (typeof configuredScheduleTargetTask !== 'function') {
    console.warn('[deploy-auto-sync] 未配置任务调度器，跳过自动同步执行');
    await finalizeWholeDebounceGroup(group, {
      status: AUTO_SYNC_RUN_STATUSES.failed,
      errorCode: 'scheduler_not_configured',
      lastError: '未配置自动同步任务调度器',
      finishedAt: nowIso(),
    });
    return;
  }

  const pipeline = await getPipeline(group.pipelineId);
  if (!pipeline || !pipeline.enabled) {
    await finalizeWholeDebounceGroup(group, {
      status: AUTO_SYNC_RUN_STATUSES.skipped,
      errorCode: !pipeline ? 'pipeline_deleted' : 'pipeline_disabled',
      lastError: !pipeline ? '编排链路已删除' : '编排链路已停用',
      finishedAt: nowIso(),
    });
    return;
  }

  const toStage = (pipeline.stages || []).find((st) => Number(st.id) === Number(group.toStage.id));
  const toStageIdx = (pipeline.stages || []).findIndex((st) => Number(st.id) === Number(group.toStage.id));
  const fromStage = toStageIdx > 0 ? pipeline.stages[toStageIdx - 1] : null;
  if (!fromStage || !toStage) {
    await finalizeWholeDebounceGroup(group, {
      status: AUTO_SYNC_RUN_STATUSES.skipped,
      errorCode: 'stage_not_found',
      lastError: '编排流转阶段不存在或已被移除',
      finishedAt: nowIso(),
    });
    return;
  }

  const db = await getDeployDb();
  const dispatchEntries = [];

  for (const item of group.itemsBySourceTarget.values()) {
    let activeRunId = Number(item?.runId || 0);
    let effectiveTriggerKind = normalizeAutoSyncTriggerKind(item?.triggerKind);
    const slotRunId = Number(item?.reconcileSlotRunId || 0);
    let claimedRun = null;
    let acquiredChainEntry = null;
    let slotTransferred = false;
    const itemChainKey = `${group.teamId}:${pipeline.id}:${toStage.id}:${item?.sourceTargetId}`;

    try {
      const { sourceTargetId, triggerRecordId, triggerOperator } = item;
      const chainTargetKey = { pipelineId: pipeline.id, toStageId: toStage.id, sourceTargetId };

      // 1. 执行时重新读取源目标当前线上最新记录
      const versionsMap = getCurrentVersionsByTarget(db, [sourceTargetId]);
      const currentVersion = versionsMap.get(sourceTargetId) || null;
      const currentRecord = currentVersion?.recordId ? await getRecord(currentVersion.recordId) : null;
      if (!isEligibleDeployRecord(currentRecord)) {
        const skipPatch = {
          status: AUTO_SYNC_RUN_STATUSES.skipped,
          errorCode: 'source_not_eligible',
          lastError: `${fromStage.envLabel} 当前线上版本已非有效发布记录（可能已回滚）`,
          finishedAt: nowIso(),
        };
        await finalizePendingRun(activeRunId, skipPatch);
        await finalizeChainPendingRuns(chainTargetKey, skipPatch);
        await appendSitLog(
          triggerRecordId,
          'info',
          `自动同步已跳过：${fromStage.envLabel} 当前线上版本已非有效发布记录（可能已回滚），取消同步到 ${toStage.envLabel}`
        );
        continue;
      }

      const effectiveSourceRecordId = Number(currentRecord.id);
      const effectiveOperator = String(currentRecord.operator || triggerOperator || '未知').trim() || '未知';
      const chainKey = itemChainKey;

      // 1.5 校验触发记录与当前线上记录是否一致：若已切换至更新版本，原触发 pending 行标 superseded，再按当前记录处理
      if (effectiveSourceRecordId !== Number(triggerRecordId)) {
        if (activeRunId) {
          await finalizePendingRun(activeRunId, {
            status: AUTO_SYNC_RUN_STATUSES.superseded,
            errorCode: 'SOURCE_VERSION_CHANGED',
            lastError: '执行前检测到源环境线上版本已变更',
            finishedAt: nowIso(),
          });
        }
        const { run: effRun } = await insertAutoSyncRunIfAbsent({
          pipelineId: pipeline.id,
          toStageId: toStage.id,
          sourceTargetId,
          sourceRecordId: effectiveSourceRecordId,
          status: AUTO_SYNC_RUN_STATUSES.pending,
          triggerKind: effectiveTriggerKind,
          attempts: 0,
          triggerOperator: effectiveOperator,
        });
        // 清理同链路除当前版本外的任何残留 pending 行
        const { supersededRunIds } = await supersedeOlderPendingAutoSyncRuns({
          ...chainTargetKey,
          keepSourceRecordId: effectiveSourceRecordId,
          reason: '已有更新版本发布，旧版本待执行自动同步已取代',
          finishedAt: nowIso(),
        });
        for (const oldRunId of supersededRunIds) {
          if (oldRunId !== slotRunId) releaseReconcileSlot(oldRunId);
        }
        let resolvedEffRun = effRun;
        if (resolvedEffRun?.status === AUTO_SYNC_RUN_STATUSES.interrupted) {
          resolvedEffRun = await tryRecoverInterruptedPendingRun(resolvedEffRun, {
            pipelineId: pipeline.id,
            toStageId: toStage.id,
            sourceTargetId,
            sourceRecordId: effectiveSourceRecordId,
          });
        }
        if (!resolvedEffRun || resolvedEffRun.status !== AUTO_SYNC_RUN_STATUSES.pending) {
          // 当前版本已执行过、已进入终态/运行中，或不可恢复/已被并发接管，按幂等跳过
          continue;
        }
        activeRunId = resolvedEffRun.id;
        effectiveTriggerKind = normalizeAutoSyncTriggerKind(resolvedEffRun.triggerKind || effectiveTriggerKind);
      } else {
        const existingRun = activeRunId
          ? await getAutoSyncRun(activeRunId)
          : await getAutoSyncRunByKey({
              pipelineId: pipeline.id,
              toStageId: toStage.id,
              sourceTargetId,
              sourceRecordId: effectiveSourceRecordId,
            });
        if (!existingRun) {
          const { run: createdRun } = await insertAutoSyncRunIfAbsent({
            pipelineId: pipeline.id,
            toStageId: toStage.id,
            sourceTargetId,
            sourceRecordId: effectiveSourceRecordId,
            status: AUTO_SYNC_RUN_STATUSES.pending,
            triggerKind: effectiveTriggerKind,
            attempts: 0,
            triggerOperator: effectiveOperator,
          });
          let resolvedCreatedRun = createdRun;
          if (resolvedCreatedRun?.status === AUTO_SYNC_RUN_STATUSES.interrupted) {
            resolvedCreatedRun = await tryRecoverInterruptedPendingRun(resolvedCreatedRun, {
              pipelineId: pipeline.id,
              toStageId: toStage.id,
              sourceTargetId,
              sourceRecordId: effectiveSourceRecordId,
            });
          }
          if (!resolvedCreatedRun || resolvedCreatedRun.status !== AUTO_SYNC_RUN_STATUSES.pending) continue;
          activeRunId = resolvedCreatedRun.id;
          effectiveTriggerKind = normalizeAutoSyncTriggerKind(resolvedCreatedRun.triggerKind || effectiveTriggerKind);
        } else if (existingRun.status === AUTO_SYNC_RUN_STATUSES.interrupted) {
          // 若是其他进程启动收口造成的 interrupted（可恢复错误码），原子恢复回 pending 并继续走原有流程
          const recoveredRun = await tryRecoverInterruptedPendingRun(existingRun, {
            pipelineId: pipeline.id,
            toStageId: toStage.id,
            sourceTargetId,
            sourceRecordId: effectiveSourceRecordId,
          });
          if (!recoveredRun) continue;
          activeRunId = recoveredRun.id;
          effectiveTriggerKind = normalizeAutoSyncTriggerKind(recoveredRun.triggerKind || effectiveTriggerKind);
        } else if (existingRun.status !== AUTO_SYNC_RUN_STATUSES.pending) {
          // 同键行已非 pending（已被并发认领、已取代或已达终态）：按原幂等语义跳过
          continue;
        } else {
          activeRunId = existingRun.id;
          effectiveTriggerKind = normalizeAutoSyncTriggerKind(existingRun.triggerKind || effectiveTriggerKind);
        }
        // 兜底取代同链路其他源版本可能残留的 pending 行
        const { supersededRunIds } = await supersedeOlderPendingAutoSyncRuns({
          ...chainTargetKey,
          keepSourceRecordId: effectiveSourceRecordId,
          reason: '已有更新版本发布，旧版本待执行自动同步已取代',
          finishedAt: nowIso(),
        });
        for (const oldRunId of supersededRunIds) {
          if (oldRunId !== slotRunId) releaseReconcileSlot(oldRunId);
        }
      }

      // 2. 再次校验开关与同步模式（防止窗口期内配置已变更）
      const override =
        (pipeline.overrides || []).find(
          (ov) => Number(ov.sourceTargetId) === sourceTargetId && Number(ov.toStageId) === Number(toStage.id)
        ) || null;
      if (override?.excluded) {
        const skipPatch = {
          status: AUTO_SYNC_RUN_STATUSES.skipped,
          errorCode: 'target_excluded',
          lastError: '该应用已从当前编排链路排除',
          finishedAt: nowIso(),
        };
        await finalizePendingRun(activeRunId, skipPatch);
        await finalizeChainPendingRuns(chainTargetKey, skipPatch);
        continue;
      }
      if (!resolveEffectiveAutoSync(toStage.autoSync, override?.autoSync)) {
        const skipPatch = {
          status: AUTO_SYNC_RUN_STATUSES.skipped,
          errorCode: 'auto_sync_disabled',
          lastError: '当前流转边或应用的自动同步开关已关闭',
          finishedAt: nowIso(),
        };
        await finalizePendingRun(activeRunId, skipPatch);
        await finalizeChainPendingRuns(chainTargetKey, skipPatch);
        continue;
      }
      const effectiveSyncMode = normalizePromotionSyncMode(
        override?.syncMode || toStage.syncMode,
        PROMOTION_SYNC_MODES.artifactSync
      );
      if (effectiveSyncMode === PROMOTION_SYNC_MODES.rebuildCommit) {
        const skipPatch = {
          status: AUTO_SYNC_RUN_STATUSES.skipped,
          errorCode: 'rebuild_commit_not_supported',
          lastError: '同 Commit 重新构建模式不支持自动同步',
          finishedAt: nowIso(),
        };
        await finalizePendingRun(activeRunId, skipPatch);
        await finalizeChainPendingRuns(chainTargetKey, skipPatch);
        await appendSitLog(
          effectiveSourceRecordId,
          'info',
          `自动同步已跳过：${pipeline.name} ${fromStage.envLabel}→${toStage.envLabel} 为「同 Commit 重新构建」模式，自动同步仅支持复用产物直推`
        );
        continue;
      }

      // 3. 进程内同 (pipelineId, toStageId, sourceTargetId) 并发链检查
      const slotState = await prepareChainSlot(chainKey, effectiveSourceRecordId, {
        teamId: group.teamId,
        requestContext: group.requestContext,
        pipelineId: pipeline.id,
        pipelineName: pipeline.name,
        fromStage,
        toStage,
        sourceTargetId,
        triggerOperator: effectiveOperator,
        runId: activeRunId,
        triggerKind: effectiveTriggerKind,
        reconcileSlotRunId: slotRunId,
      });
      if (slotState === 'busy') {
        const activeChain = activeChains.get(chainKey);
        if (activeChain?.pendingRecheck && Number(activeChain.pendingRecheck.runId) === Number(activeRunId)) {
          slotTransferred = true;
        }
        // busy（登记 pendingRecheck）时 DB 中的该行保持 pending
        continue;
      }

      // 4. 用 resolvePromotionContext 检查下游映射与对齐状态
      let promoCtx = null;
      try {
        promoCtx = await resolvePromotionContext(pipeline.id, {
          sourceTargetId,
          toStageId: toStage.id,
        });
      } catch (resolveError) {
        const errorCode = String(resolveError?.code || 'resolve_failed');
        const errorMsg = resolveError?.message || '下游目标映射解析失败';
        const { updated, run } = await finalizePendingRun(activeRunId, {
          status: AUTO_SYNC_RUN_STATUSES.failed,
          attempts: 0,
          errorCode,
          lastError: errorMsg,
          triggerOperator: effectiveOperator,
          finishedAt: nowIso(),
        });
        if (updated && run) {
          await appendSitLog(effectiveSourceRecordId, 'warn', `自动同步 ${toStage.envLabel} 失败：${errorMsg}`);
          await notifyAutoSyncEvent({
            pipelineId: pipeline.id,
            pipelineName: pipeline.name,
            fromEnvLabel: fromStage.envLabel,
            toEnvLabel: toStage.envLabel,
            toStageId: toStage.id,
            sourceTargetId,
            sourceRecordId: effectiveSourceRecordId,
            runId: run.id,
            status: AUTO_SYNC_RUN_STATUSES.failed,
            triggerKind: effectiveTriggerKind,
            attempts: 0,
            errorCode,
            message: errorMsg,
          });
        }
        continue;
      }

      const sourceSha = String(promoCtx.sourceVersion?.commitSha || '').trim().toLowerCase();
      const downstreamSha = String(promoCtx.downstreamVersion?.commitSha || '').trim().toLowerCase();
      if (sourceSha && downstreamSha && sourceSha === downstreamSha) {
        const { updated, run } = await finalizePendingRun(activeRunId, {
          downstreamTargetId: promoCtx.mapping?.downstreamTarget?.id || null,
          status: AUTO_SYNC_RUN_STATUSES.skipped,
          attempts: 0,
          errorCode: 'already_aligned',
          lastError: '下游已对齐当前版本',
          triggerOperator: effectiveOperator,
          finishedAt: nowIso(),
        });
        if (updated && run) {
          await appendSitLog(
            effectiveSourceRecordId,
            'info',
            `自动同步已跳过：${toStage.envLabel} 已对齐当前版本（${sourceSha.slice(0, 8)}）`
          );
          await notifyAutoSyncEvent({
            pipelineId: pipeline.id,
            pipelineName: pipeline.name,
            fromEnvLabel: fromStage.envLabel,
            toEnvLabel: toStage.envLabel,
            toStageId: toStage.id,
            sourceTargetId,
            sourceRecordId: effectiveSourceRecordId,
            runId: run.id,
            status: AUTO_SYNC_RUN_STATUSES.skipped,
            triggerKind: effectiveTriggerKind,
            attempts: 0,
            errorCode: 'already_aligned',
            message: '下游已对齐当前版本',
          });
        }
        continue;
      }

      // 5. 原子认领 pending 行（pending → running），防止并发重复执行
      const { claimed, run } = await claimPendingAutoSyncRun(activeRunId, {
        downstreamTargetId: promoCtx.mapping?.downstreamTarget?.id || null,
        triggerOperator: effectiveOperator,
      });
      if (!claimed || !run) continue;
      claimedRun = run;
      effectiveTriggerKind = normalizeAutoSyncTriggerKind(run.triggerKind || effectiveTriggerKind);

      const dispatchEntry = {
        chainKey,
        runId: run.id,
        teamId: group.teamId,
        pipelineId: pipeline.id,
        pipelineName: pipeline.name,
        fromStage,
        toStage,
        sourceTargetId,
        sourceRecordId: effectiveSourceRecordId,
        downstreamTargetId: promoCtx.mapping?.downstreamTarget?.id || null,
        triggerOperator: effectiveOperator,
        triggerKind: effectiveTriggerKind,
        reconcileSlotRunId: slotRunId,
        attemptNumber: 1,
        transientRetryCount: 0,
        leaseWaitAttempts: 0,
        leaseWaitElapsedMs: 0,
        requestContext: group.requestContext,
        autoSyncNote: buildAutoSyncNote({
          pipelineName: pipeline.name,
          fromEnvLabel: fromStage.envLabel,
          toEnvLabel: toStage.envLabel,
          sourceRecordId: effectiveSourceRecordId,
          triggerOperator: effectiveOperator,
          triggerKind: effectiveTriggerKind,
        }),
      };

      activeChains.set(chainKey, {
        chainKey,
        runId: run.id,
        sourceRecordId: effectiveSourceRecordId,
        teamId: group.teamId,
        requestContext: group.requestContext,
        pipelineId: pipeline.id,
        pipelineName: pipeline.name,
        fromStage,
        toStage,
        triggerKind: effectiveTriggerKind,
        reconcileSlotRunId: slotRunId,
        retryTimer: null,
        pendingRecheck: null,
      });
      acquiredChainEntry = dispatchEntry;
      slotTransferred = true;

      if (typeof runtime.onRunInserted === 'function') {
        await runtime.onRunInserted(run, dispatchEntry);
      }

      dispatchEntries.push(dispatchEntry);
    } catch (itemError) {
      console.warn(
        `[deploy-auto-sync] 处理自动同步条目异常 (pipeline=${pipeline.id}, toStage=${toStage.id}, sourceTarget=${item?.sourceTargetId}):`,
        itemError?.message || itemError
      );
      const targetRunId = Number(claimedRun?.id || activeRunId || 0);
      if (targetRunId) {
        const idx = dispatchEntries.findIndex((entry) => Number(entry.runId) === targetRunId);
        if (idx >= 0) dispatchEntries.splice(idx, 1);
        await updateAutoSyncRunConditionally(targetRunId, {
          status: AUTO_SYNC_RUN_STATUSES.failed,
          errorCode: 'auto_sync_internal_error',
          lastError: String(itemError?.message || '自动同步内部处理异常'),
          finishedAt: nowIso(),
          onlyIfStatuses: [AUTO_SYNC_RUN_STATUSES.pending, AUTO_SYNC_RUN_STATUSES.running],
        }).catch(() => {});
        publishDeployEvent({ domains: ['pipelines'] });
      }
      if (acquiredChainEntry) {
        releaseChain(acquiredChainEntry);
      }
    } finally {
      if (slotRunId && !slotTransferred) {
        // 防护：若该槽位正被同链路的活跃链持有（同版本重复触发），严禁提前释放活跃链槽位
        const currentActive = activeChains.get(itemChainKey);
        if (!currentActive || Number(currentActive.reconcileSlotRunId) !== slotRunId) {
          releaseReconcileSlot(slotRunId);
        }
      }
    }
  }

  if (!dispatchEntries.length) return;

  // 按触发来源分组调度，确保重启补同步操作人文案「自动同步（重启补同步）」与常规触发互不混批
  const normalEntries = dispatchEntries.filter(
    (entry) => normalizeAutoSyncTriggerKind(entry.triggerKind) !== AUTO_SYNC_TRIGGER_KINDS.reconcile
  );
  const reconcileEntries = dispatchEntries.filter(
    (entry) => normalizeAutoSyncTriggerKind(entry.triggerKind) === AUTO_SYNC_TRIGGER_KINDS.reconcile
  );
  if (normalEntries.length) {
    await dispatchAutoSyncBatch(normalEntries);
  }
  if (reconcileEntries.length) {
    await dispatchAutoSyncBatch(reconcileEntries);
  }
}

/**
 * 将一个或多个自动同步条目通过单次 startBatchPromotion 发起调度，并挂接结果分类与退避重试回调。
 * 若下游目标在 central_target_locks 中持有未过期租约，不立即执行而是转入标准退避等待流程。
 * @param {Array<Object>} entries - 待调度条目列表（属于同一 pipelineId + toStageId + triggerKind）
 */
async function dispatchAutoSyncBatch(entries) {
  if (!entries.length) return;

  // 尊重下游 central_target_locks 跨进程租约：若存在未过期租约，不立即执行，转交退避等待
  const readyEntries = [];
  const leasedEntries = [];
  const currentIso = nowIso();
  for (const entry of entries) {
    if (entry.downstreamTargetId && (await hasActiveDownstreamTargetLease(entry.downstreamTargetId, currentIso))) {
      leasedEntries.push(entry);
    } else {
      readyEntries.push(entry);
    }
  }

  for (const leasedEntry of leasedEntries) {
    const leaseErr = new Error('下游部署目标当前持有未过期租约，其他进程或设备正在执行任务');
    leaseErr.code = 'target_locked';
    await handleItemSettled(
      leasedEntry,
      {
        sourceTargetId: leasedEntry.sourceTargetId,
        downstreamTargetId: leasedEntry.downstreamTargetId,
        status: 'failed',
        errorCode: 'target_locked',
        error: leaseErr.message,
      },
      { batchId: '', error: leaseErr }
    );
  }

  if (!readyEntries.length) return;

  const first = readyEntries[0];
  const entryByTargetId = new Map(readyEntries.map((entry) => [Number(entry.sourceTargetId), entry]));
  const settledTargetIds = new Set();
  const batchOperator = formatAutoSyncOperator(
    readyEntries.map((entry) => entry.triggerOperator),
    first.triggerKind
  );
  let resolveDispatchDone;
  const dispatchDonePromise = new Promise((resolve) => {
    resolveDispatchDone = resolve;
  });

  const onItemSettled = (itemState, info = {}) => {
    const entry = entryByTargetId.get(Number(itemState?.sourceTargetId || 0));
    if (!entry) return;
    settledTargetIds.add(entry.sourceTargetId);
    return trackInFlight(
      dispatchDonePromise
        .then(() => runRequestContext(entry.requestContext, () => handleItemSettled(entry, itemState, info)))
        .catch((err) => {
          console.warn('[deploy-auto-sync] 处理自动同步结果回调异常:', err?.message || err);
        })
    );
  };

  let batch = null;
  try {
    batch = await startBatchPromotion(
      first.pipelineId,
      {
        toStageId: first.toStage.id,
        operator: batchOperator,
        triggerSource: 'auto',
        autoSyncNote: readyEntries.length === 1 ? first.autoSyncNote : '',
        items: readyEntries.map((entry) => ({
          sourceTargetId: entry.sourceTargetId,
          expectedSourceRecordId: entry.sourceRecordId,
          autoSyncNote: entry.autoSyncNote,
        })),
      },
      {
        scheduleTargetTask: configuredScheduleTargetTask,
        gitlabToken: '',
        onItemSettled,
      }
    );
  } catch (batchError) {
    // 批次初始化本身异常（如链路刚好被停用/删除）：统一把本批条目收敛为 failed 并释放并发链
    const errorCode = String(batchError?.code || 'batch_start_failed');
    const errorMsg = batchError?.message || '自动同步批次创建失败';
    for (const entry of readyEntries) {
      if (settledTargetIds.has(entry.sourceTargetId)) continue;
      settledTargetIds.add(entry.sourceTargetId);
      try {
        await updateAutoSyncRun(entry.runId, {
          status: AUTO_SYNC_RUN_STATUSES.failed,
          attempts: entry.attemptNumber,
          errorCode,
          lastError: errorMsg,
          finishedAt: nowIso(),
        }).catch(() => {});
        await appendSitLog(entry.sourceRecordId, 'warn', `自动同步 ${entry.toStage.envLabel} 失败：${errorMsg}`);
        await notifyAutoSyncEvent({
          pipelineId: entry.pipelineId,
          pipelineName: entry.pipelineName,
          fromEnvLabel: entry.fromStage.envLabel,
          toEnvLabel: entry.toStage.envLabel,
          toStageId: entry.toStage.id,
          sourceTargetId: entry.sourceTargetId,
          sourceRecordId: entry.sourceRecordId,
          runId: entry.runId,
          status: AUTO_SYNC_RUN_STATUSES.failed,
          triggerKind: entry.triggerKind,
          attempts: entry.attemptNumber,
          errorCode,
          message: errorMsg,
        });
      } finally {
        releaseChain(entry);
      }
    }
    publishDeployEvent({ domains: ['pipelines'] });
    resolveDispatchDone();
    return;
  }

  // 对已成功进入调度执行的条目，先原子写入 running 状态与 SIT 触发日志，再放行 onItemSettled 终态处理
  try {
    for (const entry of readyEntries) {
      const batchItem = (batch?.items || []).find((it) => Number(it.sourceTargetId) === entry.sourceTargetId);
      const batchId = String(batch?.id || '');
      const downstreamTargetId = Number(batchItem?.downstreamTargetId || entry.downstreamTargetId || 0) || null;
      entry.downstreamTargetId = downstreamTargetId;

      const wasScheduled = Boolean(
        batchItem && (batchItem.taskId || batchItem.status === 'running' || batchItem.status === 'queued' || batchItem.status === 'success')
      );
      if (wasScheduled) {
        await updateAutoSyncRun(entry.runId, {
          status: AUTO_SYNC_RUN_STATUSES.running,
          attempts: entry.attemptNumber,
          batchId,
          downstreamTargetId,
          onlyIfStatuses: [
            AUTO_SYNC_RUN_STATUSES.pending,
            AUTO_SYNC_RUN_STATUSES.running,
            AUTO_SYNC_RUN_STATUSES.retryWait,
          ],
        });
        publishDeployEvent({ domains: ['pipelines'] });
        if (!entry.triggerLogWritten) {
          entry.triggerLogWritten = true;
          await appendSitLog(entry.sourceRecordId, 'info', `已触发自动同步 ${entry.toStage.envLabel}（${batchId}）`);
        }
      }
    }
  } finally {
    resolveDispatchDone();
  }
}

/**
 * 挂接重试等待定时器并更新链锁记录。
 * @param {Object} entry - 当前条目
 * @param {Object} nextRetryEntry - 下一次重试上下文
 * @param {number} delayMs - 延迟毫秒数
 */
function scheduleRetryTimer(entry, nextRetryEntry, delayMs) {
  const chainRecord = activeChains.get(entry.chainKey) || {
    chainKey: entry.chainKey,
    runId: entry.runId,
    sourceRecordId: entry.sourceRecordId,
    teamId: entry.teamId,
    requestContext: entry.requestContext,
    pipelineId: entry.pipelineId,
    pipelineName: entry.pipelineName,
    fromStage: entry.fromStage,
    toStage: entry.toStage,
    triggerKind: normalizeAutoSyncTriggerKind(entry.triggerKind),
    reconcileSlotRunId: Number(entry.reconcileSlotRunId || 0),
    retryTimer: null,
    pendingRecheck: null,
  };
  chainRecord.retryTimer = runtime.setTimeout(() => {
    chainRecord.retryTimer = null;
    trackInFlight(
      runRequestContext(entry.requestContext, () => executeRetryAttempt(nextRetryEntry)).catch((err) => {
        console.warn('[deploy-auto-sync] 自动同步重试执行异常:', err?.message || err);
        releaseChain(nextRetryEntry);
      })
    );
  }, delayMs);
  activeChains.set(entry.chainKey, chainRecord);
}

/**
 * 处理单项同步进入终态后的状态归类、日志追加、通知与可重试指数退避。
 * @param {Object} entry - 自动同步条目上下文
 * @param {Object} itemState - 批次子项终态快照
 * @param {{ batchId?: string, record?: Object, error?: Error }} info - 终态详情
 */
async function handleItemSettled(entry, itemState, info = {}) {
  const batchId = String(info.batchId || '');
  const error = info.error || null;
  const errorCode = String(error?.code || itemState?.errorCode || '').trim();
  const errorMessage = String(error?.message || itemState?.error || '').trim();
  const downstreamTargetId = Number(itemState?.downstreamTargetId || entry.downstreamTargetId || 0) || null;
  const attempts = entry.attemptNumber;
  const envLabel = entry.toStage.envLabel;

  // 若同步任务在 startBatchPromotion 返回前就极速完成且曾成功调度，补记触发日志保持日志顺序完整
  if (!entry.triggerLogWritten && batchId && (itemState?.status === 'success' || itemState?.taskId)) {
    entry.triggerLogWritten = true;
    await appendSitLog(entry.sourceRecordId, 'info', `已触发自动同步 ${envLabel}（${batchId}）`);
  }

  const baseEvent = {
    pipelineId: entry.pipelineId,
    pipelineName: entry.pipelineName,
    fromEnvLabel: entry.fromStage.envLabel,
    toEnvLabel: envLabel,
    toStageId: entry.toStage.id,
    sourceTargetId: entry.sourceTargetId,
    sourceRecordId: entry.sourceRecordId,
    downstreamTargetId,
    runId: entry.runId,
    batchId,
    triggerKind: normalizeAutoSyncTriggerKind(entry.triggerKind),
    attempts,
  };

  // 1. 同步成功
  if (itemState?.status === 'success') {
    try {
      await updateAutoSyncRun(entry.runId, {
        status: AUTO_SYNC_RUN_STATUSES.success,
        attempts,
        batchId,
        downstreamTargetId,
        errorCode: '',
        lastError: '',
        finishedAt: nowIso(),
      });
      publishDeployEvent({ domains: ['pipelines', 'records'] });
      await appendSitLog(entry.sourceRecordId, 'success', `自动同步 ${envLabel} 成功（${batchId}）`);
      await notifyAutoSyncEvent({ ...baseEvent, status: AUTO_SYNC_RUN_STATUSES.success, message: '自动同步成功' });
    } finally {
      releaseChain(entry);
    }
    return;
  }

  // 2. 人工停止（或 AbortError/ERR_CANCELED 取消）：标为 failed(stopped)，不重试
  if (itemState?.status === 'stopped' || error?.name === 'AbortError' || errorCode === 'ERR_CANCELED') {
    try {
      await updateAutoSyncRun(entry.runId, {
        status: AUTO_SYNC_RUN_STATUSES.failed,
        attempts,
        batchId,
        downstreamTargetId,
        errorCode: 'stopped',
        lastError: '任务已停止',
        finishedAt: nowIso(),
      });
      publishDeployEvent({ domains: ['pipelines', 'records'] });
      await appendSitLog(entry.sourceRecordId, 'warn', `自动同步 ${envLabel} 失败：任务已停止`);
      await notifyAutoSyncEvent({
        ...baseEvent,
        status: AUTO_SYNC_RUN_STATUSES.failed,
        errorCode: 'stopped',
        message: '任务已停止',
      });
    } finally {
      releaseChain(entry);
    }
    return;
  }

  // 3. 源版本已漂移（409 SOURCE_VERSION_CHANGED）：标为 superseded，不重试
  if (errorCode === 'SOURCE_VERSION_CHANGED') {
    const msg = errorMessage || '源环境线上版本已变更';
    try {
      await updateAutoSyncRun(entry.runId, {
        status: AUTO_SYNC_RUN_STATUSES.superseded,
        attempts,
        batchId,
        downstreamTargetId,
        errorCode: 'SOURCE_VERSION_CHANGED',
        lastError: msg,
        finishedAt: nowIso(),
      });
      publishDeployEvent({ domains: ['pipelines', 'records'] });
      await appendSitLog(entry.sourceRecordId, 'info', `自动同步 ${envLabel} 已被新版本取代：${msg}`);
      await notifyAutoSyncEvent({
        ...baseEvent,
        status: AUTO_SYNC_RUN_STATUSES.superseded,
        errorCode: 'SOURCE_VERSION_CHANGED',
        message: msg,
      });
    } finally {
      releaseChain(entry);
    }
    return;
  }

  // 4. 清理范围门禁拦截：标为 needs_confirmation，严禁自动重试或自动确认
  if (isCleanupGateError(error, errorCode)) {
    const code = errorCode || 'cleanup_gate_blocked';
    const msg = errorMessage || '需要人工确认清理范围后手动同步';
    try {
      await updateAutoSyncRun(entry.runId, {
        status: AUTO_SYNC_RUN_STATUSES.needsConfirmation,
        attempts,
        batchId,
        downstreamTargetId,
        errorCode: code,
        lastError: msg,
        finishedAt: nowIso(),
      });
      publishDeployEvent({ domains: ['pipelines', 'records'] });
      await appendSitLog(entry.sourceRecordId, 'warn', `自动同步 ${envLabel} 需人工确认：${msg}`);
      await notifyAutoSyncEvent({
        ...baseEvent,
        status: AUTO_SYNC_RUN_STATUSES.needsConfirmation,
        errorCode: code,
        message: msg,
      });
    } finally {
      releaseChain(entry);
    }
    return;
  }

  // 5a. 下游目标租约占用（target_locked）：不计入常规 3 次失败上限，按指数退避等待最长 30 分钟；
  // 若超过上限仍未释放，收口为可由下次重启对账恢复的 interrupted(target_locked_timeout)，避免误落永久 failed
  if (errorCode === 'target_locked') {
    const maxLeaseWaitMs = getAutoSyncMaxLeaseWaitMs();
    const elapsedMs = Number(entry.leaseWaitElapsedMs || 0);
    const nextLeaseWaitAttempt = Number(entry.leaseWaitAttempts || 0) + 1;
    const msg = errorMessage || '下游部署目标当前持有未过期租约，其他进程或设备正在执行任务';

    if (elapsedMs < maxLeaseWaitMs) {
      const rawDelayMs = computeAutoSyncRetryDelayMs(nextLeaseWaitAttempt);
      const delayMs = Math.min(rawDelayMs, Math.max(1_000, maxLeaseWaitMs - elapsedMs));
      const delaySec = Math.round(delayMs / 1000);

      await updateAutoSyncRun(entry.runId, {
        status: AUTO_SYNC_RUN_STATUSES.retryWait,
        attempts,
        batchId,
        downstreamTargetId,
        errorCode: 'target_locked',
        lastError: msg,
      });
      publishDeployEvent({ domains: ['pipelines', 'records'] });
      await appendSitLog(
        entry.sourceRecordId,
        'warn',
        `自动同步 ${envLabel} 遇下游租约占用（${msg}），将在 ${delaySec} 秒后第 ${nextLeaseWaitAttempt} 次等待重试`
      );
      await notifyAutoSyncEvent({
        ...baseEvent,
        status: AUTO_SYNC_RUN_STATUSES.retryWait,
        errorCode: 'target_locked',
        delayMs,
        retryIndex: nextLeaseWaitAttempt,
        message: `将在 ${delaySec} 秒后第 ${nextLeaseWaitAttempt} 次等待重试：${msg}`,
      });

      scheduleRetryTimer(
        entry,
        {
          ...entry,
          downstreamTargetId,
          leaseWaitAttempts: nextLeaseWaitAttempt,
          leaseWaitElapsedMs: elapsedMs + delayMs,
        },
        delayMs
      );
      return;
    }

    const timeoutMsg = `等待下游目标租约超时（超过 ${Math.round(maxLeaseWaitMs / 60_000) || 1} 分钟），已暂缓自动同步，下次重启对账或手动同步可恢复`;
    try {
      await updateAutoSyncRun(entry.runId, {
        status: AUTO_SYNC_RUN_STATUSES.interrupted,
        priorStatus: AUTO_SYNC_RUN_STATUSES.retryWait,
        attempts,
        batchId,
        downstreamTargetId,
        errorCode: 'target_locked_timeout',
        lastError: timeoutMsg,
        finishedAt: nowIso(),
      });
      publishDeployEvent({ domains: ['pipelines', 'records'] });
      await appendSitLog(entry.sourceRecordId, 'warn', `自动同步 ${envLabel} 已暂缓：${timeoutMsg}`);
      await notifyAutoSyncEvent({
        ...baseEvent,
        status: AUTO_SYNC_RUN_STATUSES.interrupted,
        errorCode: 'target_locked_timeout',
        message: timeoutMsg,
      });
    } finally {
      releaseChain(entry);
    }
    return;
  }

  // 5b. 常规可重试瞬态异常（目标忙 / 队列满 / SSH 连接错误）且未超出最大重试次数
  const maxRetries = getAutoSyncMaxRetries();
  const transientRetryCount = Number(entry.transientRetryCount || 0);
  if (isRetryableAutoSyncError(error, errorCode) && transientRetryCount < maxRetries) {
    const retryIndex = transientRetryCount + 1;
    const delayMs = computeAutoSyncRetryDelayMs(retryIndex);
    const delaySec = Math.round(delayMs / 1000);
    const code = errorCode || (error?.name === 'SshConnectionError' ? 'ssh_error' : 'transient_error');
    const msg = errorMessage || code;

    await updateAutoSyncRun(entry.runId, {
      status: AUTO_SYNC_RUN_STATUSES.retryWait,
      attempts,
      batchId,
      downstreamTargetId,
      errorCode: code,
      lastError: msg,
    });
    publishDeployEvent({ domains: ['pipelines', 'records'] });
    await appendSitLog(
      entry.sourceRecordId,
      'warn',
      `自动同步 ${envLabel} 遇临时异常（${msg}），将在 ${delaySec} 秒后第 ${retryIndex} 次重试`
    );
    await notifyAutoSyncEvent({
      ...baseEvent,
      status: AUTO_SYNC_RUN_STATUSES.retryWait,
      errorCode: code,
      delayMs,
      retryIndex,
      message: `将在 ${delaySec} 秒后第 ${retryIndex} 次重试：${msg}`,
    });

    scheduleRetryTimer(
      entry,
      {
        ...entry,
        downstreamTargetId,
        transientRetryCount: retryIndex,
      },
      delayMs
    );
    return;
  }

  // 6. 不可重试错误或已达最大重试次数：终态 failed
  const finalCode = errorCode || 'sync_failed';
  const finalMsg = errorMessage || '自动同步失败';
  try {
    await updateAutoSyncRun(entry.runId, {
      status: AUTO_SYNC_RUN_STATUSES.failed,
      attempts,
      batchId,
      downstreamTargetId,
      errorCode: finalCode,
      lastError: finalMsg,
      finishedAt: nowIso(),
    });
    publishDeployEvent({ domains: ['pipelines', 'records'] });
    await appendSitLog(entry.sourceRecordId, 'warn', `自动同步 ${envLabel} 失败：${finalMsg}`);
    await notifyAutoSyncEvent({
      ...baseEvent,
      status: AUTO_SYNC_RUN_STATUSES.failed,
      errorCode: finalCode,
      message: finalMsg,
    });
  } finally {
    releaseChain(entry);
  }
}

/**
 * 退避定时器到期后执行单次重试：重试前重新核对源当前版本并原子认领 retry_wait → running。
 * @param {Object} previousEntry - 上一次尝试的条目上下文
 */
async function executeRetryAttempt(previousEntry) {
  if (!isAutoSyncGloballyEnabled()) {
    try {
      await updateAutoSyncRun(previousEntry.runId, {
        status: AUTO_SYNC_RUN_STATUSES.failed,
        errorCode: 'auto_sync_disabled',
        lastError: '全局自动同步开关已关闭，停止重试',
        finishedAt: nowIso(),
      });
      publishDeployEvent({ domains: ['pipelines'] });
    } finally {
      releaseChain(previousEntry);
    }
    return;
  }

  const db = await getDeployDb();
  const versionsMap = getCurrentVersionsByTarget(db, [previousEntry.sourceTargetId]);
  const currentVersion = versionsMap.get(previousEntry.sourceTargetId) || null;
  if (Number(currentVersion?.recordId || 0) !== Number(previousEntry.sourceRecordId)) {
    const msg = '源环境当前线上版本已变更，停止旧版本重试';
    try {
      await updateAutoSyncRun(previousEntry.runId, {
        status: AUTO_SYNC_RUN_STATUSES.superseded,
        errorCode: 'SOURCE_VERSION_CHANGED',
        lastError: msg,
        finishedAt: nowIso(),
      });
      publishDeployEvent({ domains: ['pipelines'] });
      await appendSitLog(
        previousEntry.sourceRecordId,
        'info',
        `自动同步 ${previousEntry.toStage.envLabel} 已被新版本取代：${msg}`
      );
      await notifyAutoSyncEvent({
        pipelineId: previousEntry.pipelineId,
        pipelineName: previousEntry.pipelineName,
        fromEnvLabel: previousEntry.fromStage.envLabel,
        toEnvLabel: previousEntry.toStage.envLabel,
        toStageId: previousEntry.toStage.id,
        sourceTargetId: previousEntry.sourceTargetId,
        sourceRecordId: previousEntry.sourceRecordId,
        downstreamTargetId: previousEntry.downstreamTargetId,
        runId: previousEntry.runId,
        status: AUTO_SYNC_RUN_STATUSES.superseded,
        triggerKind: normalizeAutoSyncTriggerKind(previousEntry.triggerKind),
        attempts: previousEntry.attemptNumber,
        errorCode: 'SOURCE_VERSION_CHANGED',
        message: msg,
      });
    } finally {
      releaseChain(previousEntry);
    }
    return;
  }

  // claimRetryWaitAutoSyncRun 仅执行条件更新 WHERE status = 'retry_wait'：
  // 若认领失败且当前行是被其他进程启动收口为可恢复的 interrupted，原子执行 interrupted → running 恢复重试；
  // 其他状态或不可恢复错误码则本路径未写入 running，直接释放链锁即可。
  const { claimed, run } = await claimRetryWaitAutoSyncRun(previousEntry.runId);
  if (!claimed) {
    const currentErrorCode = String(run?.errorCode || '').trim();
    const canRecoverInterrupted =
      run?.status === AUTO_SYNC_RUN_STATUSES.interrupted && RECLAIMABLE_INTERRUPTED_ERROR_CODES.has(currentErrorCode);
    if (canRecoverInterrupted) {
      const { claimed: recoveredClaimed, run: recoveredRun } = await claimInterruptedAutoSyncRunForRetry(
        previousEntry.runId
      );
      if (recoveredClaimed && recoveredRun) {
        console.info(
          `[deploy-auto-sync] 自动同步记录被其他进程启动收口为已中断，本进程内存任务仍有效，已恢复执行 (runId=${recoveredRun.id}, retryAttempt=${previousEntry.attemptNumber + 1}, prevErrorCode=${currentErrorCode || 'empty'})`
        );
        publishDeployEvent({ domains: ['pipelines'] });
      } else {
        console.info(
          `[deploy-auto-sync] 重试中断恢复认领跳过 (runId=${previousEntry.runId}, currentStatus=${recoveredRun?.status || 'missing'})，释放本地链锁`
        );
        releaseChain(previousEntry);
        return;
      }
    } else {
      console.info(
        `[deploy-auto-sync] 重试认领跳过 (runId=${previousEntry.runId}, currentStatus=${run?.status || 'missing'}, errorCode=${currentErrorCode || 'empty'})，释放本地链锁`
      );
      releaseChain(previousEntry);
      return;
    }
  }

  const nextEntry = {
    ...previousEntry,
    attemptNumber: previousEntry.attemptNumber + 1,
    triggerLogWritten: false,
  };
  await dispatchAutoSyncBatch([nextEntry]);
}

/**
 * 构建启动对账重新排队的中文说明（区分重启前原状态 pending / retry_wait / running 或无历史记录）。
 * @param {{ fromEnvLabel: string, toEnvLabel: string, priorStatus?: string }} params - 文案参数
 * @returns {string} 日志文本
 */
function buildReconcileEnqueueLog({ fromEnvLabel, toEnvLabel, priorStatus = '' }) {
  if (priorStatus === AUTO_SYNC_RUN_STATUSES.pending) {
    return `服务重启后对账：${toEnvLabel} 落后于 ${fromEnvLabel} 当前版本，重启前待执行的自动同步已重新排队自动同步`;
  }
  if (priorStatus === AUTO_SYNC_RUN_STATUSES.retryWait) {
    return `服务重启后对账：${toEnvLabel} 落后于 ${fromEnvLabel} 当前版本，重启前重试等待的自动同步已恢复并重新排队自动同步`;
  }
  if (priorStatus === AUTO_SYNC_RUN_STATUSES.running) {
    return `服务重启后对账：${toEnvLabel} 落后于 ${fromEnvLabel} 当前版本，上次运行中的自动同步因重启中断，已重新排队自动同步`;
  }
  return `服务重启后对账：${toEnvLabel} 落后于 ${fromEnvLabel} 当前版本，已重新排队自动同步`;
}

/**
 * 安排对单个应用在下游活跃租约/任务到期后重新走完整对账判定（用于多实例 prior_status='running' 防并发双发）。
 * @param {{ teamId: string, teamCtx: Object, pipelineId: number, toStageId: number, sourceTargetId: number, expiresAt: string, deferredAttempt: number }} params - 延后参数
 */
function scheduleDeferredRunningRecheck({
  teamId,
  teamCtx,
  pipelineId,
  toStageId,
  sourceTargetId,
  expiresAt,
  deferredAttempt,
}) {
  const key = `${teamId}:${pipelineId}:${toStageId}:${sourceTargetId}`;
  const prevTimer = deferredReconcileTimers.get(key);
  if (prevTimer) {
    runtime.clearTimeout(prevTimer);
    deferredReconcileTimers.delete(key);
  }
  const delayMs = computeDelayUntilExpiryMs(expiresAt, {
    minMs: 1_000,
    maxMs: 5 * 60_000,
    fallbackMs: 30_000,
  });
  const timer = runtime.setTimeout(() => {
    deferredReconcileTimers.delete(key);
    trackInFlight(
      runRequestContext(teamCtx, async () => {
        if (!isAutoSyncGloballyEnabled() || !isAutoSyncReconcileEnabled()) return;
        if (typeof configuredScheduleTargetTask !== 'function') return;
        const pipeline = await getPipeline(pipelineId);
        if (!pipeline || !pipeline.enabled) return;
        const toStageIdx = (pipeline.stages || []).findIndex((st) => Number(st.id) === Number(toStageId));
        const fromStage = toStageIdx > 0 ? pipeline.stages[toStageIdx - 1] : null;
        const toStage = toStageIdx > 0 ? pipeline.stages[toStageIdx] : null;
        if (!fromStage || !toStage) return;
        const allTargets = await listTargets({ projectType: 'frontend' });
        const stageApps = discoverStageApps({
          stage: fromStage,
          toStageId: toStage.id,
          allTargets,
          overrides: pipeline.overrides,
        });
        const sourceApp = stageApps.find((app) => Number(app.target.id) === Number(sourceTargetId));
        if (!sourceApp) return;
        const db = await getDeployDb();
        const miniSummary = {
          reconciledCount: 0,
          deferredCount: 0,
          skippedCount: 0,
          skipReasons: {},
          reconciledItems: [],
        };
        await reconcileSingleAppTarget({
          teamId,
          teamCtx,
          pipeline,
          fromStage,
          toStage,
          sourceApp,
          db,
          summary: miniSummary,
          deferredAttempt: deferredAttempt + 1,
        });
      }).catch((err) => {
        console.warn(
          `[deploy-auto-sync] 延后重评估单应用异常 (pipeline=${pipelineId}, toStage=${toStageId}, sourceTarget=${sourceTargetId}):`,
          err?.message || err
        );
      })
    );
  }, delayMs);
  deferredReconcileTimers.set(key, timer);
}

/**
 * 对单条流转边上的单个应用执行启动对账判定与补同步入队（供全量启动对账与多实例延后重评估复用）。
 * @param {Object} params - 判定参数
 */
async function reconcileSingleAppTarget({
  teamId,
  teamCtx,
  pipeline,
  fromStage,
  toStage,
  sourceApp,
  db,
  summary,
  deferredAttempt = 0,
}) {
  const recordSkip = (reason) => {
    summary.skippedCount += 1;
    summary.skipReasons[reason] = (summary.skipReasons[reason] || 0) + 1;
  };

  const sourceTarget = sourceApp.target;
  const sourceTargetId = Number(sourceTarget.id);

  try {
    const override =
      (pipeline.overrides || []).find(
        (ov) => Number(ov.sourceTargetId) === sourceTargetId && Number(ov.toStageId) === Number(toStage.id)
      ) || null;
    if (override?.excluded) {
      recordSkip('excluded');
      return;
    }

    const autoSyncEnabled = resolveEffectiveAutoSync(toStage.autoSync, override?.autoSync);
    if (!autoSyncEnabled) {
      recordSkip('auto_sync_disabled');
      return;
    }

    const effectiveSyncMode = normalizePromotionSyncMode(
      override?.syncMode || toStage.syncMode,
      PROMOTION_SYNC_MODES.artifactSync
    );
    if (effectiveSyncMode === PROMOTION_SYNC_MODES.rebuildCommit) {
      recordSkip('rebuild_commit');
      return;
    }

    // 取源环境当前线上版本（与现有逻辑一致：getCurrentVersionsByTarget）
    const versionsMap = getCurrentVersionsByTarget(db, [sourceTargetId]);
    const currentVersion = versionsMap.get(sourceTargetId) || null;
    const currentRecord = currentVersion?.recordId ? await getRecord(currentVersion.recordId) : null;
    if (!currentRecord) {
      recordSkip('source_not_deployed');
      return;
    }
    if (!isEligibleDeployRecord(currentRecord)) {
      recordSkip('source_not_eligible');
      // 仅当该链路存在被重启打断的 interrupted 自动同步记录时才写 SIT 跳过日志，避免普通回滚/晋级场景日志噪音
      const hadInterrupted = await hasInterruptedAutoSyncRunForChainTarget({
        pipelineId: pipeline.id,
        toStageId: toStage.id,
        sourceTargetId,
      });
      if (hadInterrupted) {
        await appendSitLog(
          currentRecord.id,
          'info',
          `服务重启后对账：${fromStage.envLabel} 当前线上版本非普通有效发布（action=${currentRecord.action || '未知'}，release_state=${currentRecord.releaseState || '空'}），不自动补同步到 ${toStage.envLabel}`,
          { dedupeLast: true }
        );
      }
      return;
    }

    // 解析下游映射并比较源/下游 commitSha
    let promoCtx = null;
    try {
      promoCtx = await resolvePromotionContext(pipeline.id, {
        sourceTargetId,
        toStageId: toStage.id,
      });
    } catch (resolveErr) {
      recordSkip('mapping_unresolved');
      console.warn(
        `[deploy-auto-sync] 启动对账跳过 (pipeline=${pipeline.id}, toStage=${toStage.id}, sourceTarget=${sourceTargetId}): 下游映射异常 - ${resolveErr?.message || resolveErr}`
      );
      await appendSitLog(
        currentRecord.id,
        'warn',
        `服务重启后对账：${toStage.envLabel} 下游目标映射异常（${resolveErr?.message || '无法解析'}），不自动补同步`,
        { dedupeLast: true }
      );
      return;
    }

    const sourceSha = String(promoCtx.sourceVersion?.commitSha || '').trim().toLowerCase();
    const downstreamSha = String(promoCtx.downstreamVersion?.commitSha || '').trim().toLowerCase();
    if (!sourceSha) {
      recordSkip('source_missing_commit');
      return;
    }

    // 读取当前源记录在该链路上的最近一次 run 状态（同时用于 already_aligned 日志去噪与状态判定）
    const existingRun = await getAutoSyncRunByKey({
      pipelineId: pipeline.id,
      toStageId: toStage.id,
      sourceTargetId,
      sourceRecordId: currentRecord.id,
    });

    if (downstreamSha && sourceSha === downstreamSha) {
      recordSkip('already_aligned');
      // 仅当该源记录存在被重启打断的 interrupted 行时写对齐说明，纯对齐应用保持静默避免日志噪音
      if (existingRun?.status === AUTO_SYNC_RUN_STATUSES.interrupted) {
        await appendSitLog(
          currentRecord.id,
          'info',
          `服务重启后对账：${toStage.envLabel} 已对齐当前版本（${sourceSha.slice(0, 8)}），无需补同步`,
          { dedupeLast: true }
        );
      }
      return;
    }

    // 下游落后（commit 不同或下游从未部署）：核验当前源记录在该链路上的最近一次 run 状态
    const triggerOperator = String(currentRecord.operator || '').trim() || '未知';
    let claimedRun = null;
    let priorStatus = '';

    if (existingRun) {
      if (existingRun.status === AUTO_SYNC_RUN_STATUSES.needsConfirmation) {
        recordSkip('needs_confirmation');
        await appendSitLog(
          currentRecord.id,
          'info',
          '服务重启后对账：上次自动同步需人工确认，不自动补同步',
          { dedupeLast: true }
        );
        return;
      }
      if (existingRun.status === AUTO_SYNC_RUN_STATUSES.failed) {
        if (existingRun.errorCode === 'stopped') {
          recordSkip('last_run_stopped');
          await appendSitLog(
            currentRecord.id,
            'info',
            '服务重启后对账：上次自动同步已被人工停止，不自动补同步',
            { dedupeLast: true }
          );
        } else {
          recordSkip('last_run_failed');
          await appendSitLog(
            currentRecord.id,
            'info',
            `服务重启后对账：上次自动同步失败（${existingRun.lastError || existingRun.errorCode || '请人工处理'}），保留人工处理，不自动补同步`,
            { dedupeLast: true }
          );
        }
        return;
      }
      if (existingRun.status === AUTO_SYNC_RUN_STATUSES.success) {
        recordSkip('last_run_success_downstream_behind');
        console.warn(
          `[deploy-auto-sync] 启动对账保守跳过 (pipeline=${pipeline.id}, toStage=${toStage.id}, sourceTarget=${sourceTargetId}, record=#${currentRecord.id}): 上次自动同步已成功但下游当前落后（可能已手动回滚）`
        );
        await appendSitLog(
          currentRecord.id,
          'warn',
          `服务重启后对账：该版本此前已自动同步成功，但 ${toStage.envLabel} 当前版本与源不一致（可能已手动回滚），为避免误覆盖不自动补同步`,
          { dedupeLast: true }
        );
        return;
      }
      if (existingRun.status === AUTO_SYNC_RUN_STATUSES.skipped) {
        const isAlreadyAligned = existingRun.errorCode === 'already_aligned';
        recordSkip(isAlreadyAligned ? 'last_run_skipped_already_aligned' : 'last_run_skipped');
        await appendSitLog(
          currentRecord.id,
          'info',
          isAlreadyAligned
            ? `服务重启后对账：该版本此前已判定与 ${toStage.envLabel} 对齐并跳过，为避免误覆盖不自动补同步`
            : `服务重启后对账：该版本此前已跳过自动同步（${existingRun.lastError || existingRun.errorCode || '已跳过'}），不自动补同步`,
          { dedupeLast: true }
        );
        return;
      }
      if (
        existingRun.status === AUTO_SYNC_RUN_STATUSES.pending ||
        existingRun.status === AUTO_SYNC_RUN_STATUSES.running ||
        existingRun.status === AUTO_SYNC_RUN_STATUSES.retryWait
      ) {
        recordSkip('already_active');
        return;
      }
      if (existingRun.status === AUTO_SYNC_RUN_STATUSES.interrupted) {
        if (!RECLAIMABLE_INTERRUPTED_ERROR_CODES.has(String(existingRun.errorCode || ''))) {
          recordSkip('interrupted_non_restart');
          return;
        }
        priorStatus = String(existingRun.priorStatus || '');

        // 多实例安全防护：对原状态为 running（或旧库无法判断原状态）的中断行，重新入队前探测下游是否存在活跃租约或心跳新鲜任务；
        // 若存在，说明另一存活实例可能仍在执行，暂不认领，待租约/任务到期后重新走完整对账判定（若已对齐则跳过）。
        if (priorStatus === AUTO_SYNC_RUN_STATUSES.running || priorStatus === '') {
          const downstreamId = Number(promoCtx.mapping?.downstreamTarget?.id || existingRun.downstreamTargetId || 0);
          if (downstreamId) {
            const activity = await inspectDownstreamTargetActivity(downstreamId, { nowMs: runtime.now() });
            if (activity.active) {
              summary.deferredCount = Number(summary.deferredCount || 0) + 1;
              recordSkip('downstream_active_deferred');
              await appendSitLog(
                currentRecord.id,
                'info',
                `服务重启后对账：${toStage.envLabel} 下游目标当前存在活跃${activity.reason === 'target_lease' ? '租约' : '发布任务'}（可能由另一实例执行中），暂缓补同步并在结束后重新评估`,
                { dedupeLast: true }
              );
              if (deferredAttempt < DEFAULT_MAX_DEFERRED_RUNNING_RECHECKS) {
                scheduleDeferredRunningRecheck({
                  teamId,
                  teamCtx,
                  pipelineId: pipeline.id,
                  toStageId: toStage.id,
                  sourceTargetId,
                  expiresAt: activity.expiresAt,
                  deferredAttempt,
                });
              }
              return;
            }
          }
        }

        const { reclaimed, run } = await reclaimAutoSyncRunForReconcile(existingRun.id, {
          allowedStatuses: [AUTO_SYNC_RUN_STATUSES.interrupted],
          requireServiceRestarted: true,
          triggerOperator,
        });
        if (!reclaimed || !run) {
          recordSkip('already_claimed');
          return;
        }
        claimedRun = run;
      } else if (existingRun.status === AUTO_SYNC_RUN_STATUSES.superseded) {
        // 仅当 superseded 行的 source_record_id 正是源环境当前线上版本且下游仍落后时才允许恢复（例如更新版本失败未生效，线上回退/仍停留在当前版本）
        priorStatus = AUTO_SYNC_RUN_STATUSES.superseded;
        const { reclaimed, run } = await reclaimAutoSyncRunForReconcile(existingRun.id, {
          allowedStatuses: [AUTO_SYNC_RUN_STATUSES.superseded],
          triggerOperator,
        });
        if (!reclaimed || !run) {
          recordSkip('already_claimed');
          return;
        }
        claimedRun = run;
      } else {
        recordSkip('unknown_run_status');
        return;
      }
    } else {
      const { inserted, run } = await insertAutoSyncRunIfAbsent({
        pipelineId: pipeline.id,
        toStageId: toStage.id,
        sourceTargetId,
        sourceRecordId: currentRecord.id,
        downstreamTargetId: promoCtx.mapping?.downstreamTarget?.id || null,
        status: AUTO_SYNC_RUN_STATUSES.pending,
        triggerKind: AUTO_SYNC_TRIGGER_KINDS.reconcile,
        attempts: 0,
        triggerOperator,
      });
      if (!inserted || !run) {
        recordSkip('already_claimed');
        return;
      }
      claimedRun = run;
    }

    // 取代同链路上其他源记录可能残留的 pending 行
    const { supersededRunIds } = await supersedeOlderPendingAutoSyncRuns({
      pipelineId: pipeline.id,
      toStageId: toStage.id,
      sourceTargetId,
      keepSourceRecordId: currentRecord.id,
      reason: '服务重启后对账检测到更新版本，旧版本待执行任务已取代',
      finishedAt: nowIso(),
    });
    for (const oldRunId of supersededRunIds) {
      releaseReconcileSlot(oldRunId);
    }

    await appendSitLog(
      currentRecord.id,
      'info',
      buildReconcileEnqueueLog({
        fromEnvLabel: fromStage.envLabel,
        toEnvLabel: toStage.envLabel,
        priorStatus,
      })
    );
    publishDeployEvent({ domains: ['pipelines'] });

    enqueueReconcileEvent({
      teamId,
      requestContext: teamCtx,
      pipelineId: pipeline.id,
      pipelineName: pipeline.name,
      fromStage,
      toStage,
      sourceTargetId,
      triggerRecordId: currentRecord.id,
      triggerOperator,
      runId: claimedRun.id,
      triggerKind: AUTO_SYNC_TRIGGER_KINDS.reconcile,
    });

    summary.reconciledCount += 1;
    summary.reconciledItems.push({
      pipelineId: pipeline.id,
      toStageId: toStage.id,
      sourceTargetId,
      sourceRecordId: currentRecord.id,
      runId: claimedRun.id,
      priorStatus,
    });
  } catch (appErr) {
    recordSkip('internal_error');
    console.warn(
      `[deploy-auto-sync] 启动对账处理应用异常 (pipeline=${pipeline.id}, toStage=${toStage.id}, sourceTarget=${sourceTargetId}):`,
      appErr?.message || appErr
    );
  }
}

/**
 * 服务启动后自动对账补同步：
 * 在数据库迁移、启动中断收口（reconcileInterruptedDeployExecutions）及 configureAutoSync 完成后异步执行。
 * 扫描全部启用的编排链路与相邻流转边，核验开关、同步模式、源版本有效性、下游对齐状态及最近一次 run 状态；
 * 若跨进程对账租约暂被占用（如上一实例在对账期间崩溃残留未过期租约），按租约到期时间自动延迟重试（最多 3 次）；
 * 符合补同步条件的条目经原子认领后按并发上限通过标准去抖/链槽/调度链路补齐，任何异常只记日志绝不阻断服务启动。
 * @param {{ teamId?: string, _leaseRetryAttempt?: number }} [options={}] - 可选限定团队 ID（缺省扫描库内所有启用编排所属团队）
 * @returns {Promise<{
 *   skipped: boolean,
 *   skipReason: string,
 *   retryScheduled: boolean,
 *   retryDelayMs: number,
 *   checkedPipelines: number,
 *   checkedTransitions: number,
 *   checkedApps: number,
 *   reconciledCount: number,
 *   deferredCount: number,
 *   skippedCount: number,
 *   skipReasons: Record<string, number>,
 *   reconciledItems: Array<Object>,
 * }>} 对账汇总结果
 */
export async function reconcileAutoSyncOnStartup(options = {}) {
  const summary = {
    skipped: false,
    skipReason: '',
    retryScheduled: false,
    retryDelayMs: 0,
    checkedPipelines: 0,
    checkedTransitions: 0,
    checkedApps: 0,
    reconciledCount: 0,
    deferredCount: 0,
    skippedCount: 0,
    skipReasons: {},
    reconciledItems: [],
  };

  try {
    if (!isAutoSyncGloballyEnabled()) {
      summary.skipped = true;
      summary.skipReason = 'global_disabled';
      console.info('[deploy-auto-sync] 启动对账已跳过：全局开关 YUYAN_AUTO_SYNC_ENABLED 已关闭');
      return summary;
    }

    if (!isAutoSyncReconcileEnabled()) {
      summary.skipped = true;
      summary.skipReason = 'reconcile_disabled';
      console.info('[deploy-auto-sync] 启动对账已跳过：YUYAN_AUTO_SYNC_RECONCILE_ENABLED 已关闭，保持中断状态不自动恢复');
      return summary;
    }

    if (typeof configuredScheduleTargetTask !== 'function') {
      summary.skipped = true;
      summary.skipReason = 'scheduler_not_configured';
      console.warn('[deploy-auto-sync] 启动对账已跳过：尚未调用 configureAutoSync 注入任务调度器');
      return summary;
    }

    const leaseRetryAttempt = Math.max(0, Number(options._leaseRetryAttempt || 0));
    const lease = await acquireAutoSyncReconcileLease({
      lockKey: options.teamId ? `team:${options.teamId}` : 'global',
      ttlMs: DEFAULT_RECONCILE_LEASE_TTL_MS,
      nowMs: runtime.now(),
    });
    if (!lease.acquired) {
      summary.skipped = true;
      summary.skipReason = 'reconcile_lease_held';
      if (leaseRetryAttempt < DEFAULT_MAX_RECONCILE_LEASE_RETRIES) {
        const delayMs = computeDelayUntilExpiryMs(lease.expiresAt, {
          minMs: 1_000,
          maxMs: DEFAULT_RECONCILE_LEASE_TTL_MS + 5_000,
          fallbackMs: 5_000,
        });
        const callerCtx = getRequestContext();
        if (reconcileLeaseRetryTimer) {
          runtime.clearTimeout(reconcileLeaseRetryTimer);
          reconcileLeaseRetryTimer = null;
        }
        reconcileLeaseRetryTimer = runtime.setTimeout(() => {
          reconcileLeaseRetryTimer = null;
          trackInFlight(
            runRequestContext(callerCtx, () =>
              reconcileAutoSyncOnStartup({
                ...options,
                _leaseRetryAttempt: leaseRetryAttempt + 1,
              })
            ).catch((err) => {
              console.warn('[deploy-auto-sync] 延迟重试启动对账异常:', err?.message || err);
            })
          );
        }, delayMs);
        summary.retryScheduled = true;
        summary.retryDelayMs = delayMs;
        console.info(
          `[deploy-auto-sync] 启动对账租约被占用（expiresAt=${lease.expiresAt || '未知'}），将在 ${Math.round(delayMs / 1000)} 秒后第 ${leaseRetryAttempt + 1} 次延迟重试`
        );
      } else {
        console.warn(
          `[deploy-auto-sync] 启动对账租约持续被占用，已达最大延迟重试次数（${DEFAULT_MAX_RECONCILE_LEASE_RETRIES} 次），放弃本次重试`
        );
      }
      return summary;
    }

    try {
      console.info('[deploy-auto-sync] 开始执行服务重启后自动同步对账...');
      const teamIds = options.teamId
        ? [String(options.teamId)]
        : await listEnabledPipelineTeamIds();
      const baseCtx = getRequestContext();

      for (const teamId of teamIds) {
        const teamCtx = {
          ...baseCtx,
          teamId,
          role: baseCtx?.legacy ? 'admin' : (baseCtx?.role || 'admin'),
        };

        await runRequestContext(teamCtx, async () => {
          const pipelines = (await listPipelines()).filter(
            (item) => item.enabled && Array.isArray(item.stages) && item.stages.length >= 2
          );
          if (!pipelines.length) return;

          const allTargets = await listTargets({ projectType: 'frontend' });
          const db = await getDeployDb();

          for (const pipeline of pipelines) {
            summary.checkedPipelines += 1;

            for (let index = 0; index < pipeline.stages.length - 1; index += 1) {
              const fromStage = pipeline.stages[index];
              const toStage = pipeline.stages[index + 1];
              summary.checkedTransitions += 1;

              const stageApps = discoverStageApps({
                stage: fromStage,
                toStageId: toStage.id,
                allTargets,
                overrides: pipeline.overrides,
              });

              for (const sourceApp of stageApps) {
                summary.checkedApps += 1;
                await reconcileSingleAppTarget({
                  teamId,
                  teamCtx,
                  pipeline,
                  fromStage,
                  toStage,
                  sourceApp,
                  db,
                  summary,
                  deferredAttempt: 0,
                });
              }
            }
          }
        });
      }

      const reasonPairs = Object.entries(summary.skipReasons)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      console.info(
        `[deploy-auto-sync] 启动对账完成：检查链路 ${summary.checkedPipelines} 条，应用 ${summary.checkedApps} 个，补同步 ${summary.reconciledCount} 个，延后重评估 ${summary.deferredCount} 个，跳过 ${summary.skippedCount} 个${reasonPairs ? `（${reasonPairs}）` : ''}`
      );
      return summary;
    } finally {
      lease.release();
    }
  } catch (error) {
    console.warn('[deploy-auto-sync] 启动对账执行异常（不影响服务启动）:', error?.message || error);
    return summary;
  }
}

/**
 * 仅供测试环境观测进程内队列与并发槽位计数（验证零槽位泄漏）。
 * @returns {{ activeReconcileSlotsCount: number, reconcileQueueLength: number, activeChainCount: number, debounceGroupCount: number, deferredReconcileCount: number, hasLeaseRetryTimer: boolean }}
 */
export function __getAutoSyncStateForTests() {
  if (!isTestHookAllowed()) {
    throw new Error('Test hooks are strictly prohibited outside test execution environments');
  }
  return {
    activeReconcileSlotsCount: activeReconcileRunIds.size,
    reconcileQueueLength: reconcilePendingQueue.length,
    activeChainCount: activeChains.size,
    debounceGroupCount: debounceGroups.size,
    deferredReconcileCount: deferredReconcileTimers.size,
    hasLeaseRetryTimer: Boolean(reconcileLeaseRetryTimer),
  };
}

/**
 * 仅供测试环境注入自定义定时器与时钟。
 * @param {{ setTimeout?: Function, clearTimeout?: Function, now?: Function, onRunInserted?: Function }} [overrides={}] - 注入实现
 */
export function __setAutoSyncRuntimeForTests(overrides = {}) {
  if (!isTestHookAllowed()) {
    throw new Error('Test hooks are strictly prohibited outside test execution environments');
  }
  runtime = {
    setTimeout: typeof overrides.setTimeout === 'function'
      ? overrides.setTimeout
      : (fn, ms) => {
          const timer = globalThis.setTimeout(fn, ms);
          timer?.unref?.();
          return timer;
        },
    clearTimeout: typeof overrides.clearTimeout === 'function'
      ? overrides.clearTimeout
      : (timer) => globalThis.clearTimeout(timer),
    now: typeof overrides.now === 'function' ? overrides.now : () => Date.now(),
    onRunInserted: typeof overrides.onRunInserted === 'function' ? overrides.onRunInserted : null,
  };
}

/**
 * 仅供测试环境等待当前全部在途自动同步异步回调（不含未到期的定时器）执行完成。
 */
export async function __waitForAutoSyncIdleForTests() {
  if (!isTestHookAllowed()) {
    throw new Error('Test hooks are strictly prohibited outside test execution environments');
  }
  // 反复排空微任务与在途异步任务，确保链式回调全部落库
  for (let round = 0; round < 20; round += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    if (inFlightTasks.size === 0) break;
    await Promise.allSettled([...inFlightTasks]);
  }
}

/**
 * 仅供测试环境彻底清理去抖分组、重试定时器、并发锁、对账队列、延后定时器、监听注册与时钟注入。
 */
export function __resetAutoSyncForTests() {
  if (!isTestHookAllowed()) {
    throw new Error('Test hooks are strictly prohibited outside test execution environments');
  }
  for (const group of debounceGroups.values()) {
    if (group.timer) runtime.clearTimeout(group.timer);
  }
  debounceGroups.clear();

  for (const chain of activeChains.values()) {
    if (chain.retryTimer) runtime.clearTimeout(chain.retryTimer);
  }
  activeChains.clear();

  if (reconcileLeaseRetryTimer) {
    runtime.clearTimeout(reconcileLeaseRetryTimer);
    reconcileLeaseRetryTimer = null;
  }

  for (const timer of deferredReconcileTimers.values()) {
    runtime.clearTimeout(timer);
  }
  deferredReconcileTimers.clear();

  activeReconcileRunIds.clear();
  reconcilePendingQueue.length = 0;

  if (unregisterReleaseListener) {
    unregisterReleaseListener();
    unregisterReleaseListener = null;
  }
  configuredScheduleTargetTask = null;
  runtime = {
    setTimeout: (fn, ms) => {
      const timer = globalThis.setTimeout(fn, ms);
      timer?.unref?.();
      return timer;
    },
    clearTimeout: (timer) => globalThis.clearTimeout(timer),
    now: () => Date.now(),
    onRunInserted: null,
  };
}
