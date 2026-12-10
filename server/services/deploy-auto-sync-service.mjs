/**
 * 前端发布编排自动同步调度服务（SIT 发布生效 → 去抖合批 → 自动同步至 UAT 等下游阶段）。
 * @description 监听 deploy-release-hooks 发布生效事件，校验全局熔断、记录状态、链路流转边与应用级覆盖开关，
 * 以固定时间窗去抖并合并批量晋级，支持幂等去重、遇忙/SSH 瞬断指数退避重试、清理门禁识别与事件通知。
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
  AUTO_SYNC_RUN_STATUSES,
  insertAutoSyncRunIfAbsent,
  updateAutoSyncRun,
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

/** 由控制器注入的后台目标任务调度函数 */
let configuredScheduleTargetTask = null;
/** 已注册的发布生效监听注销函数（避免重复注册） */
let unregisterReleaseListener = null;

/** 去抖分组：key = `${teamId}:${pipelineId}:${toStageId}` */
const debounceGroups = new Map();
/** 进程内并发与重试链锁：key = `${teamId}:${pipelineId}:${toStageId}:${sourceTargetId}` */
const activeChains = new Map();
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
 * 读取自动同步全局熔断开关（默认开启；0/false/off/no 关闭）。
 * @returns {boolean} 是否开启
 */
export function isAutoSyncGloballyEnabled() {
  const raw = String(process.env.YUYAN_AUTO_SYNC_ENABLED ?? '').trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_FLAG_VALUES.has(raw);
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
 */
async function appendSitLog(recordId, level, message) {
  if (!recordId || !message) return;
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
 * @returns {string} 操作人文案
 */
function formatAutoSyncOperator(operators = []) {
  const unique = [...new Set(operators.map((op) => String(op || '').trim() || '未知'))];
  const joined = unique.length ? unique.join('、') : '未知';
  return `自动同步（触发人：${joined}）`;
}

/**
 * 构建写入下游 UAT 记录的自动同步来源说明。
 * @param {Object} params - 来源参数
 * @returns {string} 说明文本
 */
function buildAutoSyncNote({ pipelineName, fromEnvLabel, toEnvLabel, sourceRecordId, triggerOperator }) {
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
 * 判断错误是否为可自动重试的瞬态错误（目标忙、队列满或 SSH 连接错误）。
 * @param {any} error - 错误对象
 * @param {string} errorCode - 错误码
 * @returns {boolean} 是否可重试
 */
function isRetryableAutoSyncError(error, errorCode) {
  const code = String(errorCode || error?.code || '').trim();
  if (code === 'DEPLOY_TARGET_BUSY' || code === 'DEPLOY_QUEUE_FULL') return true;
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
 * 处理发布生效事件：校验熔断与记录状态、匹配所有启用编排的入边、进入固定窗口去抖队列。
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

    const pipelines = (await listPipelines()).filter(
      (item) => item.enabled && Array.isArray(item.stages) && item.stages.length >= 2
    );
    if (!pipelines.length) return;

    const allTargets = await listTargets({ projectType: 'frontend' });
    const sourceTarget = allTargets.find((item) => Number(item.id) === sourceTargetId);
    if (!sourceTarget || (sourceTarget.projectType || 'frontend') !== 'frontend') return;

    const teamId = getRequestTeamId();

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

        enqueueDebounceEvent({
          teamId,
          requestContext: ctx,
          pipelineId: pipeline.id,
          pipelineName: pipeline.name,
          fromStage,
          toStage,
          sourceTargetId,
          triggerRecordId: freshRecord.id,
          triggerOperator: String(freshRecord.operator || '').trim() || '未知',
        });
      }
    }
  });
}

/**
 * 将自动同步事件写入按 (teamId, pipelineId, toStageId) 分组的固定窗口去抖队列。
 * 窗口内新事件仅按 sourceTargetId 覆盖保留最新记录，绝不顺延定时器。
 * @param {Object} event - 入队事件
 */
function enqueueDebounceEvent(event) {
  const groupKey = `${event.teamId}:${event.pipelineId}:${event.toStage.id}`;
  const existing = debounceGroups.get(groupKey);
  if (existing) {
    existing.itemsBySourceTarget.set(event.sourceTargetId, {
      sourceTargetId: event.sourceTargetId,
      triggerRecordId: event.triggerRecordId,
      triggerOperator: event.triggerOperator,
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
 * 释放进程内并发链锁；若该链条运行期间有更新版本挂起等待复检，自动重新入队去抖。
 * @param {{ chainKey?: string, runId?: number, teamId?: string, requestContext?: Object, pipelineId?: number, pipelineName?: string, fromStage?: Object, toStage?: Object }} entry - 链条条目
 */
function releaseChain(entry) {
  if (!entry?.chainKey) return;
  const active = activeChains.get(entry.chainKey);
  if (!active) return;
  if (entry.runId && active.runId && Number(active.runId) !== Number(entry.runId)) {
    return;
  }
  if (active.retryTimer) {
    runtime.clearTimeout(active.retryTimer);
    active.retryTimer = null;
  }
  const pending = active.pendingRecheck || null;
  active.pendingRecheck = null;
  activeChains.delete(entry.chainKey);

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
    });
  }
}

/**
 * 进程内同链路同源目标并发链槽位判定：
 * - 无活跃链：直接放行；
 * - 旧版本处于 retry_wait 定时器等待：取消旧定时器、标为 superseded 并放行新版本；
 * - 旧版本处于 pending/running：在活跃链上登记 pendingRecheck（最新覆盖）并写 SIT 日志，完成后由 releaseChain 自动重新入队；
 * - 同版本重复触发：直接跳过。
 * @param {string} chainKey - 并发链键
 * @param {number} incomingSourceRecordId - 本次有效源记录 ID
 * @param {{ teamId: string, requestContext: Object, pipelineId: number, pipelineName: string, fromStage: Object, toStage: Object, sourceTargetId: number, triggerOperator: string }} incomingMeta - 新事件上下文
 * @returns {Promise<'free'|'busy'>} 链条当前是否可用
 */
async function prepareChainSlot(chainKey, incomingSourceRecordId, incomingMeta) {
  const active = activeChains.get(chainKey);
  if (!active) return 'free';
  if (active.retryTimer && Number(active.sourceRecordId) !== Number(incomingSourceRecordId)) {
    runtime.clearTimeout(active.retryTimer);
    active.retryTimer = null;
    active.pendingRecheck = null;
    activeChains.delete(chainKey);
    await updateAutoSyncRun(active.runId, {
      status: AUTO_SYNC_RUN_STATUSES.superseded,
      errorCode: 'SOURCE_VERSION_CHANGED',
      lastError: '已有新版本发布，旧版本重试已取消',
      finishedAt: nowIso(),
    }).catch(() => {});
    publishDeployEvent({ domains: ['pipelines'] });
    return 'free';
  }
  if (Number(active.sourceRecordId) !== Number(incomingSourceRecordId)) {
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
 * 去抖窗口到期后执行：逐项重读源线上最新记录、判定对齐与幂等落库，并合并发起单次批量晋级。
 * @param {Object} group - 去抖分组
 */
async function flushDebounceGroup(group) {
  if (!isAutoSyncGloballyEnabled()) return;
  if (typeof configuredScheduleTargetTask !== 'function') {
    console.warn('[deploy-auto-sync] 未配置任务调度器，跳过自动同步执行');
    return;
  }

  const pipeline = await getPipeline(group.pipelineId);
  if (!pipeline || !pipeline.enabled) return;

  const toStage = (pipeline.stages || []).find((st) => Number(st.id) === Number(group.toStage.id));
  const toStageIdx = (pipeline.stages || []).findIndex((st) => Number(st.id) === Number(group.toStage.id));
  const fromStage = toStageIdx > 0 ? pipeline.stages[toStageIdx - 1] : null;
  if (!fromStage || !toStage) return;

  const db = await getDeployDb();
  const dispatchEntries = [];

  for (const item of group.itemsBySourceTarget.values()) {
    let insertedRun = null;
    let acquiredChainEntry = null;
    try {
      const { sourceTargetId, triggerRecordId, triggerOperator } = item;

      // 1. 执行时重新读取源目标当前线上最新记录
      const versionsMap = getCurrentVersionsByTarget(db, [sourceTargetId]);
      const currentVersion = versionsMap.get(sourceTargetId) || null;
      const currentRecord = currentVersion?.recordId ? await getRecord(currentVersion.recordId) : null;
      if (!isEligibleDeployRecord(currentRecord)) {
        await appendSitLog(
          triggerRecordId,
          'info',
          `自动同步已跳过：${fromStage.envLabel} 当前线上版本已非有效发布记录（可能已回滚），取消同步到 ${toStage.envLabel}`
        );
        continue;
      }

      const effectiveSourceRecordId = Number(currentRecord.id);
      const effectiveOperator = String(currentRecord.operator || triggerOperator || '未知').trim() || '未知';
      const chainKey = `${group.teamId}:${pipeline.id}:${toStage.id}:${sourceTargetId}`;

      // 2. 再次校验开关与同步模式（防止窗口期内配置已变更）
      const override =
        (pipeline.overrides || []).find(
          (ov) => Number(ov.sourceTargetId) === sourceTargetId && Number(ov.toStageId) === Number(toStage.id)
        ) || null;
      if (override?.excluded) continue;
      if (!resolveEffectiveAutoSync(toStage.autoSync, override?.autoSync)) continue;
      const effectiveSyncMode = normalizePromotionSyncMode(
        override?.syncMode || toStage.syncMode,
        PROMOTION_SYNC_MODES.artifactSync
      );
      if (effectiveSyncMode === PROMOTION_SYNC_MODES.rebuildCommit) {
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
      });
      if (slotState === 'busy') continue;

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
        const { inserted, run } = await insertAutoSyncRunIfAbsent({
          pipelineId: pipeline.id,
          toStageId: toStage.id,
          sourceTargetId,
          sourceRecordId: effectiveSourceRecordId,
          status: AUTO_SYNC_RUN_STATUSES.failed,
          attempts: 0,
          errorCode,
          lastError: errorMsg,
          triggerOperator: effectiveOperator,
          finishedAt: nowIso(),
        });
        if (inserted && run) {
          publishDeployEvent({ domains: ['pipelines'] });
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
        const { inserted, run } = await insertAutoSyncRunIfAbsent({
          pipelineId: pipeline.id,
          toStageId: toStage.id,
          sourceTargetId,
          sourceRecordId: effectiveSourceRecordId,
          downstreamTargetId: promoCtx.mapping?.downstreamTarget?.id || null,
          status: AUTO_SYNC_RUN_STATUSES.skipped,
          attempts: 0,
          errorCode: 'already_aligned',
          lastError: '下游已对齐当前版本',
          triggerOperator: effectiveOperator,
          finishedAt: nowIso(),
        });
        if (inserted && run) {
          publishDeployEvent({ domains: ['pipelines'] });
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
            attempts: 0,
            errorCode: 'already_aligned',
            message: '下游已对齐当前版本',
          });
        }
        continue;
      }

      // 5. 先幂等落库，再调度执行（已存在同键 run 则跳过，避免重复触发）
      const { inserted, run } = await insertAutoSyncRunIfAbsent({
        pipelineId: pipeline.id,
        toStageId: toStage.id,
        sourceTargetId,
        sourceRecordId: effectiveSourceRecordId,
        downstreamTargetId: promoCtx.mapping?.downstreamTarget?.id || null,
        status: AUTO_SYNC_RUN_STATUSES.pending,
        attempts: 0,
        triggerOperator: effectiveOperator,
      });
      if (!inserted || !run) continue;
      insertedRun = run;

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
        attemptNumber: 1,
        requestContext: group.requestContext,
        autoSyncNote: buildAutoSyncNote({
          pipelineName: pipeline.name,
          fromEnvLabel: fromStage.envLabel,
          toEnvLabel: toStage.envLabel,
          sourceRecordId: effectiveSourceRecordId,
          triggerOperator: effectiveOperator,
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
        retryTimer: null,
        pendingRecheck: null,
      });
      acquiredChainEntry = dispatchEntry;

      if (typeof runtime.onRunInserted === 'function') {
        await runtime.onRunInserted(run, dispatchEntry);
      }

      dispatchEntries.push(dispatchEntry);
    } catch (itemError) {
      console.warn(
        `[deploy-auto-sync] 处理自动同步条目异常 (pipeline=${pipeline.id}, toStage=${toStage.id}, sourceTarget=${item?.sourceTargetId}):`,
        itemError?.message || itemError
      );
      if (insertedRun?.id) {
        const idx = dispatchEntries.findIndex((entry) => Number(entry.runId) === Number(insertedRun.id));
        if (idx >= 0) dispatchEntries.splice(idx, 1);
        await updateAutoSyncRun(insertedRun.id, {
          status: AUTO_SYNC_RUN_STATUSES.failed,
          errorCode: 'auto_sync_internal_error',
          lastError: String(itemError?.message || '自动同步内部处理异常'),
          finishedAt: nowIso(),
        }).catch(() => {});
        publishDeployEvent({ domains: ['pipelines'] });
      }
      if (acquiredChainEntry) {
        releaseChain(acquiredChainEntry);
      }
    }
  }

  if (!dispatchEntries.length) return;
  await dispatchAutoSyncBatch(dispatchEntries);
}

/**
 * 将一个或多个自动同步条目通过单次 startBatchPromotion 发起调度，并挂接结果分类与退避重试回调。
 * @param {Array<Object>} entries - 待调度条目列表（属于同一 pipelineId + toStageId）
 */
async function dispatchAutoSyncBatch(entries) {
  if (!entries.length) return;
  const first = entries[0];
  const entryByTargetId = new Map(entries.map((entry) => [Number(entry.sourceTargetId), entry]));
  const settledTargetIds = new Set();
  const batchOperator = formatAutoSyncOperator(entries.map((entry) => entry.triggerOperator));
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
        autoSyncNote: entries.length === 1 ? first.autoSyncNote : '',
        items: entries.map((entry) => ({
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
    for (const entry of entries) {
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
    for (const entry of entries) {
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
          onlyIfStatuses: [AUTO_SYNC_RUN_STATUSES.pending, AUTO_SYNC_RUN_STATUSES.retryWait],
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

  // 5. 可重试瞬态异常（目标忙 / 队列满 / SSH 连接错误）且未超出最大重试次数
  const maxRetries = getAutoSyncMaxRetries();
  if (isRetryableAutoSyncError(error, errorCode) && attempts < 1 + maxRetries) {
    const retryIndex = attempts;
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
      retryTimer: null,
      pendingRecheck: null,
    };
    chainRecord.retryTimer = runtime.setTimeout(() => {
      chainRecord.retryTimer = null;
      trackInFlight(
        runRequestContext(entry.requestContext, () => executeRetryAttempt(entry)).catch((err) => {
          console.warn('[deploy-auto-sync] 自动同步重试执行异常:', err?.message || err);
          releaseChain(entry);
        })
      );
    }, delayMs);
    activeChains.set(entry.chainKey, chainRecord);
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
 * 退避定时器到期后执行单次重试：重试前重新核对源当前版本，若已变更则标为 superseded 不再重试。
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
        attempts: previousEntry.attemptNumber,
        errorCode: 'SOURCE_VERSION_CHANGED',
        message: msg,
      });
    } finally {
      releaseChain(previousEntry);
    }
    return;
  }

  const nextEntry = {
    ...previousEntry,
    attemptNumber: previousEntry.attemptNumber + 1,
    triggerLogWritten: false,
  };
  await dispatchAutoSyncBatch([nextEntry]);
}

/**
 * 仅供测试环境注入自定义定时器与时钟。
 * @param {{ setTimeout?: Function, clearTimeout?: Function, now?: Function }} [overrides={}] - 注入实现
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
 * 仅供测试环境彻底清理去抖分组、重试定时器、并发锁、监听注册与时钟注入。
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
