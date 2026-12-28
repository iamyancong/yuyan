/**
 * 独立服务器部署控制器
 * @description 处理服务器配置、部署目标、发布、回滚和 Nginx 配置文件接口
 */

import {
  clearAllTargetBackupReferences,
  createTarget,
  createNginxInstance,
  deleteNginxInstance,
  deleteServer,
  deleteTarget,
  getNginxInstance,
  getNginxInstanceContext,
  getRecord,
  getServerWithCredential,
  listNginxInstances,
  listRecords,
  listServers,
  reorderServers,
  listTargets,
  listPhysicalServerTargets,
  getTarget,
  listTargetRuntimeIndex,
  updateNginxInstance,
  updateTarget,
  updateTargetStateRoot,
  closeDeployDb,
  getDeployDb,
  listJdks,
  getJdk,
  createJdk,
  updateJdk,
  deleteJdk,
  createPersistentDeployTask,
  updatePersistentDeployTask,
  getLatestOpenApiArtifact,
  getOpenApiArtifact,
  listServerJavaRuntimes,
  createServerJavaRuntime,
  deleteServerJavaRuntime,
  listDeployEnvironments,
  createDeployEnvironment,
  updateDeployEnvironment,
  deleteDeployEnvironment,
} from '../services/deploy-store.mjs';
import {
  getCentralBackupStatus,
  runCentralBackup,
  startCentralBackup,
  updateCentralBackupSettings,
} from '../services/central-backup-service.mjs';
import {
  assertSystemAdminAccess,
  isPrivilegedCentralBackupPath,
  resolveSystemAdminAccess,
} from '../services/system-admin-service.mjs';

import {
  patrolNginxConfigSnapshots,
  startNginxConfigPatrol,
} from '../services/nginx-config-snapshot-service.mjs';
import { getDeployTaskReconciliation } from '../services/deploy-task-reconciliation.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import axios from 'axios';
import { DEPLOY_DB_PATH } from '../config/constants.mjs';
import { endArchiveSseWithError } from '../services/archive-sse.mjs';
import { buildSafeContentDisposition } from '../utils/http-header-utils.mjs';
import { getProgressStreamStats, writeProgressStreamEvent } from '../services/progress-stream-writer.mjs';
import { createRuntimeSnapshotCache } from '../services/runtime-snapshot-cache.mjs';
import { findLatestStageEvent } from '../services/deploy-runtime-snapshot-service.mjs';
import { DEFAULT_SNAPSHOT_EVENT_TAIL, appendTaskEvent, getTaskEventTail, getTaskEventsAfter } from '../services/deploy-task-events.mjs';

import {
  deployTarget,
  readNginxConfig,
  getTargetNginxCentralSnapshot,
  rollbackRecord,
  saveNginxConfig,
  listNginxConfigHistory,
  readNginxConfigHistoryItem,
  testTargetNginx,
  undoRollbackRecord,
  getTargetContext,
  resolveEffectiveDeploySudo,
  detectDeployRoot,
  batchDetectRealRoots,
  resolveProtectedEntriesWithDetails,
  resolveNginxPaths,
} from '../services/deploy-service.mjs';
import { withSsh } from '../services/ssh-service.mjs';
import { withVerifiedDeployRoot } from '../services/deploy-root-lock.mjs';
import { getTestHooks, __setTestHooks, __resetTestHooks } from '../services/test-hooks.mjs';

export { __setTestHooks, __resetTestHooks };
import {
  normalizeDeployRootPath,
  classifyDeployRootRisk,
  manifestTopNames,
  isSharedDeployRoot,
  computeCleanupScopeFingerprint,
  diffCleanupScope,
  resolveEffectiveTargetIdentity,
  RESERVED_DEPLOY_ENTRIES,
} from '../services/deploy-cleanup-policy.mjs';
import { normalizeHashedAssetDirsInput, normalizePosixAbsPath } from '../services/deploy-state-layout.mjs';
import {
  cleanTargetOrphanAssets,
  inspectNginxInstanceStorage,
  previewTargetOrphanAssets,
  scheduleRetireTargetBackupState,
  scheduleSyncTargetRetentionMeta,
} from '../services/storage-governance-service.mjs';
import {
  buildPhysicalPruneKey,
  cancelNginxStoragePruneJob,
  getLatestNginxStoragePruneJob,
  getNginxStoragePruneJob,
  runNginxStoragePruneSynchronously,
  startNginxStoragePruneJob,
} from '../services/storage-prune-jobs.mjs';
import {
  getNextNginxRuntimePort,
  getNextNginxInstancePort,
  getNginxInstanceArchiveSites,
  getNginxInstanceStatus,
  getNginxRuntimeStatus,
  initializeNginxInstanceRuntime,
  initializeNginxRuntime,
  refreshNginxInstanceScript,
  runNginxInstanceAction,
  runNginxRuntimeAction,
  streamNginxInstanceArchive,
  saveNginxInstanceArchiveToPath,
  syncTargetNginxSite,
} from '../services/nginx-runtime-service.mjs';
import { APP_UPDATE_GITHUB_REPO } from '../config/constants.mjs';
import {
  buildPublishedAssetUrl,
  getManifestAsset,
  isNewerAppVersion,
  normalizeUpdateArch,
  normalizeUpdateChannel,
  normalizeUpdatePlatform,
  readPublishedUpdateManifest,
  selectLatestCompatibleRelease,
  validateManifestAsset,
} from '../services/app-update-service.mjs';
import { updateAssetCacheManager } from '../services/app-update-cache-service.mjs';
import {
  fetchGithubAppReleases,
  fetchGithubReleaseUpdater,
  mapGithubAssetToCacheAsset,
} from '../services/app-update-release-service.mjs';
import { generateTargetOpenApi, inspectBackendTarget } from '../services/backend-project-service.mjs';
import {
  getBackendServiceStatus,
  readBackendServiceLogs,
  runBackendServiceAction,
} from '../services/backend-runtime-service.mjs';
import {
  scanServerJavaRuntimes,
  scanLocalBuildJdks,
  testBuildJdk,
  testServerJavaRuntime,
} from '../services/backend-toolchain-service.mjs';
import { listActiveCentralDeployOperations } from '../services/artifact-job-service.mjs';
import { mergeDeployRuntimeSnapshots } from '../services/deploy-runtime-snapshot-service.mjs';
import { invalidateDeployRootScanCache, listDeployRootOptions } from '../services/deploy-root-options-service.mjs';
import { discoverServerNginx } from '../services/nginx-discovery-service.mjs';
import {
  createServerWithVerification,
  testSavedServerConnection,
  updateServerWithVerification,
} from '../services/server-connection-service.mjs';
import { getSshFailureEventExtra, isSshConnectionError } from '../services/ssh-errors.mjs';
import { getRequestContext, getRequestTeamId, isDeployWorkspaceAdmin } from '../services/request-context.mjs';
import { acquireTargetLease } from '../services/central-deploy-guard.mjs';
import { getBackendStatusCacheStats, invalidateBackendStatus } from '../services/backend-status-cache.mjs';
import { getCommitMetaHydrationStats } from '../services/commit-meta-service.mjs';
import {
  getDeployEventRevision,
  getDeployEventStats,
  publishDeployEvent,
  setDeployRuntimeSnapshotResolver,
  subscribeDeployEvents,
} from '../services/deploy-event-service.mjs';
import {
  deployTaskScheduler,
  DeployQueueFullError,
  buildDeployTargetBusyMessage,
  DeployTargetBusyError,
  estimateQueueWaitMinutes,
  isLightweightDeployAction,
} from '../services/deploy-task-scheduler.mjs';
import { getBuildLimiterStats } from '../services/build-isolation-service.mjs';
import { getMetricsSnapshot } from '../services/runtime-metrics.mjs';
import {
  getServerFsRoots,
  listRemoteFsDirectory,
  readRemoteFsFile,
  execRemoteFsCommand,
  streamRemoteFsEntry,
  streamRemoteFsBatch,
  createDownloadTicket,
  consumeDownloadTicket,
  parseDownloadPaths,
  resolveServerAllowedRoots,
  assertPathWithinRoots,
  DOWNLOAD_TICKET_TTL_MS,
  calculateRemoteFsSize,
} from '../services/remote-fs-service.mjs';

/** GitHub 托管仓库名（主库或 Fork 库） */
const GITHUB_REPO = APP_UPDATE_GITHUB_REPO;

/** 发布任务停止错误 */
class DeployStoppedError extends Error {
  /**
   * 创建发布任务停止错误。
   * @param {string} message - 错误消息
   */
  constructor(message = '发布任务已停止') {
    super(message);
    this.name = 'DeployStoppedError';
    this.code = 'DEPLOY_STOPPED';
  }
}

/** 同时运行的发布/回滚任务上限（默认 7，超出进入有界 FIFO 排队队列） */
const MAX_RUNNING_DEPLOY_TASKS = deployTaskScheduler.maxRunning;

/** 发布停止前允许中断的阶段（包含 queued 排队阶段与 waiting-build-slot 等待构建资源阶段） */
const STOPPABLE_DEPLOY_STAGE_KEYS = new Set([
  'queued',
  'validate',
  'extract-artifact',
  'clone',
  'waiting-build-slot',
  'waiting-deploy-lock',
  'install',
  'build',
  'openapi',
]);

/** 当前进程内正在执行或排队中的部署目标任务（与调度器共享同一 Map） */
const deployTasksByTargetId = deployTaskScheduler.tasksByTargetId;

/** 关闭服务时等待部署任务收口的最长时间 */
const DEPLOY_SHUTDOWN_GRACE_MS = 2500;

/**
 * 创建部署目标任务。
 * @param {number} targetId - 部署目标 ID
 * @param {'deploy'|'rollback'|'undoRollback'|'openapi'|'start'|'stop'|'restart'} action - 任务类型
 * @param {Object} body - 请求体
 * @returns {Promise<Object>} 任务上下文
 */
async function createDeployTask(targetId, action, body = {}) {
  const operator = String(body?.operator || '').trim() || '未知操作人';
  const startedAt = new Date().toISOString();
  const context = getRequestContext();
  const teamId = getRequestTeamId();
  const controller = new AbortController();
  const releaseTargetLease = await acquireTargetLease(context, Number(targetId), { onLost: (error) => controller.abort(error) });
  let persistent;
  let targetInfo;
  try {
    targetInfo = await getTarget(Number(targetId));
    if (!targetInfo) throw Object.assign(new Error('部署目标不存在'), { status: 404 });
    releaseTargetLease.assertCurrent?.();
    persistent = await createPersistentDeployTask({ targetId, action, operator, startedAt });
  } catch (error) {
    releaseTargetLease();
    throw error;
  }
  return {
    targetId: Number(targetId),
    serverId: targetInfo?.serverId,
    deployRoot: targetInfo?.deployRoot,
    projectName: targetInfo?.projectName,
    teamId,
    actorUserId: context.userId,
    action,
    operator,
    startedAt,
    persistentId: persistent.id,
    controller,
    events: [],
    subscribers: new Set(),
    currentStage: 'validate',
    queued: false,
    queuePosition: 0,
    queueReason: '',
    eventSeq: 0,
    omittedEventCount: 0,
    latestStageEvent: null,
    hasErrorEvent: false,
    wasQueued: false,
    completed: false,
    result: null,
    error: null,
    failureCode: '',
    failure: null,
    promise: null,
    releaseTargetLease,
  };
}

/**
 * 获取任务序列化快照。
 * @param {Object} task - 任务上下文
 * @returns {Object} 快照
 */
function serializeDeployTask(task, options = {}) {
  const stats = deployTaskScheduler.getStats();
  // 非流式快照只带最近若干条事件（#61），完整过程由流式订阅按 afterSeq 续传，避免整份日志发两遍
  const eventTail = getTaskEventTail(task, options.eventTail ?? DEFAULT_SNAPSHOT_EVENT_TAIL);
  const latestStage = task.latestStageEvent || findLatestStageEvent(task.events);
  return {
    taskId: task.persistentId,
    targetId: task.targetId,
    action: task.action,
    operator: task.operator,
    startedAt: task.startedAt,
    currentStage: task.currentStage,
    percent: Number(latestStage?.percent ?? 0),
    stageMessage: String(latestStage?.message || ''),
    queued: Boolean(task.queued || task.currentStage === 'queued'),
    queuePosition: Number(task.queuePosition || 0),
    queueReason: task.queued || task.currentStage === 'queued' ? task.queueReason || 'slot' : '',
    queuedCount: stats.queuedCount,
    running: !task.completed,
    result: task.result,
    error: task.error,
    failureCode: task.failureCode || '',
    failure: task.failure || null,
    events: eventTail.events,
    lastSeq: eventTail.lastSeq,
    omittedEventCount: eventTail.omittedEventCount,
    maxConcurrent: stats.maxConcurrent,
    runningCount: stats.runningCount,
  };
}

/**
 * 获取空闲状态部署目标快照。
 * @param {number} targetId - 部署目标 ID
 * @returns {Object} 空闲快照
 */
function serializeIdleDeployTask(targetId) {
  const stats = deployTaskScheduler.getStats();
  return {
    taskId: null,
    targetId: Number(targetId),
    action: 'deploy',
    operator: '',
    startedAt: '',
    currentStage: '',
    percent: 0,
    stageMessage: '',
    queued: false,
    queuePosition: 0,
    queuedCount: stats.queuedCount,
    running: false,
    result: null,
    error: null,
    failureCode: '',
    failure: null,
    events: [],
    maxConcurrent: stats.maxConcurrent,
    runningCount: stats.runningCount,
  };
}

/** 将进程内任务映射为列表页使用的轻量运行态快照。 */
function serializeDeployTaskRuntime(task) {
  const latestStage = task.latestStageEvent || findLatestStageEvent(task.events);
  return {
    ...serializeDeployTask(task, { eventTail: 0 }),
    events: latestStage ? [latestStage] : [],
  };
}

/**
 * 写入一个进度事件。
 * @param {Object} res - Express 响应对象
 * @param {Object} event - 进度事件
 */
function writeProgressEvent(res, event) {
  /** 日志行在 100ms 窗口内合并写出，阶段/结果/错误立即写出，顺序不变 */
  writeProgressStreamEvent(res, event);
}

/**
 * 设置流式响应头。
 * @param {Object} res - Express 响应对象
 */
function prepareProgressStream(res) {
  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
}

/**
 * 创建任务进度输出器。
 * @param {Object} task - 任务上下文
 * @returns {Object} 输出器
 */
function createProgressEmitter(task) {
  const write = (payload) => {
    const event = {
      timestamp: new Date().toISOString(),
      taskId: task.persistentId,
      targetId: task.targetId,
      ...payload,
    };
    if (event.type === 'stage') task.currentStage = event.stage;
    if (event.type === 'result') task.result = event.data;
    if (event.type === 'error') {
      task.error = event.message;
      if (event.code) task.failureCode = event.code;
      if (event.failure) task.failure = event.failure;
    }
    appendTaskEvent(task, event);
    task.subscribers.forEach((res) => writeProgressEvent(res, event));
    if (event.type === 'stage') {
      void updatePersistentDeployTask(task.persistentId, { stage: event.stage, percent: event.percent });
      publishDeployEvent({ teamId: task.teamId, domains: ['runtime'], targetIds: [task.targetId] });
    } else if (event.type === 'result') {
      const resultRef = event.data?.id ? String(event.data.id) : '';
      void updatePersistentDeployTask(task.persistentId, { resultRef, logPath: event.data?.logPath || '', percent: 100 });
      publishDeployEvent({ teamId: task.teamId, domains: ['runtime'], targetIds: [task.targetId] });
    } else if (event.type === 'error') {
      void updatePersistentDeployTask(task.persistentId, { error: event.message, stage: event.stage || task.currentStage, failureCode: event.code || '' });
      publishDeployEvent({ teamId: task.teamId, domains: ['runtime'], targetIds: [task.targetId] });
    }
    return event;
  };

  return {
    stage(stage, percent, message, detail = '') {
      return write({ type: 'stage', stage, percent, message, detail });
    },
    log(level, message, stage = '', source = '', extra = {}) {
      return write({ type: 'log', level, stage, message, ...(source ? { source } : {}), ...(extra?.code ? { code: extra.code } : {}) });
    },
    result(data) {
      return write({ type: 'result', data });
    },
    error(message, stage = '', extra = {}) {
      return write({
        type: 'error',
        stage,
        message,
        ...(extra?.code ? { code: extra.code } : {}),
        ...(extra?.failure ? { failure: extra.failure } : {}),
        ...(extra?.recordId ? { recordId: Number(extra.recordId) } : {}),
      });
    },
  };
}

/**
 * 判断任务是否已有错误事件。
 * @param {Object} task - 任务上下文
 * @returns {boolean} 是否已有错误事件
 */
function hasTaskErrorEvent(task) {
  return Boolean(task.hasErrorEvent || task.events.some((event) => event.type === 'error'));
}

/**
 * 完成任务并清理订阅。
 * @param {Object} task - 任务上下文
 */
function completeDeployTask(task) {
  task.completed = true;
  if (deployTasksByTargetId.get(task.targetId) === task) {
    deployTasksByTargetId.delete(task.targetId);
  }
  task.releaseTargetLease?.();
  task.subscribers.forEach((res) => {
    if (!res.writableEnded) res.end();
  });
  task.subscribers.clear();
  const changedDomains = ['runtime'];
  if (['deploy', 'rollback', 'undoRollback'].includes(task.action)) {
    changedDomains.push('targets', 'records', 'backend-status');
  } else if (['start', 'stop', 'restart'].includes(task.action)) {
    changedDomains.push('backend-status');
  }
  publishDeployEvent({ teamId: task.teamId, domains: changedDomains, targetIds: [task.targetId] });
}

/**
 * 当任务在同步入队/调度阶段直接抛出错误（如队列已满、目标已被并发抢占）时，
 * 立即回收 Map 登记、目标租约与持久化 running 任务行，防止残留孤儿锁导致目标永久显示繁忙。
 * @param {Object} task 待回收的任务上下文
 * @param {unknown} error 入队异常
 * @param {Object} res Express 响应对象
 */
export async function cleanupAndRespondScheduleError(task, error, res) {
  task.completed = true;
  if (deployTasksByTargetId.get(task.targetId) === task) {
    deployTasksByTargetId.delete(task.targetId);
  }
  try {
    task.releaseTargetLease?.();
  } catch {}
  const errMsg = error instanceof Error ? error.message : String(error || '任务调度失败');
  await updatePersistentDeployTask(task.persistentId, {
    status: 'stopped',
    stage: task.currentStage || 'validate',
    percent: 0,
    error: errMsg,
  }).catch(() => {});
  publishDeployEvent({ teamId: task.teamId, domains: ['runtime'], targetIds: [task.targetId] });

  if (error instanceof DeployTargetBusyError || error?.code === 'DEPLOY_TARGET_BUSY') {
    const activeTask = error.existingTask || deployTasksByTargetId.get(task.targetId);
    if (activeTask) {
      sendDeployTargetBusy(res, activeTask, task?.action);
      return;
    }
  }
  if (error instanceof DeployQueueFullError || error?.code === 'DEPLOY_QUEUE_FULL') {
    sendDeployLimitConflict(res);
    return;
  }
  sendError(res, error, Number(error?.status || error?.statusCode || 409));
}

/**
 * 启动或排队调度部署目标任务。
 * @param {Object} task - 任务上下文
 * @param {() => Promise<Object>} runner - 任务执行器
 * @param {Object} emit - 进度输出器
 * @returns {Promise<Object>} 任务 Promise
 */
function startDeployTask(task, runner, emit) {
  publishDeployEvent({ teamId: task.teamId, domains: ['runtime'], targetIds: [task.targetId] });
  const bypassQueue = isLightweightDeployAction(task.action);
  const guardedRunner = task.releaseTargetLease?.run
    ? () => task.releaseTargetLease.run(async () => {
        const result = await runner();
        task.releaseTargetLease.assertCurrent();
        return result;
      })
    : runner;
  return deployTaskScheduler.scheduleTask(task, guardedRunner, {
    bypassQueue,
    onQueued(queuedTask, position, stats) {
      const etaMinutes = estimateQueueWaitMinutes(position, stats.maxConcurrent);
      void updatePersistentDeployTask(queuedTask.persistentId, {
        status: 'queued',
        stage: 'queued',
        percent: 2,
      });
      emit.stage(
        'queued',
        2,
        '排队等待执行',
        `排队第 ${position} 位 · 原因：并发已满 ${stats.runningCount}/${stats.maxConcurrent}（预计等待约 ${etaMinutes} 分钟），前序任务完成后将自动开始`
      );
      emit.log(
        'info',
        `同时执行的发布已达上限（${stats.runningCount}/${stats.maxConcurrent}），任务已进入排队队列，当前第 ${position} 位（预计等待约 ${etaMinutes} 分钟）`,
        'queued'
      );
    },
    onPositionChanged(_queuedTask, position, stats) {
      const etaMinutes = estimateQueueWaitMinutes(position, stats.maxConcurrent);
      emit.stage(
        'queued',
        2,
        '排队等待执行',
        `排队第 ${position} 位 · 原因：并发已满 ${stats.runningCount}/${stats.maxConcurrent}（预计等待约 ${etaMinutes} 分钟），前序任务完成后将自动开始`
      );
      emit.log('info', `排队名次已更新：当前排在第 ${position} 位（预计等待约 ${etaMinutes} 分钟）`, 'queued');
    },
    onStartExecution(runningTask) {
      if (runningTask.wasQueued || runningTask.events.some((event) => event.type === 'stage' && event.stage === 'queued')) {
        void updatePersistentDeployTask(runningTask.persistentId, {
          status: 'running',
          stage: 'validate',
        });
        emit.log('info', '已获得执行槽位，开始执行任务', 'validate');
      }
    },
    async onAbortedWhileQueued(abortedTask, reason) {
      const isQueueTimeout = reason?.code === 'DEPLOY_QUEUE_TIMEOUT';
      const stopMessage = isQueueTimeout
        ? '排队超时，未产生任何变更'
        : reason instanceof Error
          ? reason.message
          : '排队任务已取消';
      emit.log('warn', stopMessage, isQueueTimeout ? 'queued' : 'cancel');
      emit.stage(
        'queued',
        0,
        isQueueTimeout ? '排队超时已停止' : '已停止',
        isQueueTimeout ? '排队超时，未产生任何变更' : '任务已在排队阶段取消，未产生构建或发布变更'
      );
      const stoppedResult = {
        id: 0,
        targetId: abortedTask.targetId,
        action: abortedTask.action,
        status: 'stopped',
        stopReason: isQueueTimeout ? 'timeout' : 'cancelled',
        message: stopMessage,
        operator: abortedTask.operator,
        startedAt: abortedTask.startedAt,
        finishedAt: new Date().toISOString(),
      };
      abortedTask.result = stoppedResult;
      await updatePersistentDeployTask(abortedTask.persistentId, {
        status: 'stopped',
        stage: 'queued',
        percent: 0,
        error: isQueueTimeout ? stopMessage : '',
        result: stoppedResult,
      });
      emit.result(stoppedResult);
      return stoppedResult;
    },
    async onSuccess(completedTask, result) {
      completedTask.result = result;
      const status = result?.status === 'stopped' ? 'stopped' : 'success';
      await updatePersistentDeployTask(completedTask.persistentId, {
        status,
        percent: 100,
        resultRef: result?.id ? String(result.id) : '',
        result,
        logPath: result?.logPath || '',
      });
    },
    async onError(failedTask, error) {
      failedTask.error = error instanceof Error ? error.message : String(error);
      if (isSshConnectionError(error)) {
        failedTask.failureCode = error.code;
        failedTask.failure = error.toJSON();
      }
      const failedRecord = error?.deployRecord || null;
      if (!hasTaskErrorEvent(failedTask)) {
        const sshExtra = getSshFailureEventExtra(error);
        emit.error(failedTask.error, failedTask.currentStage, {
          ...sshExtra,
          ...(error?.code && !sshExtra?.code ? { code: error.code } : {}),
          ...(failedRecord?.id ? { recordId: Number(failedRecord.id) } : {}),
        });
      }
      await updatePersistentDeployTask(failedTask.persistentId, {
        status: 'failed',
        error: failedTask.error,
        failureCode: failedTask.failureCode || '',
        stage: failedTask.currentStage,
        resultRef: failedRecord?.id ? String(failedRecord.id) : '',
        logPath: failedRecord?.logPath || '',
      });
    },
    onComplete(finishedTask) {
      completeDeployTask(finishedTask);
    },
  });
}

/**
 * 服务关闭前中止当前进程内的部署任务，并短暂等待终态回写。
 * @param {string} reason - 中止原因
 * @returns {Promise<void>}
 */
export async function abortRunningDeployTasks(reason = '雨燕服务关闭，发布任务已停止') {
  const tasks = Array.from(deployTasksByTargetId.values()).filter((task) => !task.completed);
  if (!tasks.length) return;

  tasks.forEach((task) => {
    if (!task.controller.signal.aborted) {
      task.controller.abort(new DeployStoppedError(reason));
    }
  });

  const pendingPromises = tasks.map((task) => task.promise).filter(Boolean);
  try {
    if (pendingPromises.length) {
      await Promise.race([
        Promise.allSettled(pendingPromises),
        new Promise((resolve) => setTimeout(resolve, DEPLOY_SHUTDOWN_GRACE_MS)),
      ]);
    }
  } finally {
    tasks.forEach((task) => {
      try {
        task.releaseTargetLease?.();
      } catch {}
    });
  }
}

/**
 * 输出任务进度。
 * @param {Object} req - Express 请求对象
 * @param {Object} res - Express 响应对象
 * @param {Object} task - 任务上下文
 * @param {boolean} streamMode - 是否流式输出
 */
async function sendDeployTaskProgress(req, res, task, streamMode) {
  if (!streamMode) {
    res.json({ success: true, data: serializeDeployTask(task) });
    return;
  }

  prepareProgressStream(res);
  writeProgressEvent(res, { type: 'log', level: 'info', stage: 'connection', message: '已连接发布任务', timestamp: task.startedAt, taskId: task.persistentId, targetId: task.targetId });
  // afterSeq：客户端已从快照拿到的最大 seq，只补发之后的事件（#61）
  getTaskEventsAfter(task, Number(req.query?.afterSeq || 0)).forEach((event) => writeProgressEvent(res, event));
  if (task.completed) {
    if (!res.writableEnded) res.end();
    return;
  }

  task.subscribers.add(res);
  const unsubscribe = () => {
    task.subscribers.delete(res);
    req.off?.('aborted', unsubscribe);
    res.off?.('close', unsubscribe);
  };
  req.on('aborted', unsubscribe);
  res.on('close', unsubscribe);
}

/**
 * 返回并发与等待队列已满冲突。
 * @param {Object} res - Express 响应对象
 */
function sendDeployLimitConflict(res) {
  const stats = deployTaskScheduler.getStats();
  const queueError = new DeployQueueFullError(stats.maxConcurrent, stats.maxQueueSize);
  res.status(queueError.status).json({
    success: false,
    code: queueError.code,
    error: queueError.message,
    data: {
      maxConcurrent: stats.maxConcurrent,
      runningCount: stats.runningCount,
      queuedCount: stats.queuedCount,
      maxQueueSize: stats.maxQueueSize,
    },
  });
}

/**
 * 返回部署目标占用冲突。
 * @param {Object} res - Express 响应对象
 * @param {Object} task - 当前执行中的任务
 * @param {string} [requestedAction] - 本次被拒绝的操作动作（用于提示「请等待完成后再回滚」等）
 */
function sendDeployTargetBusy(res, task, requestedAction = '') {
  res.status(409).json({
    success: false,
    code: 'DEPLOY_TARGET_BUSY',
    error: buildDeployTargetBusyMessage(task, requestedAction),
    data: task ? serializeDeployTask(task) : null,
  });
}

/**
 * 从请求头读取 GitLab Token。
 * @param {Object} req - Express 请求对象
 * @returns {string} GitLab Token
 */
function getGitlabTokenFromRequest(req) {
  const token = req.headers['x-gitlab-token'];
  return Array.isArray(token) ? String(token[0] || '') : String(token || '');
}

/**
 * 从请求头读取 GitLab Host。
 * @param {Object} req - Express 请求对象
 * @returns {string} GitLab Host
 */
function getGitlabHostFromRequest(req) {
  const host = req.headers['x-gitlab-host'];
  return Array.isArray(host) ? String(host[0] || '') : String(host || '');
}

/**
 * 判断是否使用流式响应
 * @param {Object} req - Express 请求对象
 * @returns {boolean} 是否流式响应
 */
function isStreamRequest(req) {
  const streamQuery = String(req.query?.stream || '').toLowerCase();
  const accept = String(req.headers.accept || '');
  return streamQuery === '1' || streamQuery === 'true' || accept.includes('application/x-ndjson');
}

/**
 * 统一错误响应
 * @param {Object} res - Express 响应对象
 * @param {unknown} error - 错误对象
 * @param {number} status - HTTP 状态码
 */
function sendError(res, error, status = 500) {
  const message = error instanceof Error ? error.message : String(error);
  if (!res.headersSent) {
    const responseStatus = Number.isInteger(error?.statusCode)
      ? error.statusCode
      : (Number.isInteger(error?.status) ? error.status : status);
    const payload = { success: false, error: message };
    if (typeof error?.code === 'string' && error.code) payload.code = error.code;
    const details = error?.details && typeof error.details === 'object' ? { ...error.details } : {};
    if (error?.deployRecord?.id && !details.recordId) {
      details.recordId = Number(error.deployRecord.id);
    }
    if (Object.keys(details).length > 0) payload.details = details;
    res.status(responseStatus).json(payload);
  }
}

/**
 * 校验服务器参数
 * @param {Object} body - 请求体
 */
function validateServerPayload(body) {
  if (!body?.name) throw new Error('服务器名称必填');
  if (!body?.host) throw new Error('服务器 IP/域名必填');
  if (!body?.username) throw new Error('登录账号必填');
  if (!body?.id && body?.authType === 'password' && !body?.password) throw new Error('密码认证必须填写密码');
  if (!body?.id && body?.authType === 'privateKey' && !body?.privateKey) throw new Error('SSH Key 认证必须填写私钥');
  if (String(body?.nginxTestCommand || 'nginx -t').includes('\n')) throw new Error('Nginx 校验命令不能包含换行');
  if (String(body?.nginxReloadCommand || 'nginx -s reload').includes('\n')) throw new Error('Nginx 重载命令不能包含换行');
  if (String(body?.defaultBackendRoot || '').trim() && !String(body.defaultBackendRoot).trim().startsWith('/')) {
    throw new Error('后端项目根目录必须使用服务器绝对路径');
  }
}

/**
 * 校验 Nginx 运行时初始化参数
 * @param {Object} body - 请求体
 */
function validateNginxRuntimePayload(body = {}) {
  const baseRoot = String(body.baseRoot || '/opt/yuyan').trim();
  if (!baseRoot.startsWith('/')) throw new Error('Nginx 根目录必须使用服务器绝对路径');
  if (baseRoot.includes('\n')) throw new Error('Nginx 根目录不能包含换行');
  const portStart = Number(body.portStart || 8080);
  if (!Number.isInteger(portStart) || portStart < 1 || portStart > 65535) throw new Error('端口起始值必须在 1-65535 之间');
}

/**
 * 校验 Nginx 实例参数
 * @param {Object} body - 请求体
 */
function validateNginxInstancePayload(body = {}) {
  if (!String(body.name || '').trim()) throw new Error('Nginx 实例名称必填');
  if (body.instanceType && !['external', 'managed'].includes(String(body.instanceType))) throw new Error('Nginx 实例类型不合法');
  if (body.runtimeFingerprint && !/^[a-f\d]{64}$/i.test(String(body.runtimeFingerprint).trim())) {
    throw new Error('Nginx 运行时指纹格式不合法');
  }
  const instanceType = body.instanceType === 'managed' ? 'managed' : 'external';
  if (instanceType === 'managed') {
    validateNginxRuntimePayload(body);
  }
  if (String(body.nginxTestCommand || 'nginx -t').includes('\n')) throw new Error('Nginx 校验命令不能包含换行');
  if (String(body.nginxReloadCommand || 'nginx -s reload').includes('\n')) throw new Error('Nginx 重载命令不能包含换行');
  if (String(body.defaultDeployRoot || '').trim() && !String(body.defaultDeployRoot).trim().startsWith('/')) {
    throw new Error('默认部署根目录必须使用服务器绝对路径或包含 {appName} 的绝对路径模板');
  }
  if (String(body.defaultNginxConfPath || '').trim() && !String(body.defaultNginxConfPath).trim().startsWith('/')) {
    throw new Error('默认配置文件必须使用服务器绝对路径或包含 {appName} 的绝对路径模板');
  }
}

/**
 * 校验部署目标参数
 * @param {Object} body - 请求体
 */
export async function validateTargetPayload(body) {
  if (body?.projectSource && !['ops', 'gitlab'].includes(String(body.projectSource))) throw new Error('项目来源不合法');
  if (body?.projectType && !['frontend', 'backend'].includes(String(body.projectType))) throw new Error('项目类型不合法');
  if (!body?.projectId) throw new Error('项目 ID 必填');
  if (!body?.projectName) throw new Error('项目名称必填');
  if (!body?.repositoryUrl) throw new Error('仓库地址必填');
  if (!String(body?.defaultBranch || '').trim()) throw new Error('部署分支必填');
  if (!body?.serverId) throw new Error('部署服务器必填');
  const isBackend = body?.projectType === 'backend';
  if (!isBackend) {
    if (!body?.nginxInstanceId) throw new Error('Nginx 实例必填');
    if (!String(body?.nginxConfPath || '').trim()) throw new Error('Nginx 配置文件路径必填');
    if (!String(body.nginxConfPath).trim().startsWith('/')) throw new Error('Nginx 配置文件路径必须使用服务器绝对路径');

    if (!String(body?.deployRoot || '').trim()) throw new Error('部署根目录必填');
    try {
      body.deployRoot = normalizeDeployRootPath(body.deployRoot);
    } catch (err) {
      throw new Error(`部署根目录不合法：${err.message}`);
    }

    const nginxInstance = await getNginxInstance(Number(body.nginxInstanceId));
    const nginxPaths = resolveNginxPaths(nginxInstance, body);
    const risk = classifyDeployRootRisk(body.deployRoot, { ...nginxPaths, nginxPaths });
    if (risk.level === 'block') {
      throw new Error(risk.reason);
    }
    if (risk.level === 'warn' && body.deployRootRiskConfirmed !== true) {
      const warnErr = new Error(risk.reason);
      warnErr.code = 'DEPLOY_ROOT_RISK_CONFIRM_REQUIRED';
      warnErr.status = 400;
      warnErr.details = { riskLevel: 'warn', reason: risk.reason };
      throw warnErr;
    }
  } else {
    if (!String(body?.deployRoot || '').trim()) throw new Error('部署根目录必填');
    if (!String(body.deployRoot).trim().startsWith('/')) throw new Error('部署根目录必须使用服务器绝对路径');
  }
  if (String(body.defaultBranch || '').includes('\n')) throw new Error('部署分支不能包含换行');
  if (String(body.artifactDir || '').includes('\n')) throw new Error('产物目录不能包含换行');
  if (String(body.preserveSubDirs || '').includes('\n')) throw new Error('保留子目录请使用逗号分隔，不能包含换行');
  if (body.uploadStrategy && !['cleanReplace', 'overlayKeepAssets'].includes(String(body.uploadStrategy))) throw new Error('资源上传策略不合法');
  if (!isBackend) {
    if (body.backupKeepCount !== undefined && body.backupKeepCount !== null && body.backupKeepCount !== '') {
      const keep = Number(body.backupKeepCount);
      if (!Number.isInteger(keep) || keep < 1 || keep > 50) {
        throw new Error('备份保留份数必须是 1-50 之间的整数');
      }
    }
    if (body.backupMaxSizeMb !== undefined && body.backupMaxSizeMb !== null && body.backupMaxSizeMb !== '') {
      const maxSize = Number(body.backupMaxSizeMb);
      if (!Number.isInteger(maxSize) || maxSize < 0 || maxSize > 102400) {
        throw new Error('备份空间上限（MB）必须是 0-102400 之间的整数');
      }
    }
    if (body.backupTtlDays !== undefined && body.backupTtlDays !== null && body.backupTtlDays !== '') {
      const ttlDays = Number(body.backupTtlDays);
      if (!Number.isInteger(ttlDays) || ttlDays < 0 || ttlDays > 3650) {
        throw new Error('备份保留天数必须是 0-3650 之间的整数');
      }
    }
    if (body.hashedAssetDirs !== undefined && body.hashedAssetDirs !== null && String(body.hashedAssetDirs).trim() !== '') {
      if (String(body.hashedAssetDirs).includes('\n')) throw new Error('静态资源目录请使用逗号分隔，不能包含换行');
      body.hashedAssetDirs = normalizeHashedAssetDirsInput(body.hashedAssetDirs);
    }
  }
  if (!isBackend && body.nginxSiteManaged) {
    const listenPort = Number(body.listenPort || 0);
    if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) throw new Error('托管站点监听端口必须在 1-65535 之间');
    if (String(body.serverName || '').includes('\n')) throw new Error('server_name 不能包含换行');
  }
  if (isBackend) {
    const serverPort = Number(body.serverPort || 0);
    if (!Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535) throw new Error('后端服务端口必须在 1-65535 之间');
    if (!Number(body.buildJdkId || body.jdkId || 0)) {
      if (body.requiredJdkAlias) {
        const matchedLocal = await findJdkByAlias(body.requiredJdkAlias);
        if (matchedLocal?.id) {
          body.buildJdkId = matchedLocal.id;
          body.jdkId = matchedLocal.id;
        }
      }
    }
    if (!Number(body.buildJdkId || body.jdkId || 0)) throw new Error('本机构建 JDK 必填，请先在 Java 环境管理中扫描或配置本机构建 JDK');
    if (!String(body.runtimeJavaHome || '').trim().startsWith('/')) throw new Error('服务器运行 JAVA_HOME 必须使用绝对路径');
    if (!normalizeCommandText(body.buildCommand)) throw new Error('Maven 构建命令必填');
    if (!String(body.artifactPattern || body.artifactDir || '').trim()) throw new Error('Jar 产物路径必填');
    if (body.processMode === 'legacy') throw new Error('历史自定义启停命令已停用，请选择 PID 或 systemd 模式');
    if (body.processMode && !['pid', 'systemd'].includes(String(body.processMode))) throw new Error('进程管理模式不合法');
    if (body.serviceRole && !['application', 'gateway'].includes(String(body.serviceRole))) throw new Error('后端服务角色不合法');
  }
}

/**
 * 清洗多行命令文本
 * @param {string} commandText - 命令文本
 * @returns {string} 去空行后的命令文本
 */
function normalizeCommandText(commandText) {
  return String(commandText || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

/**
 * 获取服务器列表
 */
export async function handleListServers(_req, res) {
  try {
    res.json({ success: true, data: await listServers() });
  } catch (error) {
    sendError(res, error);
  }
}

/**
 * 保存服务器展示顺序。
 */
export async function handleReorderServers(req, res) {
  try {
    res.json({ success: true, data: await reorderServers(req.body?.serverIds) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 创建服务器
 */
export async function handleCreateServer(req, res) {
  try {
    validateServerPayload(req.body);
    // #47：SSH 登录成功后才写库，失败返回 422 + {code, details}。
    res.json({ success: true, data: await createServerWithVerification(req.body) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 更新服务器
 */
export async function handleUpdateServer(req, res) {
  try {
    validateServerPayload({ ...req.body, id: req.params.id });
    const server = await updateServerWithVerification(Number(req.params.id), req.body);
    if (!server) return sendError(res, new Error('服务器不存在'), 404);
    invalidateDeployRootScanCache(Number(req.params.id));
    res.json({ success: true, data: server });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 删除服务器
 */
export async function handleDeleteServer(req, res) {
  try {
    const result = await deleteServer(Number(req.params.id), {
      requireEmpty: true,
      cleanupNginx: req.query?.cleanupNginx === '1',
    });
    invalidateDeployRootScanCache(Number(req.params.id));
    res.json({ success: true, data: result });
  } catch (error) {
    sendError(res, error);
  }
}

/**
 * 测试服务器连接
 */
export async function handleTestServer(req, res) {
  try {
    if (!(await getServerWithCredential(Number(req.params.id)))) {
      return sendError(res, new Error('服务器不存在'), 404);
    }
    res.json({ success: true, data: await testSavedServerConnection(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 获取服务器 Nginx 实例列表
 */
export async function handleListNginxInstances(req, res) {
  try {
    res.json({ success: true, data: await listNginxInstances(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 获取服务器前端部署根目录候选。
 */
export async function handleListDeployRootOptions(req, res) {
  try {
    res.json({
      success: true,
      data: await listDeployRootOptions(Number(req.params.id), {
        nginxInstanceId: Number(req.query?.nginxInstanceId || 0),
        excludeTargetId: Number(req.query?.excludeTargetId || 0),
        refresh: String(req.query?.refresh || '') === '1',
      }),
    });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 只读发现服务器宿主机 Nginx 与前端站点。
 */
export async function handleDiscoverServerNginx(req, res) {
  const abortController = new AbortController();
  /** 客户端断开后终止仍在运行的只读 SSH 扫描。 */
  const abortScan = () => abortController.abort(new Error('客户端已取消 Nginx 扫描'));
  /** 仅在响应未正常完成时处理中断。 */
  const handleResponseClose = () => {
    if (!res.writableEnded) abortScan();
  };
  req.on('aborted', abortScan);
  res.on('close', handleResponseClose);
  try {
    res.json({
      success: true,
      data: await discoverServerNginx(Number(req.params.id), {
        useSudo: req.query?.useSudo === undefined ? undefined : String(req.query.useSudo) === '1',
        binaryPath: req.query?.binaryPath ? String(req.query.binaryPath) : '',
        signal: abortController.signal,
      }),
    });
  } catch (error) {
    if (abortController.signal.aborted && !res.headersSent) return;
    sendError(res, error, 400);
  } finally {
    req.off('aborted', abortScan);
    res.off('close', handleResponseClose);
  }
}

/**
 * 创建服务器 Nginx 实例
 */
export async function handleCreateNginxInstance(req, res) {
  try {
    validateNginxInstancePayload(req.body || {});
    const created = await createNginxInstance(Number(req.params.id), req.body || {});
    invalidateDeployRootScanCache(Number(req.params.id));
    res.json({ success: true, data: created });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 更新 Nginx 实例
 */
export async function handleUpdateNginxInstance(req, res) {
  try {
    validateNginxInstancePayload(req.body || {});
    const instance = await updateNginxInstance(Number(req.params.id), req.body || {});
    if (!instance) return sendError(res, new Error('Nginx 实例不存在'), 404);
    invalidateDeployRootScanCache(Number(instance.serverId || 0) || undefined);
    res.json({ success: true, data: instance });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 删除 Nginx 实例
 */
export async function handleDeleteNginxInstance(req, res) {
  try {
    const result = await deleteNginxInstance(Number(req.params.id));
    invalidateDeployRootScanCache();
    res.json({ success: true, data: result });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 获取 Nginx 实例状态
 */
export async function handleGetNginxInstanceStatus(req, res) {
  try {
    res.json({ success: true, data: await getNginxInstanceStatus(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

export async function handleDownloadNginxInstanceArchive(req, res) {
  try {
    const type = req.query.type || 'all';
    const siteIds = String(req.query.siteIds || '').split(',').map((value) => value.trim()).filter(Boolean);
    const revision = String(req.query.revision || '').trim();
    const includeHidden = req.query.includeHidden === 'true';
    const cleanExport = req.query.cleanExport === 'true' || req.query.cleanExport === '1';
    await streamNginxInstanceArchive(Number(req.params.id), type, res, ({ fileName, baseRoot, scriptPath, whitelistCount }) => {
      res.status(200);
      const contentType = type === 'conf' ? 'text/plain; charset=utf-8' : 'application/octet-stream';
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', buildSafeContentDisposition(fileName, `nginx-${req.params.id}.tar.gz`));
      res.setHeader('Content-Encoding', 'identity');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('X-Nginx-Base-Root', encodeURIComponent(baseRoot || ''));
      res.setHeader('X-Nginx-Script-Path', encodeURIComponent(scriptPath || ''));
      if (typeof whitelistCount === 'number') {
        res.setHeader('X-Nginx-Archive-Whitelist-Count', String(whitelistCount));
      }
      res.flushHeaders?.();
    }, { siteIds, revision, includeHidden, cleanExport });
    if (!res.writableEnded) res.end();
  } catch (error) {
    if (res.headersSent) {
      res.destroy(error);
      return;
    }
    sendError(res, error, Number(error?.status || 400));
  }
}

/**
 * 获取托管 Nginx 主配置中的可下载 server 列表。
 */
export async function handleListNginxInstanceArchiveSites(req, res) {
  try {
    res.json({ success: true, data: await getNginxInstanceArchiveSites(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, Number(error?.status || 400));
  }
}

/**
 * 另存为直写：导出托管 Nginx 实例运行包并保存到指定绝对物理路径，实时输出 SSE 进度。
 */
export async function handleSaveNginxInstanceArchive(req, res) {
  const { filePath, type, includeHidden, cleanExport } = req.body;
  if (!filePath) {
    return sendError(res, new Error('缺少保存文件路径'), 400);
  }
  
  let isAborted = false;
  try {
    // 设置响应为分块事件流 (SSE)
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    req.on('aborted', () => {
      isAborted = true;
    });
    res.on('close', () => {
      if (!res.writableEnded) isAborted = true;
    });

    /**
     * 写入运行包保存事件。
     * @param {Object} event - SSE 事件数据
     */
    const writeArchiveEvent = (event) => {
      if (!isAborted) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
        if (typeof res.flush === 'function') {
          res.flush();
        }
      }
    };

    await fs.mkdir(path.dirname(filePath), { recursive: true });
    writeArchiveEvent({ stage: 'preparing', message: '正在创建本地保存目录' });

    const meta = await saveNginxInstanceArchiveToPath(Number(req.params.id), type || 'all', filePath, writeArchiveEvent, () => isAborted, {
      includeHidden: Boolean(includeHidden),
      cleanExport: Boolean(cleanExport),
    });
    
    if (!isAborted) {
      writeArchiveEvent({
        stage: 'finished',
        message: '运行包已保存到本地磁盘',
        finished: true,
        filePath,
        fileName: meta?.fileName || path.basename(filePath),
      });
      res.end();
    }
  } catch (error) {
    if (isAborted) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (!res.headersSent) {
      sendError(res, error, 400);
    } else {
      endArchiveSseWithError(res, error);
    }
  }
}

/**
 * 初始化 Nginx 实例
 */
export async function handleInitNginxInstance(req, res) {
  const instanceId = Number(req.params.id);
  const streamMode = isStreamRequest(req);
  const write = (payload) => {
    const event = { timestamp: new Date().toISOString(), ...payload };
    if (streamMode) writeProgressEvent(res, event);
    return event;
  };
  const emit = {
    stage: (stage, percent, message, detail = '') => write({ type: 'stage', stage, percent, message, detail }),
    log: (level, message, stage = '', source = '') => write({ type: 'log', level, stage, message, ...(source ? { source } : {}) }),
    result: (data) => write({ type: 'result', data }),
    error: (message, stage = '', extra = {}) => write({ type: 'error', stage, message, ...extra }),
  };

  try {
    validateNginxRuntimePayload(req.body || {});
    const { instance } = await getNginxInstanceContext(instanceId);
    if (!instance) {
      res.status(404).json({ success: false, error: 'Nginx 实例不存在' });
      return;
    }
    if (instance.instanceType !== 'managed') {
      res.status(409).json({
        success: false,
        code: 'NGINX_INSTANCE_NOT_MANAGED',
        error: '只有托管 Nginx 实例支持初始化；已接入实例不可初始化',
        message: '只有托管 Nginx 实例支持初始化；已接入实例不可初始化',
      });
      return;
    }

    if (!streamMode) {
      res.json({ success: true, data: await initializeNginxInstanceRuntime(instanceId, req.body || {}, emit) });
      return;
    }
    prepareProgressStream(res);
    const result = await initializeNginxInstanceRuntime(instanceId, req.body || {}, emit);
    emit.result(result);
    if (!res.writableEnded) res.end();
  } catch (error) {
    if (streamMode && res.headersSent) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const extra = {};
      if (error?.code) extra.code = error.code;
      if (error?.details) extra.details = error.details;
      emit.error(errorMsg, '', extra);
      if (!res.writableEnded) res.end();
      return;
    }
    if (error.statusCode === 409 || error.code === 'NGINX_CONFIG_CONFLICT' || error.code === 'NGINX_INSTANCE_NOT_MANAGED' || error.code === 'NGINX_INSTANCE_BUSY') {
      res.status(409).json({
        success: false,
        code: error.code || 'NGINX_CONFIG_CONFLICT',
        message: error.message,
        error: error.message,
        data: error.details || {},
        details: error.details || {},
      });
      return;
    }
    sendError(res, error, 400);
  }
}

/**
 * 更新 Nginx 实例管理脚本与定时任务
 */
export async function handleRefreshNginxInstanceScript(req, res) {
  const instanceId = Number(req.params.id);
  try {
    const data = await refreshNginxInstanceScript(instanceId);
    console.log(`[nginx-runtime] 成功更新 Nginx 实例 ${instanceId} 的管理脚本与定时任务: script=${JSON.stringify(data.script)}, cron=${data.cron?.status}`);
    res.json({ success: true, data });
  } catch (error) {
    if (error.statusCode === 409 || error.code === 'NGINX_INSTANCE_BUSY' || error.code === 'NGINX_INSTANCE_NOT_MANAGED') {
      res.status(409).json({
        success: false,
        code: error.code || 'CONFLICT',
        message: error.message,
        error: error.message,
        data: error.details || {},
        details: error.details || {},
      });
      return;
    }
    if (error.statusCode === 404) {
      res.status(404).json({ success: false, error: error.message, message: error.message });
      return;
    }
    sendError(res, error, error.statusCode || 400);
  }
}

/**
 * 执行 Nginx 实例操作
 */
export async function handleRunNginxInstanceAction(req, res) {
  try {
    res.json({ success: true, data: await runNginxInstanceAction(Number(req.params.id), String(req.params.action || '')) });
  } catch (error) {
    if (error.statusCode === 409 || error.code === 'NGINX_INSTANCE_BUSY') {
      res.status(409).json({
        success: false,
        code: error.code || 'NGINX_INSTANCE_BUSY',
        message: error.message,
        error: error.message,
      });
      return;
    }
    sendError(res, error, 400);
  }
}

/**
 * 获取 Nginx 实例下一个可用端口
 */
export async function handleGetNextNginxInstancePort(req, res) {
  try {
    res.json({
      success: true,
      data: await getNextNginxInstancePort(Number(req.params.id), Number(req.query?.excludeTargetId || 0)),
    });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 获取服务器托管 Nginx 运行时状态
 */
export async function handleGetNginxRuntime(req, res) {
  try {
    res.json({ success: true, data: await getNginxRuntimeStatus(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 初始化服务器托管 Nginx 运行时
 */
export async function handleInitNginxRuntime(req, res) {
  const serverId = Number(req.params.id);
  const streamMode = isStreamRequest(req);
  const write = (payload) => {
    const event = { timestamp: new Date().toISOString(), ...payload };
    if (streamMode) writeProgressEvent(res, event);
    return event;
  };
  const emit = {
    stage: (stage, percent, message, detail = '') => write({ type: 'stage', stage, percent, message, detail }),
    log: (level, message, stage = '', source = '') => write({ type: 'log', level, stage, message, ...(source ? { source } : {}) }),
    result: (data) => write({ type: 'result', data }),
    error: (message, stage = '') => write({ type: 'error', stage, message }),
  };

  try {
    validateNginxRuntimePayload(req.body || {});
    if (!streamMode) {
      res.json({ success: true, data: await initializeNginxRuntime(serverId, req.body || {}, emit) });
      return;
    }
    prepareProgressStream(res);
    const result = await initializeNginxRuntime(serverId, req.body || {}, emit);
    emit.result(result);
    if (!res.writableEnded) res.end();
  } catch (error) {
    if (streamMode) {
      emit.error(error instanceof Error ? error.message : String(error));
      if (!res.writableEnded) res.end();
      return;
    }
    sendError(res, error, 400);
  }
}

/**
 * 执行托管 Nginx 运行时操作
 */
export async function handleRunNginxRuntimeAction(req, res) {
  try {
    res.json({ success: true, data: await runNginxRuntimeAction(Number(req.params.id), String(req.params.action || '')) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 获取托管 Nginx 下一个可用端口
 */
export async function handleGetNextNginxRuntimePort(req, res) {
  try {
    res.json({
      success: true,
      data: await getNextNginxRuntimePort(Number(req.params.id), Number(req.query?.excludeTargetId || 0)),
    });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 获取部署目标列表
 */
export async function handleListTargets(req, res) {
  try {
    res.json({ success: true, data: await listTargets(req.query || {}) });
  } catch (error) {
    sendError(res, error);
  }
}

/**
 * 获取中央服务运行指标。
 * @description 汇总接口耗时分位、GitLab/SSH 外部依赖耗时与失败、缓存命中与后台队列状态，用于定位卡顿来源；
 * 仅包含路由模板与聚合数值，不含业务 ID、参数或凭据。
 */
export async function handleGetRuntimeMetrics(_req, res) {
  try {
    const db = await getDeployDb();
    const schedulerStats = deployTaskScheduler.getStats();
    res.json({
      success: true,
      data: getMetricsSnapshot({
        deployTasks: {
          running: schedulerStats.runningCount,
          ...schedulerStats,
        },
        buildLimiter: getBuildLimiterStats(),
        sseEvents: getDeployEventStats(),
        commitMetaHydration: getCommitMetaHydrationStats(),
        backendStatusCache: getBackendStatusCacheStats(),
        progressStream: getProgressStreamStats(),
        sseReadySnapshotCache: sseReadySnapshotCache.getStats(),
        sqlite: { journalMode: db.prepare('PRAGMA journal_mode').get()?.journal_mode || 'unknown' },
      }),
    });
  } catch (error) {
    sendError(res, error);
  }
}

/**
 * 构建当前团队运行中的部署目标聚合快照批次。
 * @returns {Promise<{items: Object[], checkedAt: string}>}
 */
export async function buildTeamRuntimeSnapshotBatch() {
  const currentTeamId = getRequestTeamId();
  const targetIndex = await listTargetRuntimeIndex();
  const inMemorySnapshots = [];
  deployTasksByTargetId.forEach((task, targetId) => {
    if (!task.completed && (!task.teamId || task.teamId === currentTeamId)) {
      inMemorySnapshots.push(serializeDeployTaskRuntime({ ...task, targetId: Number(targetId) }));
    }
  });

  const centralOperations = await listActiveCentralDeployOperations();
  const items = mergeDeployRuntimeSnapshots({
    targetIds: targetIndex.map((target) => target.id),
    inMemorySnapshots,
    centralOperations,
  });
  return {
    items,
    checkedAt: new Date().toISOString(),
  };
}

setDeployRuntimeSnapshotResolver(() => buildTeamRuntimeSnapshotBatch());

/** SSE 建连时的运行态快照短缓存，避免重连风暴时每个连接都现算一次。 */
const sseReadySnapshotCache = createRuntimeSnapshotCache();

/** 聚合当前团队全部运行中的部署目标快照。 */
export async function handleListTargetRuntimeSnapshots(_req, res) {
  try {
    res.json({
      success: true,
      data: await buildTeamRuntimeSnapshotBatch(),
    });
  } catch (error) {
    sendError(res, error);
  }
}

/**
 * 建立部署模块实时事件流（SSE），用于推送运行态快照与多用户增量变更。
 * @param {Object} req - Express 请求对象
 * @param {Object} res - Express 响应对象
 */
export async function handleDeployEvents(req, res) {
  const teamId = getRequestTeamId();

  /** 写入一条标准 SSE 事件帧 */
  const writeSseEvent = (eventName, payload) => {
    if (res.writableEnded || res.destroyed) return;
    const id = Number.isFinite(payload?.revision) ? payload.revision : getDeployEventRevision(teamId);
    res.write(`id: ${id}\nevent: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  let unsubscribe;
  try {
    unsubscribe = subscribeDeployEvents({
      teamId,
      onEvent: (eventName, payload) => writeSseEvent(eventName, payload),
      close: () => {
        if (!res.writableEnded && !res.destroyed) res.end();
      },
    });
  } catch (error) {
    sendError(res, error, Number(error?.status || 503));
    return;
  }

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let cleaned = false;
  const heartbeatTimer = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(': heartbeat\n\n');
  }, 25_000);
  heartbeatTimer.unref?.();

  /** 清理 SSE 订阅与心跳定时器 */
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeatTimer);
    unsubscribe?.();
  };
  req.once('aborted', cleanup);
  res.once('close', cleanup);
  res.once('finish', cleanup);

  try {
    const runtime = await sseReadySnapshotCache.get(teamId, getDeployEventRevision(teamId), () => buildTeamRuntimeSnapshotBatch());
    if (!cleaned) {
      writeSseEvent('ready', {
        revision: getDeployEventRevision(teamId),
        domains: [],
        targetIds: [],
        runtime,
        timestamp: new Date().toISOString(),
      });
    }
  } catch {
    if (!cleaned) {
      writeSseEvent('ready', {
        revision: getDeployEventRevision(teamId),
        domains: [],
        targetIds: [],
        timestamp: new Date().toISOString(),
      });
    }
  }
}

/**
 * 在物理目录校验保护下创建或更新部署目标。
 */
async function saveWithVerifiedTargetRoot(payload, current, save) {
  const previousRoot = normalizePosixAbsPath(current?.deployRoot || '');
  const nextRoot = normalizePosixAbsPath(payload.deployRoot);
  const previousIdentity = current ? resolveEffectiveTargetIdentity({}, current) : null;
  const nextIdentity = resolveEffectiveTargetIdentity(payload, current);
  const mainStateChanged = Boolean(previousIdentity && previousIdentity.isMain !== nextIdentity.isMain);
  if (
    current
    && previousRoot === nextRoot
    && Number(current.serverId) === Number(payload.serverId)
    && (current.projectType || 'frontend') === nextIdentity.projectType
    && !mainStateChanged
  ) {
    return save();
  }
  const server = await getServerWithCredential(Number(payload.serverId));
  if (!server) throw new Error('部署服务器不存在，请先新增独立服务器');
  const backend = nextIdentity.projectType === 'backend';
  const instance = backend ? null : await getNginxInstance(Number(payload.nginxInstanceId));
  const useSudo = Boolean(instance?.useSudo ?? server.useSudo);
  const target = {
    id: current?.id,
    projectType: nextIdentity.projectType,
    serverId: server.id,
    deployRoot: nextRoot,
    applicationKind: nextIdentity.applicationKind,
    projectName: nextIdentity.projectName,
    projectDescription: nextIdentity.projectDescription,
  };
  return withVerifiedDeployRoot(server, target, getRequestTeamId(), useSudo, save, getTestHooks()?.withSsh);
}

export async function handleCreateTarget(req, res) {
  try {
    await validateTargetPayload(req.body);
    const isBackend = req.body.projectType === 'backend';
    const created = await saveWithVerifiedTargetRoot(req.body, null, () => createTarget({
      ...req.body,
      managedByPipelineId: null,
      originTargetId: null,
      projectSource: req.body.projectSource === 'gitlab' ? 'gitlab' : 'ops',
      envName: req.body.envName || '测试',
      installCommand: normalizeCommandText(req.body.installCommand) || (isBackend ? '' : 'pnpm install'),
      buildCommand: normalizeCommandText(req.body.buildCommand) || (isBackend ? '' : 'pnpm build'),
      buildMemoryMb:
        req.body.buildMemoryMb !== undefined
          ? Math.min(Math.max(0, Math.floor(Number(req.body.buildMemoryMb || 0) || 0)), 65536)
          : 0,
      artifactDir: req.body.artifactDir || '',
      preserveSubDirs: req.body.preserveSubDirs || '',
      nginxSiteManaged: Boolean(req.body.nginxSiteManaged),
      listenPort: req.body.listenPort ? Number(req.body.listenPort) : 0,
      serverName: req.body.serverName || '_',
      enableNginxTest: Boolean(req.body.enableNginxTest),
      enableNginxReload: Boolean(req.body.enableNginxReload),
    }, { requireIndependentRoot: true }));
    publishDeployEvent({ teamId: getRequestTeamId(), domains: ['targets'], targetIds: [created.id] });
    res.json({
      success: true,
      data: created,
    });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 更新部署目标
 */
export async function handleUpdateTarget(req, res) {
  let releaseTargetLease;
  try {
    await validateTargetPayload(req.body);
    const targetId = Number(req.params.id);
    releaseTargetLease = await acquireTargetLease(getRequestContext(), targetId);
    const current = await getTarget(targetId);
    if (!current) return sendError(res, new Error('部署目标不存在'), 404);
    if (!String(req.body.expectedUpdatedAt || '').trim()) {
      return sendError(res, Object.assign(new Error('缺少部署目标配置版本，请刷新后重新编辑'), { code: 'target_config_version_required' }), 428);
    }
    if (req.body.expectedUpdatedAt !== current.updatedAt) {
      return sendError(res, Object.assign(new Error('部署目标配置已被修改，请重新打开并核对后保存'), { code: 'target_config_changed' }), 409);
    }
    const prevContext = await getTargetContext(targetId).catch(() => null);
    const isBackend = req.body.projectType === 'backend';
    const save = () => saveWithVerifiedTargetRoot(req.body, current, () => updateTarget(targetId, {
      ...req.body,
      projectSource: req.body.projectSource === 'gitlab' ? 'gitlab' : 'ops',
      envName: req.body.envName || prevContext?.target?.envName || '测试',
      installCommand: normalizeCommandText(req.body.installCommand) || (isBackend ? '' : 'pnpm install'),
      buildCommand: normalizeCommandText(req.body.buildCommand) || (isBackend ? '' : 'pnpm build'),
      buildMemoryMb:
        req.body.buildMemoryMb !== undefined
          ? Math.min(Math.max(0, Math.floor(Number(req.body.buildMemoryMb || 0) || 0)), 65536)
          : undefined,
      artifactDir: req.body.artifactDir || '',
      preserveSubDirs: req.body.preserveSubDirs || '',
      nginxSiteManaged: Boolean(req.body.nginxSiteManaged),
      listenPort: req.body.listenPort ? Number(req.body.listenPort) : 0,
      serverName: req.body.serverName || '_',
      enableNginxTest: Boolean(req.body.enableNginxTest),
      enableNginxReload: Boolean(req.body.enableNginxReload),
    }, { requireIndependentRoot: true }));
    const target = await (releaseTargetLease.run ? releaseTargetLease.run(save) : save());
    if (!target) return sendError(res, new Error('部署目标不存在'), 404);
    // 异步维护远端备份状态：修改路径/服务器时标记旧目录退役；修改保留策略时同步 target.json
    if (prevContext?.target && prevContext.target.projectType !== 'backend') {
      const prevRoot = normalizePosixAbsPath(prevContext.target.deployRoot || '');
      const nextRoot = normalizePosixAbsPath(target.deployRoot || '');
      const rootOrServerChanged =
        prevRoot !== nextRoot || Number(prevContext.target.serverId) !== Number(target.serverId);
      if (rootOrServerChanged) {
        // 切换服务器时立即失效旧回滚引用和固定仓；同服务器迁移按真实目录校验备份和固定仓的归属（#63）
        const serverChanged = Number(prevContext.target.serverId) !== Number(target.serverId);
        if (serverChanged) {
          await clearAllTargetBackupReferences(target.id).catch(() => {});
          await updateTargetStateRoot(target.id, '').catch(() => {});
        }
        scheduleRetireTargetBackupState(prevContext, {
          reason: 'root-changed',
          nextDeployRoot: serverChanged ? '' : nextRoot,
          nextTargetId: target.id,
        });
      } else if (target.projectType !== 'backend') {
        const retentionChanged =
          prevContext.target.backupKeepCount !== target.backupKeepCount ||
          prevContext.target.backupMaxSizeMb !== target.backupMaxSizeMb ||
          prevContext.target.backupTtlDays !== target.backupTtlDays ||
          prevContext.target.uploadStrategy !== target.uploadStrategy ||
          Number(prevContext.target.nginxInstanceId || 0) !== Number(target.nginxInstanceId || 0);
        if (retentionChanged) {
          getTargetContext(target.id)
            .then((nextContext) => scheduleSyncTargetRetentionMeta(nextContext))
            .catch(() => {});
        }
      }
    }
    /** 进程模式、端口、运行目录等配置变化后，旧的状态探测结果不再可信 */
    invalidateBackendStatus(getRequestTeamId(), target.id);
    publishDeployEvent({ teamId: getRequestTeamId(), domains: ['targets', 'backend-status'], targetIds: [target.id] });
    res.json({ success: true, data: target });
  } catch (error) {
    sendError(res, error, 400);
  } finally {
    releaseTargetLease?.();
  }
}

/**
 * 删除部署目标
 */
export async function handleDeleteTarget(req, res) {
  let releaseTargetLease;
  try {
    const targetId = Number(req.params.id);
    releaseTargetLease = await acquireTargetLease(getRequestContext(), targetId);
    const prevContext = await getTargetContext(targetId).catch(() => null);
    const result = await deleteTarget(targetId);
    if (result?.deletedTargets > 0 && prevContext?.target && prevContext.target.projectType !== 'backend') {
      scheduleRetireTargetBackupState(prevContext, { reason: 'target-deleted' });
    }
    invalidateBackendStatus(getRequestTeamId(), targetId);
    publishDeployEvent({ teamId: getRequestTeamId(), domains: ['targets', 'records', 'backend-status'], targetIds: [targetId] });
    res.json({ success: true, data: result });
  } catch (error) {
    sendError(res, error);
  } finally {
    releaseTargetLease?.();
  }
}

/**
 * 获取部署目标的清理预览数据。
 */
export async function handleGetTargetCleanupPreview(req, res) {
  try {
    const targetId = Number(req.params.id);
    const { target, server, nginxInstance } = await getTargetContext(targetId);
    if (!target) return sendError(res, new Error('部署目标不存在'), 404);
    if (target.projectType === 'backend') {
      return res.json({
        success: true,
        data: {
          realRoot: target.deployRoot,
          configuredRoot: target.deployRoot,
          riskLevel: 'ok',
          riskReason: '',
          manifestFound: false,
          willReplaceOrClean: [],
          protected: [],
          reserved: [],
          unknown: [],
          isSharedRoot: false,
          scopeFingerprint: '',
          matchesConfirmed: false,
          lastConfirmedAt: '',
          lastConfirmedBy: '',
          scopeDiff: {
            addedProtected: [],
            addedUnknown: [],
            removedItems: [],
            hasChanges: false,
          },
        },
      });
    }

    const deployUseSudo = resolveEffectiveDeploySudo(server, nginxInstance);
    const testHooks = getTestHooks();
    const effectiveWithSsh = testHooks?.withSsh || withSsh;
    let otherRealRootsMap = new Map();
    const probe = await effectiveWithSsh(server, async (conn) => {
      try {
        const physicalTargets = await listPhysicalServerTargets({ serverId: target.serverId });
        const otherTargets = physicalTargets.filter(
          (t) => Number(t.id) !== Number(target.id) && t.projectType !== 'backend' && t.deployRoot
        );
        if (otherTargets.length > 0) {
          const otherPaths = otherTargets.map((t) => t.deployRoot);
          const detectedOthers = await batchDetectRealRoots(conn, otherPaths, deployUseSudo).catch(() => otherPaths);
          otherTargets.forEach((t, i) => {
            otherRealRootsMap.set(t.id, detectedOthers[i]);
          });
        }
      } catch (error) {
        console.warn(`[Deploy] 查询物理服务器同宿主目标失败，降级使用配置路径：${error.message || error}`);
      }
      return detectDeployRoot(conn, target.deployRoot, deployUseSudo, {
        ensureDir: false,
        nginxInstance,
        otherTargetRoots: [...otherRealRootsMap.values()],
        pinnedStateRoot: target.stateRoot || '',
      });
    });

    const realRoot = probe.realRoot || target.deployRoot;
    const nginxPaths = resolveNginxPaths(nginxInstance, target);
    const risk = classifyDeployRootRisk(realRoot, { ...nginxPaths, nginxPaths });

    let allServerTargets = [];
    try {
      allServerTargets = await listPhysicalServerTargets({ serverId: target.serverId });
    } catch (error) {
      console.warn(`[Deploy] 查询物理服务器部署目标失败，降级使用逻辑服务器目标：${error.message || error}`);
      allServerTargets = await listTargets({ serverId: target.serverId });
    }
    const isSharedRoot = isSharedDeployRoot({ target, allServerTargets, nginxInstance });

    const protectedDetails = await resolveProtectedEntriesWithDetails(target, {
      currentRealRoot: realRoot,
      realRootsByTargetId: otherRealRootsMap,
    });
    const protectedSet = new Set(protectedDetails.allProtected);
    const reservedSet = new Set(RESERVED_DEPLOY_ENTRIES);

    if (probe.exists === false) {
      return res.json({
        success: true,
        data: {
          realRoot,
          configuredRoot: target.deployRoot,
          riskLevel: risk.level,
          riskReason: risk.reason,
          manifestFound: false,
          willReplaceOrClean: [],
          protected: protectedDetails.protectedList,
          reserved: [],
          unknown: [],
          isSharedRoot,
          scopeFingerprint: '',
          matchesConfirmed: false,
          lastConfirmedAt: target.cleanupConfirmedAt || '',
          lastConfirmedBy: target.cleanupConfirmedBy || '',
          scopeDiff: {
            addedProtected: [],
            addedUnknown: [],
            removedItems: [],
            hasChanges: false,
          },
        },
      });
    }

    const existingNames = probe.existingNames || [];
    const manifestTopList = manifestTopNames(probe.manifestText);
    const manifestFound = Boolean(probe.manifestText && probe.manifestText.trim());

    // willReplaceOrClean = 上次清单里的顶层名 ∩ 已存在 − 保护
    const willReplaceOrClean = manifestTopList.filter(
      (name) => existingNames.includes(name) && !protectedSet.has(name) && !reservedSet.has(name)
    );
    const replaceOrCleanSet = new Set(willReplaceOrClean);

    // reserved = 系统保留项
    const reserved = existingNames.filter((name) => reservedSet.has(name));

    // unknown = 未识别项：existing − protected − reserved − willReplaceOrClean
    const unknown = existingNames.filter(
      (name) => !protectedSet.has(name) && !reservedSet.has(name) && !replaceOrCleanSet.has(name)
    );

    const currentScope = {
      protected: protectedDetails.allProtected,
      unknown,
    };
    const scopeFingerprint = computeCleanupScopeFingerprint(realRoot, protectedDetails.allProtected, unknown);

    let lastConfirmedScope = null;
    if (target.cleanupConfirmedScope) {
      try {
        lastConfirmedScope = typeof target.cleanupConfirmedScope === 'string'
          ? JSON.parse(target.cleanupConfirmedScope)
          : target.cleanupConfirmedScope;
      } catch {}
    }

    const matchesConfirmed = Boolean(target.cleanupConfirmedFingerprint && target.cleanupConfirmedFingerprint === scopeFingerprint);
    const scopeDiff = diffCleanupScope(currentScope, lastConfirmedScope);

    res.json({
      success: true,
      data: {
        realRoot,
        configuredRoot: target.deployRoot,
        riskLevel: risk.level,
        riskReason: risk.reason,
        manifestFound,
        willReplaceOrClean,
        protected: protectedDetails.protectedList,
        reserved,
        unknown,
        isSharedRoot,
        scopeFingerprint,
        matchesConfirmed,
        lastConfirmedAt: target.cleanupConfirmedAt || '',
        lastConfirmedBy: target.cleanupConfirmedBy || '',
        scopeDiff,
      },
    });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 获取发布记录列表
 */
export async function handleListRecords(req, res) {
  try {
    res.json({ success: true, data: await listRecords({ ...(req.query || {}), gitlabToken: getGitlabTokenFromRequest(req), gitlabHost: getGitlabHostFromRequest(req) }) });
  } catch (error) {
    sendError(res, error);
  }
}

/**
 * 获取发布记录详情
 */
export async function handleGetRecord(req, res) {
  try {
    const record = await getRecord(Number(req.params.id), {
      gitlabToken: getGitlabTokenFromRequest(req),
      gitlabHost: getGitlabHostFromRequest(req),
      scheduleCommitHydration: true,
    });
    if (!record) return sendError(res, new Error('发布记录不存在'), 404);
    res.json({ success: true, data: record });
  } catch (error) {
    sendError(res, error);
  }
}

/**
 * 读取 Nginx 配置文件
 */
export async function handleReadNginxConfig(req, res) {
  try {
    res.json({ success: true, data: await readNginxConfig(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 保存 Nginx 配置文件
 * 可选 expectedSha256：线上已被他人修改时返回 409 NGINX_CONF_CHANGED；
 * 可选 restoredFrom：从历史版本恢复时的备份文件名，只写入审计。
 */
export async function handleSaveNginxConfig(req, res) {
  try {
    const body = req.body || {};
    const restoredFrom = typeof body.restoredFrom === 'string' && /^[^/\\\u0000-\u001f]{1,255}$/.test(body.restoredFrom) ? body.restoredFrom : '';
    const data = await saveNginxConfig(Number(req.params.id), {
      content: typeof body.content === 'string' ? body.content : '',
      reload: body.reload,
      expectedSha256: typeof body.expectedSha256 === 'string' && /^[a-f0-9]{64}$/i.test(body.expectedSha256) ? body.expectedSha256 : '',
    });
    res.locals.auditExtra = {
      ...(restoredFrom ? { restoredFrom } : {}),
      ...(data?.backupPath ? { backupPath: data.backupPath } : {}),
      ...(data?.sha256 ? { sha256: data.sha256 } : {}),
      skipped: Boolean(data?.skipped),
    };
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 列出 Nginx 配置文件历史备份
 */
export async function handleListNginxConfigHistory(req, res) {
  try {
    res.json({ success: true, data: await listNginxConfigHistory(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 读取单个 Nginx 配置历史备份
 */
export async function handleReadNginxConfigHistoryItem(req, res) {
  try {
    res.json({ success: true, data: await readNginxConfigHistoryItem(Number(req.params.id), String(req.params.name || '')) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 执行 Nginx 配置文件校验
 */
export async function handleTestNginx(req, res) {
  try {
    res.json({ success: true, data: await testTargetNginx(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 同步部署目标托管 Nginx 站点配置
 */
export async function handleSyncTargetNginxSite(req, res) {
  try {
    const force = Boolean(req.body?.force);
    const expectedSha256 = req.body?.expectedSha256 ? String(req.body.expectedSha256) : null;
    res.json({ success: true, data: await syncTargetNginxSite(Number(req.params.id), { force, expectedSha256 }) });
  } catch (error) {
    if (error.statusCode === 409 || error.code === 'NGINX_SITE_CONFLICT') {
      res.status(409).json({
        success: false,
        code: 'NGINX_SITE_CONFLICT',
        message: error.message,
        data: error.details || {},
      });
      return;
    }
    sendError(res, error, 400);
  }
}

/**
 * 执行部署
 */
export async function handleDeployTarget(req, res) {
  const targetId = Number(req.params.id);
  if (!targetId) {
    sendError(res, new Error('部署目标 ID 无效'), 400);
    return;
  }
  const runningTask = deployTasksByTargetId.get(targetId);
  const streamMode = isStreamRequest(req);
  if (runningTask) {
    if (runningTask.action !== 'deploy' || req.body?.requireNewTask === true) {
      sendDeployTargetBusy(res, runningTask, 'deploy');
      return;
    }
    await sendDeployTaskProgress(req, res, runningTask, streamMode);
    return;
  }
  if (!deployTaskScheduler.canAcceptTask()) {
    sendDeployLimitConflict(res);
    return;
  }

  let task;
  try {
    task = await createDeployTask(targetId, 'deploy', req.body || {});
  } catch (error) {
    sendError(res, error, Number(error?.status || 409));
    return;
  }
  const emit = createProgressEmitter(task);
  try {
    startDeployTask(task, () => deployTarget(targetId, { ...(req.body || {}), signal: task.controller.signal }, emit), emit);
  } catch (scheduleError) {
    await cleanupAndRespondScheduleError(task, scheduleError, res);
    return;
  }
  if (!streamMode) {
    try {
      res.json({ success: true, data: await task.promise });
    } catch (error) {
      sendError(res, error, 400);
    }
    return;
  }
  await sendDeployTaskProgress(req, res, task, streamMode);
}

/**
 * 供发布编排等扩展控制器复用的单目标调度与进度流入口。
 * @param {Object} req - Express 请求
 * @param {Object} res - Express 响应
 * @param {{ targetId: number, action: string, body?: Object, runner: (signal: AbortSignal, emit: Object) => Promise<Object> }} options - 执行配置
 */
export async function executeScheduledTargetTask(req, res, { targetId, action, body = {}, runner }) {
  const numericTargetId = Number(targetId);
  if (!numericTargetId) {
    sendError(res, new Error('部署目标 ID 无效'), 400);
    return;
  }
  const runningTask = deployTasksByTargetId.get(numericTargetId);
  const streamMode = isStreamRequest(req);
  if (runningTask) {
    if (runningTask.action !== action) {
      sendDeployTargetBusy(res, runningTask, action);
      return;
    }
    await sendDeployTaskProgress(req, res, runningTask, streamMode);
    return;
  }
  if (!isLightweightDeployAction(action) && !deployTaskScheduler.canAcceptTask()) {
    sendDeployLimitConflict(res);
    return;
  }
  let task;
  try {
    task = await createDeployTask(numericTargetId, action, body);
  } catch (error) {
    sendError(res, error, Number(error?.status || 409));
    return;
  }
  const emit = createProgressEmitter(task);
  try {
    startDeployTask(task, () => runner(task.controller.signal, emit), emit);
  } catch (scheduleError) {
    await cleanupAndRespondScheduleError(task, scheduleError, res);
    return;
  }
  if (!streamMode) {
    try {
      res.json({ success: true, data: await task.promise });
    } catch (error) {
      sendError(res, error, Number(error?.status || error?.statusCode || 400));
    }
    return;
  }
  await sendDeployTaskProgress(req, res, task, streamMode);
}

/**
 * 供批量编排在后台直接通过统一调度器投递单目标任务。
 * @param {{ targetId: number, action: string, body?: Object, runner: (signal: AbortSignal, emit: Object) => Promise<Object> }} options - 任务参数
 * @returns {Promise<{ task: Object, promise: Promise<Object> }>} 任务句柄与执行 Promise
 */
export async function scheduleBackgroundTargetTask({ targetId, action, body = {}, runner }) {
  const numericTargetId = Number(targetId);
  const runningTask = deployTasksByTargetId.get(numericTargetId);
  if (runningTask) {
    throw new DeployTargetBusyError(numericTargetId, runningTask, '', action);
  }
  if (!isLightweightDeployAction(action) && !deployTaskScheduler.canAcceptTask()) {
    throw new DeployQueueFullError(deployTaskScheduler.maxRunning, deployTaskScheduler.maxQueued);
  }
  const task = await createDeployTask(numericTargetId, action, body);
  const emit = createProgressEmitter(task);
  const promise = startDeployTask(task, () => runner(task.controller.signal, emit), emit);
  return { task, promise };
}

/**
 * 读取指定部署目标运行中的实时任务快照（供批量抽屉查看单项进度）。
 * @param {number} targetId - 部署目标 ID
 * @returns {Object|null} 序列化后的实时任务或 null
 */
export function getActiveTargetTaskSnapshot(targetId) {
  const task = deployTasksByTargetId.get(Number(targetId));
  return task ? serializeDeployTask(task) : null;
}

/** 从请求头或查询参数提取 GitLab Token（供扩展控制器复用）。 */
export function extractGitlabTokenFromRequest(req) {
  return getGitlabTokenFromRequest(req);
}

/** 查询指定任务的持久化终态，连接丢失后不重新发起部署。 */
export async function handleGetDeployTaskReconciliation(req, res) {
  try {
    const data = await getDeployTaskReconciliation(req.params.id, req.params.taskId);
    if (!data) { sendError(res, new Error('部署任务不存在'), 404); return; }
    const live = deployTasksByTargetId.get(data.targetId);
    res.json({ success: true, data: live?.persistentId === data.taskId ? serializeDeployTask(live) : data });
  } catch (error) { sendError(res, error); }
}

/**
 * 读取部署目标运行中的发布进度
 */
export async function handleGetTargetDeployProgress(req, res) {
  const targetId = Number(req.params.id);
  const task = deployTasksByTargetId.get(targetId);

  // 1. 有任务且（无 taskId 或 taskId 匹配）-> 正常输出进度
  if (task && (!req.query.taskId || String(task.persistentId) === String(req.query.taskId))) {
    await sendDeployTaskProgress(req, res, task, isStreamRequest(req));
    return;
  }

  // 2. 流式请求或带 taskId 查询参数但没有对应任务 -> 保持 404
  if (isStreamRequest(req) || req.query.taskId) {
    sendError(res, new Error('该部署目标当前没有运行中的发布任务'), 404);
    return;
  }

  // 3. 非流式、无 taskId、没任务：
  // targetId 非法（非正整数）按 404 处理并注明
  if (!Number.isInteger(targetId) || targetId <= 0) {
    sendError(res, new Error('部署目标不存在'), 404);
    return;
  }

  try {
    const target = await getTarget(targetId);
    if (!target) {
      sendError(res, new Error('部署目标不存在'), 404);
      return;
    }
    const centralOperations = await listActiveCentralDeployOperations().catch(() => []);
    const activeSnapshots = mergeDeployRuntimeSnapshots({
      targetIds: [targetId],
      inMemorySnapshots: [],
      centralOperations,
    });
    if (activeSnapshots.length > 0) {
      res.json({ success: true, data: activeSnapshots[0] });
      return;
    }
    res.json({ success: true, data: serializeIdleDeployTask(targetId) });
  } catch (error) {
    sendError(res, error);
  }
}

/**
 * 停止部署目标运行中的发布任务
 */
export async function handleStopDeployTarget(req, res) {
  const targetId = Number(req.params.id);
  const context = getRequestContext();
  const task = deployTasksByTargetId.get(targetId);
  if (!task || task.teamId !== getRequestTeamId()) {
    sendError(res, new Error('该部署目标当前没有运行中的发布任务'), 404);
    return;
  }
  const expectedTaskId = Number(req.body?.taskId);
  if (!Number.isSafeInteger(expectedTaskId) || expectedTaskId !== task.persistentId) {
    sendError(res, Object.assign(new Error('正在查看的任务已结束或已切换，请刷新任务状态'), { code: 'target_task_changed' }), 409);
    return;
  }
  const isOwner = Boolean(task.actorUserId && task.actorUserId === context.userId);
  const isWorkspaceAdmin = isDeployWorkspaceAdmin(context);
  if (!isOwner && !isWorkspaceAdmin && !(await resolveSystemAdminAccess(req)).isSystemAdmin) {
    sendError(res, new Error('仅任务发起人、工作区管理员或系统管理员可以停止该任务'), 403);
    return;
  }
  const isQueued = Boolean(task.queued || task.currentStage === 'queued');
  if (!isQueued && !['deploy', 'promoteSync', 'promoteRebuild', 'openapi'].includes(task.action)) {
    sendError(res, new Error('当前任务不支持停止'), 400);
    return;
  }
  if (!STOPPABLE_DEPLOY_STAGE_KEYS.has(task.currentStage)) {
    sendError(res, new Error('上传产物后不可停止当前发布任务'), 400);
    return;
  }
  if (deployTasksByTargetId.get(targetId) !== task || task.completed) {
    sendError(res, Object.assign(new Error('正在查看的任务已结束，请刷新任务状态'), { code: 'target_task_changed' }), 409);
    return;
  }
  const stopReason = isOwner ? '用户已停止发布任务' : isWorkspaceAdmin
    ? '工作区管理员已停止发布任务'
    : '系统管理员已停止发布任务';
  task.controller.abort(new DeployStoppedError(stopReason));
  res.json({ success: true, data: serializeDeployTask(task) });
}

/**
 * 执行发布记录恢复类任务。
 * @param {Object} req - Express 请求对象
 * @param {Object} res - Express 响应对象
 * @param {'rollback'|'undoRollback'} action - 恢复操作类型
 * @param {(recordId: number, body: Object, emit: Object) => Promise<Object>} runner - 任务执行器
 */
async function handleRestoreRecordTask(req, res, action, runner) {
  const recordId = Number(req.params.id);
  if (!recordId) {
    sendError(res, new Error('发布记录 ID 无效'), 400);
    return;
  }
  let sourceRecord = null;
  try {
    sourceRecord = await getRecord(recordId);
    if (!sourceRecord) throw new Error('发布记录不存在');
    if (action === 'rollback' && !sourceRecord.canRollback) throw new Error('该记录当前不可回滚');
    if (action === 'undoRollback' && !sourceRecord.canUndoRollback) throw new Error('该记录当前不可撤销回滚');
  } catch (error) {
    sendError(res, error, 400);
    return;
  }

  const runningTask = deployTasksByTargetId.get(sourceRecord.targetId);
  if (runningTask) {
    sendDeployTargetBusy(res, runningTask, action);
    return;
  }

  const streamMode = isStreamRequest(req);
  let task;
  try {
    task = await createDeployTask(sourceRecord.targetId, action, req.body || {});
  } catch (error) {
    sendError(res, error, Number(error?.status || 409));
    return;
  }
  const emit = createProgressEmitter(task);
  try {
    startDeployTask(task, () => runner(recordId, { ...(req.body || {}), signal: task.controller.signal }, emit), emit);
  } catch (scheduleError) {
    await cleanupAndRespondScheduleError(task, scheduleError, res);
    return;
  }
  if (!streamMode) {
    try {
      res.json({ success: true, data: await task.promise });
    } catch (error) {
      sendError(res, error, 400);
    }
    return;
  }
  await sendDeployTaskProgress(req, res, task, streamMode);
}

/**
 * 回滚发布记录
 */
export async function handleRollbackRecord(req, res) {
  await handleRestoreRecordTask(req, res, 'rollback', rollbackRecord);
}

/**
 * 撤销回滚发布记录
 */
export async function handleUndoRollbackRecord(req, res) {
  await handleRestoreRecordTask(req, res, 'undoRollback', undoRollbackRecord);
}

/**
 * 备份/下载数据库 SQLite 文件
 */
export async function handleBackupDb(_req, res) {
  try {
    res.download(DEPLOY_DB_PATH, 'deploy.sqlite');
  } catch (error) {
    sendError(res, error, 500);
  }
}

/**
 * 恢复/覆盖本地数据库 SQLite 文件
 */
export async function handleRestoreDb(req, res) {
  try {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return sendError(res, new Error('无效的数据库文件内容'), 400);
    }
    
    console.log(`[restore] 准备覆盖本地数据库，文件大小: ${req.body.length} 字节`);
    
    // 1. 关闭现有数据库连接释放文件锁
    closeDeployDb();
    
    // 2. 覆盖写入本地的 SQLite 数据库文件
    await fs.writeFile(DEPLOY_DB_PATH, req.body);
    console.log('[restore] 本地数据库文件已覆盖写入完成');
    
    // 3. 重新打开并初始化数据库连接
    await getDeployDb();
    console.log('[restore] 数据库连接已重新初始化成功');
    
    res.json({ success: true, message: '数据库恢复同步成功' });
  } catch (error) {
    console.error('[restore] 还原数据库时出错:', error);
    sendError(res, error, 500);
  }
}

/** 兼容旧客户端实时代理请求的中断控制器。 */
const activeUpdateAbortControllers = new Set();

/**
 * 注册更新下载 AbortController。
 * @param {AbortController} controller - 取消控制器
 * @returns {() => void} 取消注册函数
 */
function trackUpdateAbortController(controller) {
  activeUpdateAbortControllers.add(controller);
  return () => activeUpdateAbortControllers.delete(controller);
}

/**
 * 中断所有正在进行的更新下载、预下载和代理缓存写入。
 * @param {string} reason - 中断原因
 */
export function abortAppUpdateTransfers(reason = 'shutdown') {
  for (const controller of activeUpdateAbortControllers) {
    controller.abort(reason);
  }
  activeUpdateAbortControllers.clear();
  updateAssetCacheManager.abortAll();
}

/**
 * 构建 GitHub Release Asset 的下载与缓存状态地址。
 * @param {object} asset - 缓存资源元数据
 * @param {boolean} cacheAware - 客户端是否理解缓存准备状态
 * @returns {{ downloadUrl: string, cacheStatusUrl: string }} 相对接口地址
 */
function buildGithubUpdateAssetUrls(asset, cacheAware) {
  const query = new URLSearchParams({
    assetId: String(asset.assetId),
    filename: String(asset.filename),
  });
  if (cacheAware) query.set('cacheAware', '1');
  return {
    downloadUrl: `/deploy-api/app-update/download-asset?${query.toString()}`,
    cacheStatusUrl: `/deploy-api/app-update/cache-status?assetId=${encodeURIComponent(asset.assetId)}&filename=${encodeURIComponent(asset.filename)}`,
  };
}

/**
 * 将更新资源相对路径转换为当前内网 API 的绝对地址。
 * @param {object} req Express 请求
 * @param {string} resourcePath 资源相对路径
 * @returns {string} 绝对下载地址
 */
function buildAbsoluteAppUpdateUrl(req, resourcePath) {
  const forwardedProtocol = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim();
  const protocol = forwardedProtocol || req.protocol || 'http';
  const host = req.get('host');
  if (!host) throw new Error('Updater 请求缺少 Host');
  return new URL(resourcePath, `${protocol}://${host}`).toString();
}

/**
 * 构建返回客户端的缓存状态。
 * @param {object} status - 缓存服务状态
 * @param {string} cacheStatusUrl - 状态查询地址
 * @returns {object} 客户端缓存状态
 */
function buildClientCacheStatus(status, cacheStatusUrl) {
  return {
    status: status.status,
    progress: status.progress,
    downloadedBytes: status.downloadedBytes,
    totalBytes: status.totalBytes,
    bytesPerSecond: status.bytesPerSecond,
    remainingSeconds: status.remainingSeconds,
    retryCount: status.retryCount,
    error: status.error,
    etag: status.etag,
    upstreamSource: status.upstreamSource || '',
    statusUrl: cacheStatusUrl,
  };
}

/**
 * 自动更新版本检测（统一通过服务端代理访问 GitHub API，支持短 TTL/ETag 缓存与手动强制刷新）
 */
export async function handleCheckAppUpdate(req, res) {
  const {
    currentVersion,
    platform,
    arch = 'x86_64',
    channel = 'stable',
    cacheAware = '0',
    updaterCapable = '0',
    forceRefresh = '0',
  } = req.query;
  if (!currentVersion) {
    return sendError(res, new Error('缺少必要参数 currentVersion'), 400);
  }

  try {
    const normalizedPlatform = normalizeUpdatePlatform(platform);
    const normalizedArch = normalizeUpdateArch(arch);
    const normalizedChannel = normalizeUpdateChannel(channel);
    const target = `${normalizedPlatform}-${normalizedArch}`;
    if (!normalizedPlatform || !normalizedArch) {
      return sendError(res, new Error('不支持的客户端平台或架构'), 400);
    }

    const manifest = await readPublishedUpdateManifest(normalizedChannel);
    const manifestPlatformAsset = getManifestAsset(manifest, normalizedPlatform, normalizedArch);
    const wantsUpdater = String(updaterCapable) === '1';
    const manifestAsset = wantsUpdater
      ? manifestPlatformAsset?.updater
      : manifestPlatformAsset;
    if (wantsUpdater && manifestAsset && !manifestAsset.signature) {
      return sendError(res, new Error('更新清单中的 Updater 资源缺少签名'), 503);
    }
    if (manifest && isNewerAppVersion(currentVersion, manifest.version) && manifestAsset) {
      const validAsset = await validateManifestAsset(
        normalizedChannel,
        manifest.version,
        target,
        manifestAsset
      );
      if (!validAsset) {
        return sendError(res, new Error('更新清单已发布，但对应安装包校验失败'), 503);
      }

      return res.json({
        hasUpdate: true,
        version: String(manifest.version).replace(/^v/, ''),
        latestVersion: String(manifest.version).replace(/^v/, ''),
        notes: manifest.notes || '无更新说明。',
        updateLogs: manifest.notes || '无更新说明。',
        url: buildPublishedAssetUrl(
          normalizedChannel,
          manifest.version,
          target,
          manifestAsset.filename
        ),
        downloadUrl: buildPublishedAssetUrl(
          normalizedChannel,
          manifest.version,
          target,
          manifestAsset.filename
        ),
        filename: manifestAsset.filename,
        size: Number(manifestAsset.size),
        sha256: manifestAsset.sha256,
        signature: manifestAsset.signature || '',
        etag: manifestAsset.etag || `"sha256-${manifestAsset.sha256}"`,
        channel: normalizedChannel,
        target,
        source: 'manifest',
        cache: {
          status: 'ready',
          progress: 100,
          downloadedBytes: Number(manifestAsset.size),
          totalBytes: Number(manifestAsset.size),
          bytesPerSecond: 0,
          remainingSeconds: 0,
          retryCount: 0,
          error: null,
          etag: manifestAsset.etag || `"sha256-${manifestAsset.sha256}"`,
          statusUrl: '',
        },
      });
    }

    if (manifest && !isNewerAppVersion(currentVersion, manifest.version)) {
      return res.json({ hasUpdate: false, message: '已是最新版本' });
    }

    const data = await fetchGithubAppReleases({
      forceRefresh: String(forceRefresh) === '1',
    });

    if (!Array.isArray(data) || data.length === 0) {
      return res.json({ hasUpdate: false, message: '暂无版本发布信息' });
    }

    const compatibleRelease = selectLatestCompatibleRelease(
      data,
      normalizedPlatform,
      normalizedArch
    );
    if (!compatibleRelease) {
      return res.json({
        hasUpdate: false,
        message: '暂无包含当前系统安装包的有效版本',
      });
    }

    const { release: latestRelease, asset: installerAsset } = compatibleRelease;
    const remoteVersion = latestRelease.tag_name;

    if (isNewerAppVersion(currentVersion, remoteVersion)) {
      let targetAsset = installerAsset;
      let updaterSignature = '';
      if (wantsUpdater) {
        const updater = await fetchGithubReleaseUpdater(
          latestRelease,
          normalizedPlatform,
          normalizedArch
        );
        if (!updater?.asset?.id || !updater.signature) {
          return sendError(
            res,
            new Error('新版本尚未发布签名 Updater 资源，已阻止退回手工安装包'),
            503
          );
        }
        targetAsset = updater.asset;
        updaterSignature = updater.signature;
      }
      const cacheAsset = mapGithubAssetToCacheAsset(targetAsset);
      const urls = buildGithubUpdateAssetUrls(cacheAsset, String(cacheAware) === '1');
      const cacheStatus = await updateAssetCacheManager.ensureCached(cacheAsset);
      const resolvedEtag = cacheStatus.etag || (cacheAsset.sha256 ? `"sha256-${cacheAsset.sha256}"` : '');

      res.json({
        hasUpdate: true,
        version: remoteVersion.replace(/^v/, ''),
        latestVersion: remoteVersion.replace(/^v/, ''),
        notes: latestRelease.body || '无更新说明。',
        updateLogs: latestRelease.body || '无更新说明。',
        url: urls.downloadUrl,
        downloadUrl: urls.downloadUrl,
        filename: cacheAsset.filename,
        assetId: cacheAsset.assetId,
        size: Number(targetAsset.size || 0),
        sha256: cacheAsset.sha256,
        signature: updaterSignature,
        etag: resolvedEtag,
        channel: normalizedChannel,
        target,
        source: 'github-release',
        cache: buildClientCacheStatus(cacheStatus, urls.cacheStatusUrl),
      });
    } else {
      res.json({ hasUpdate: false, message: '已是最新版本' });
    }
  } catch (error) {
    console.error('[Update Proxy] 检查更新代理接口异常:', error);
    let status = 500;
    let errMsg = error.message;
    if (error.response) {
      status = error.response.status;
      const token = process.env.GITHUB_TOKEN || '';
      let tokenStatus = '未配置（检测到空值）';
      if (token.trim() !== '') {
        const masked = token.length > 8 
          ? `${token.slice(0, 4)}...${token.slice(-4)}` 
          : '长度过短';
        tokenStatus = `已配置 (长度: ${token.length}, 脱敏值: ${masked})`;
      }
      errMsg = `GitHub 响应错误: ${error.response.statusText || status} (${status})`;
      if (status === 401) errMsg = `鉴权失败(401)，您输入的 GitHub Token 无效或已过期。当前容器内 Token 状态: ${tokenStatus}`;
      if (status === 404) errMsg = `未找到仓库或无权限访问(404)，私有项目请检查您的 GitHub Token 设定。当前容器内 Token 状态: ${tokenStatus}`;
    } else if (error.request) {
      errMsg = '连接 GitHub 失败，网络超时，请检查您的代理或网络连接';
    }
    sendError(res, new Error(errMsg), status);
  }
}

/** 返回 Tauri 2 官方 Updater 所需的动态更新清单。 */
export async function handleCheckTauriAppUpdate(req, res) {
  const { target, arch, currentVersion } = req.params;
  const channel = normalizeUpdateChannel(req.query.channel);
  const platform = normalizeUpdatePlatform(target);
  const normalizedArch = normalizeUpdateArch(arch);
  if (!platform || !normalizedArch) {
    return sendError(res, new Error('不支持的客户端平台或架构'), 400);
  }
  const manifest = await readPublishedUpdateManifest(channel);
  const normalizedTarget = `${platform}-${normalizedArch}`;
  const manifestAsset = getManifestAsset(manifest, platform, normalizedArch)?.updater;
  if (manifestAsset && !manifestAsset.signature) {
    return sendError(res, new Error('更新清单中的 Updater 资源缺少签名'), 503);
  }
  if (manifest && isNewerAppVersion(currentVersion, manifest.version) && manifestAsset) {
    const validAsset = await validateManifestAsset(
      channel,
      manifest.version,
      normalizedTarget,
      manifestAsset
    );
    if (!validAsset) {
      return sendError(res, new Error('签名 Updater 资源校验失败'), 503);
    }
    return res.json({
      version: String(manifest.version).replace(/^v/, ''),
      pub_date: manifest.pubDate,
      notes: manifest.notes || '无更新说明。',
      url: buildAbsoluteAppUpdateUrl(
        req,
        buildPublishedAssetUrl(
          channel,
          manifest.version,
          normalizedTarget,
          manifestAsset.filename
        )
      ),
      signature: manifestAsset.signature,
    });
  }
  if (manifest && !isNewerAppVersion(currentVersion, manifest.version)) {
    return res.status(204).end();
  }

  try {
    const releases = await fetchGithubAppReleases();
    const compatible = selectLatestCompatibleRelease(releases, platform, normalizedArch);
    if (!compatible || !isNewerAppVersion(currentVersion, compatible.release.tag_name)) {
      return res.status(204).end();
    }
    const updater = await fetchGithubReleaseUpdater(
      compatible.release,
      platform,
      normalizedArch
    );
    if (!updater?.asset?.id || !updater.signature) {
      return sendError(res, new Error('当前版本尚未发布已签名的 Tauri Updater 资源'), 503);
    }
    const cacheAsset = mapGithubAssetToCacheAsset(updater.asset);
    const urls = buildGithubUpdateAssetUrls(cacheAsset, true);
    await updateAssetCacheManager.ensureCached(cacheAsset);
    return res.json({
      version: String(compatible.release.tag_name).replace(/^v/, ''),
      pub_date: compatible.release.published_at || compatible.release.created_at,
      notes: compatible.release.body || '无更新说明。',
      url: buildAbsoluteAppUpdateUrl(req, urls.downloadUrl),
      signature: updater.signature,
    });
  } catch (error) {
    console.error('[Update Proxy] Tauri updater 清单查询失败:', error);
    return sendError(res, error, 503);
  }
}

/**
 * 返回指定 GitHub Asset 的缓存准备状态。
 * @param {Object} req - Express 请求
 * @param {Object} res - Express 响应
 */
export async function handleGetAppUpdateCacheStatus(req, res) {
  try {
    const asset = updateAssetCacheManager.resolveAsset({
      assetId: req.query.assetId,
      filename: req.query.filename,
    });
    if (String(req.query.retry || '') === '1') {
      updateAssetCacheManager.clearFailureCooldown(asset.assetId);
    }
    const status = await updateAssetCacheManager.ensureCached(asset);
    const urls = buildGithubUpdateAssetUrls(asset, true);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ...buildClientCacheStatus(status, urls.cacheStatusUrl),
      downloadUrl: urls.downloadUrl,
    });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 从内网缓存发送安装包并启用 Range。
 * @param {Object} res - Express 响应
 * @param {object} asset - 更新资源
 * @param {object} status - 缓存状态
 */
function sendCachedAppUpdateAsset(res, asset, status) {
  const { cachePath } = updateAssetCacheManager.getPaths(asset);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('Content-Disposition', `attachment; filename=${encodeURIComponent(asset.filename)}`);
  res.setHeader('X-Update-Source', 'cache');
  if (asset.sha256) res.setHeader('ETag', `"sha256-${asset.sha256}"`);
  else if (status.etag) res.setHeader('ETag', status.etag);
  return res.sendFile(cachePath, {
    acceptRanges: true,
    cacheControl: true,
    immutable: true,
    lastModified: true,
    maxAge: '1y',
  });
}

/**
 * 代理下载 GitHub Release Asset；新客户端等待缓存，旧客户端保留实时代理兼容路径。
 * @param {Object} req - Express 请求
 * @param {Object} res - Express 响应
 */
export async function handleDownloadAppUpdateAsset(req, res) {
  let asset;
  try {
    asset = updateAssetCacheManager.resolveAsset({
      assetId: req.query.assetId,
      filename: req.query.filename,
    });
  } catch (error) {
    return sendError(res, error, 400);
  }

  const cacheAware = String(req.query.cacheAware || '') === '1';
  try {
    let cacheStatus = await updateAssetCacheManager.ensureCached(asset);
    if (cacheStatus.status === 'ready') {
      return sendCachedAppUpdateAsset(res, asset, cacheStatus);
    }

    if (!cacheAware && cacheStatus.status === 'preparing') {
      cacheStatus = await updateAssetCacheManager.waitForAsset(asset, 15_000);
      if (cacheStatus.status === 'ready') {
        return sendCachedAppUpdateAsset(res, asset, cacheStatus);
      }
    }

    if (cacheAware) {
      const statusCode = cacheStatus.status === 'failed' ? 503 : 202;
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Retry-After', cacheStatus.status === 'failed' ? '30' : '2');
      res.setHeader('X-Update-Source', 'preload');
      return res.status(statusCode).json(buildClientCacheStatus(
        cacheStatus,
        buildGithubUpdateAssetUrls(asset, true).cacheStatusUrl
      ));
    }
  } catch (error) {
    console.warn('[Update Cache] 读取缓存状态失败，旧客户端回退实时代理:', error.message);
    if (cacheAware) return sendError(res, error, 503);
  }

  const controller = new AbortController();
  const untrack = trackUpdateAbortController(controller);
  let source = null;
  let completed = false;
  /** 清理旧客户端实时代理监听。 */
  const cleanupTransfer = () => {
    req.off?.('aborted', abortTransfer);
    res.off?.('close', abortTransfer);
    untrack();
  };
  /** 中断旧客户端实时代理。 */
  function abortTransfer() {
    if (completed) return;
    controller.abort('client closed');
    source?.destroy?.(new Error('客户端下载已中断'));
    cleanupTransfer();
  }
  req.on('aborted', abortTransfer);
  res.on('close', abortTransfer);

  try {
    const token = String(process.env.GITHUB_TOKEN || '').trim();
    const headers = {
      'User-Agent': 'yuyan-app',
      'Accept': 'application/octet-stream',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (req.headers.range) headers.Range = req.headers.range;
    if (req.headers['if-range']) headers['If-Range'] = req.headers['if-range'];

    console.log(`[Update Proxy] 旧客户端使用 GitHub 实时代理: ${asset.assetId} (${asset.filename})`);
    const response = await axios({
      method: 'get',
      url: `https://api.github.com/repos/${GITHUB_REPO}/releases/assets/${asset.assetId}`,
      responseType: 'stream',
      headers,
      signal: controller.signal,
      validateStatus: (status) => status === 200 || status === 206,
    });

    res.status(response.status);
    res.setHeader('Content-Type', response.headers['content-type'] || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename=${encodeURIComponent(asset.filename)}`);
    res.setHeader('X-Update-Source', 'github-proxy-legacy');
    ['content-length', 'accept-ranges', 'content-range', 'etag', 'last-modified'].forEach((headerName) => {
      if (response.headers[headerName]) res.setHeader(headerName, response.headers[headerName]);
    });

    source = response.data;
    source.once('end', () => {
      completed = true;
      cleanupTransfer();
    });
    source.once('error', (error) => {
      if (controller.signal.aborted) return;
      cleanupTransfer();
      res.destroy(error);
    });
    source.pipe(res);
  } catch (error) {
    cleanupTransfer();
    if (controller.signal.aborted) return;
    console.error('[Update Proxy] 旧客户端代理资源失败:', error);
    let status = error.response?.status || 500;
    let errMsg = error.message || '中转下载失败';
    if (status === 401) errMsg = '下载时鉴权失败(401)，GitHub Token 无效';
    if (status === 404) errMsg = '未找到该安装包资源(404)，请检查发布版本是否正确';
    if (error.request && !error.response) errMsg = '中转下载失败，连接 GitHub 网络超时';
    return sendError(res, new Error(errMsg), status);
  }
}

/**
 * 执行目标级通用任务并复用发布进度协议。
 * @param {Object} req 请求
 * @param {Object} res 响应
 * @param {number} targetId 目标 ID
 * @param {string} action 任务动作
 * @param {(task: Object, emit: Object) => Promise<Object>} runner 执行器
 */
async function handleTargetOperationTask(req, res, targetId, action, runner) {
  if (!targetId) {
    sendError(res, new Error('部署目标 ID 无效'), 400);
    return;
  }
  const runningTask = deployTasksByTargetId.get(targetId);
  const streamMode = isStreamRequest(req);
  if (runningTask) {
    if (runningTask.action !== action) {
      sendDeployTargetBusy(res, runningTask, action);
      return;
    }
    await sendDeployTaskProgress(req, res, runningTask, streamMode);
    return;
  }
  if (!isLightweightDeployAction(action) && !deployTaskScheduler.canAcceptTask()) {
    sendDeployLimitConflict(res);
    return;
  }
  let task;
  try {
    task = await createDeployTask(targetId, action, req.body || {});
  } catch (error) {
    sendError(res, error, Number(error?.status || 409));
    return;
  }
  const emit = createProgressEmitter(task);
  try {
    startDeployTask(task, async () => {
      const result = await runner(task, emit);
      emit.result(result);
      return result;
    }, emit);
  } catch (scheduleError) {
    await cleanupAndRespondScheduleError(task, scheduleError, res);
    return;
  }
  if (!streamMode) {
    try {
      res.json({ success: true, data: await task.promise });
    } catch (error) {
      sendError(res, error, 400);
    }
    return;
  }
  await sendDeployTaskProgress(req, res, task, true);
}

/** 检测后端项目配置。 */
export async function handleInspectBackendTarget(req, res) {
  try {
    const targetId = Number(req.params.id);
    const data = await inspectBackendTarget(targetId, {
      branch: req.body?.branch,
      gitlabToken: getGitlabTokenFromRequest(req),
      log: () => {},
    });
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 生成目标 OpenAPI。 */
export async function handleGenerateTargetOpenApi(req, res) {
  const targetId = Number(req.params.id);
  await handleTargetOperationTask(req, res, targetId, 'openapi', async (task, emit) => {
    emit.stage('clone', 10, '同步 OpenAPI 工作区', req.body?.branch || '目标默认分支');
    const artifact = await generateTargetOpenApi(targetId, {
      branch: req.body?.branch,
      force: Boolean(req.body?.force),
      gitlabToken: getGitlabTokenFromRequest(req),
      signal: task.controller.signal,
      stage: (stageKey, percent, message, detail) => emit.stage(stageKey, percent, message, detail),
      log: (level, message, stage, source, extra) => emit.log(level, message, stage, source, extra),
    });
    emit.stage('finish', 100, 'OpenAPI 生成完成', artifact.fileName);
    return artifact;
  });
}

/** 获取目标最新 OpenAPI。 */
export async function handleGetLatestTargetOpenApi(req, res) {
  try {
    const artifact = await getLatestOpenApiArtifact(Number(req.params.id), String(req.query?.branch || ''), String(req.query?.commitSha || ''));
    if (!artifact) return sendError(res, new Error('当前目标暂无 OpenAPI 产物'), 404);
    res.json({ success: true, data: artifact });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 读取 OpenAPI 内容。 */
export async function handleReadOpenApiArtifact(req, res) {
  try {
    const artifact = await getOpenApiArtifact(Number(req.params.id));
    if (!artifact) return sendError(res, new Error('OpenAPI 产物不存在'), 404);
    const content = await fs.readFile(artifact.filePath, 'utf8');
    res.type('application/json').send(content);
  } catch (error) {
    sendError(res, error, 404);
  }
}

/** 下载 OpenAPI 文件。 */
export async function handleDownloadOpenApiArtifact(req, res) {
  try {
    const artifact = await getOpenApiArtifact(Number(req.params.id));
    if (!artifact) return sendError(res, new Error('OpenAPI 产物不存在'), 404);
    res.download(artifact.filePath, artifact.fileName);
  } catch (error) {
    sendError(res, error, 404);
  }
}

/** 获取后端服务真实状态。 */
export async function handleGetBackendServiceStatus(req, res) {
  try {
    const fresh = ['1', 'true'].includes(String(req.query?.fresh || '').toLowerCase());
    res.json({ success: true, data: await getBackendServiceStatus(Number(req.params.id), { fresh }) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 执行后端服务启停动作。 */
export async function handleRunBackendServiceAction(req, res) {
  const targetId = Number(req.params.id);
  const action = String(req.params.action || '');
  if (!['start', 'stop', 'restart'].includes(action)) {
    sendError(res, new Error('不支持的服务操作'), 400);
    return;
  }
  await handleTargetOperationTask(req, res, targetId, action, async (task, emit) => {
    emit.stage(action, 30, `${action} 后端服务`, '执行受控进程操作');
    const result = await runBackendServiceAction(targetId, action, {
      signal: task.controller.signal,
      log: (level, message, stage, source, extra) => emit.log(level, message, stage, source, extra),
    });
    emit.stage('finish', 100, '服务操作完成', result.status);
    return result;
  });
}

/** 读取后端服务日志。 */
export async function handleReadBackendServiceLogs(req, res) {
  try {
    res.json({ success: true, data: await readBackendServiceLogs(Number(req.params.id), Number(req.query?.lines || 500)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 检测本机构建 JDK。 */
export async function handleTestJdk(req, res) {
  try {
    res.json({ success: true, data: await testBuildJdk(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 扫描本机已安装 JDK。 */
export async function handleScanLocalJdks(_req, res) {
  try {
    res.json({ success: true, data: await scanLocalBuildJdks() });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 获取服务器 Java 运行时。 */
export async function handleListServerJavaRuntimes(req, res) {
  try {
    res.json({ success: true, data: await listServerJavaRuntimes(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 新增服务器 Java 运行时。 */
export async function handleCreateServerJavaRuntime(req, res) {
  try {
    res.json({ success: true, data: await createServerJavaRuntime(Number(req.params.id), req.body || {}) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 扫描服务器 Java 运行时。 */
export async function handleScanServerJavaRuntimes(req, res) {
  try {
    res.json({ success: true, data: await scanServerJavaRuntimes(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 检测服务器 Java 运行时。 */
export async function handleTestServerJavaRuntime(req, res) {
  try {
    res.json({ success: true, data: await testServerJavaRuntime(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 删除服务器 Java 运行时。 */
export async function handleDeleteServerJavaRuntime(req, res) {
  try {
    res.json({ success: true, data: await deleteServerJavaRuntime(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 获取环境依赖配置列表。 */
export async function handleListDeployEnvironments(_req, res) {
  try {
    res.json({ success: true, data: await listDeployEnvironments() });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 新增环境依赖配置。 */
export async function handleCreateDeployEnvironment(req, res) {
  try {
    res.json({ success: true, data: await createDeployEnvironment(req.body || {}) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 更新环境依赖配置。 */
export async function handleUpdateDeployEnvironment(req, res) {
  try {
    const data = await updateDeployEnvironment(Number(req.params.id), req.body || {});
    if (!data) return sendError(res, new Error('环境依赖配置不存在'), 404);
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/** 删除环境依赖配置。 */
export async function handleDeleteDeployEnvironment(req, res) {
  try {
    res.json({ success: true, data: await deleteDeployEnvironment(Number(req.params.id)) });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 获取 JDK 列表
 */
export async function handleListJdks(req, res) {
  try {
    res.json({ success: true, data: await listJdks() });
  } catch (error) {
    sendError(res, error);
  }
}

/**
 * 新增 JDK 配置
 */
export async function handleCreateJdk(req, res) {
  try {
    const data = await createJdk(req.body || {});
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 更新 JDK 配置
 */
export async function handleUpdateJdk(req, res) {
  try {
    const id = Number(req.params.id);
    if (!id) throw new Error('无效的 JDK ID');
    const data = await updateJdk(id, req.body || {});
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 删除 JDK 配置
 */
export async function handleDeleteJdk(req, res) {
  try {
    const id = Number(req.params.id);
    if (!id) throw new Error('无效的 JDK ID');
    const data = await deleteJdk(id);
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 获取服务器远程文件浏览允许根列表
 */
export async function handleGetServerFsRoots(req, res) {
  try {
    const serverId = Number(req.params.id);
    if (!serverId) throw new Error('无效的服务器 ID');
    const data = await getServerFsRoots(serverId);
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 获取服务器指定目录下的文件与子目录列表
 */
export async function handleListServerFsEntries(req, res) {
  try {
    const serverId = Number(req.params.id);
    if (!serverId) throw new Error('无效的服务器 ID');
    const targetPath = req.query.path ? String(req.query.path) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const data = await listRemoteFsDirectory(serverId, targetPath, {
      limit,
      offset: req.query.offset,
      keyword: req.query.keyword,
      includeHidden: req.query.includeHidden !== 'false',
      directoryOnly: req.query.directoryOnly === 'true',
      sortField: req.query.sortField,
      sortAsc: req.query.sortAsc !== 'false',
    });
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 读取服务器远程文本文件进行只读预览
 */
export async function handleReadServerFsContent(req, res) {
  try {
    const serverId = Number(req.params.id);
    if (!serverId) throw new Error('无效的服务器 ID');
    const targetPath = String(req.query.path || '').trim();
    if (!targetPath) throw new Error('缺少预览文件路径');
    const maxBytes = req.query.maxBytes ? Number(req.query.maxBytes) : undefined;
    const data = await readRemoteFsFile(serverId, targetPath, { maxBytes });
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 执行受控单次远程命令（P2）
 */
export async function handleExecServerCommand(req, res) {
  try {
    const serverId = Number(req.params.id);
    if (!serverId) throw new Error('无效的服务器 ID');
    const { command, cwd, timeoutMs } = req.body || {};
    const data = await execRemoteFsCommand(serverId, command, cwd, { timeoutMs });
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, 400);
  }
}

/**
 * 创建远程文件批量下载票据（供大批量路径换取短期安全下载凭据，规避 GET URL 超长限制）。
 */
export async function handleCreateServerFsDownloadTicket(req, res) {
  try {
    const serverId = Number(req.params.id);
    if (!serverId) throw new Error('无效的服务器 ID');

    // 1. 前置预检：校验服务器是否存在
    const server = await getServerWithCredential(serverId);
    if (!server) {
      const error = new Error(`服务器 ID ${serverId} 不存在`);
      error.status = 404;
      throw error;
    }

    // 2. 严格解析与去重下载路径
    const targetPaths = parseDownloadPaths({ paths: req.body?.paths });
    if (!targetPaths.length) throw new Error('缺少下载目标路径列表');

    // 3. 前置预检：路径作用域白名单校验（防止 GET 原生下载阶段返回 JSON 报错被存成损坏的 .tar.gz 压缩包）
    const targets = await listTargets();
    const allowedRoots = resolveServerAllowedRoots(server, targets);
    for (const itemPath of targetPaths) {
      assertPathWithinRoots(itemPath, allowedRoots);
    }

    // 4. 解析真实身份（优先使用中央 v2 上下文与 GitLab 验证身份，不盲目轻信未经鉴权的 Header）
    const context = getRequestContext();
    let creator;
    if (context?.userId) {
      creator = {
        type: 'central_v2',
        user: context.userId,
        teamId: context.teamId,
        role: context.role,
        client: context.client || 'desktop',
      };
    } else if (req.webGitlabUser?.username) {
      creator = {
        type: 'web_gitlab',
        user: req.webGitlabUser.username,
        name: req.webGitlabUser.name || '',
        gitlabHost: req.headers['x-gitlab-host'] ? String(req.headers['x-gitlab-host']) : undefined,
      };
    } else {
      creator = {
        type: String(req.headers['x-yuyan-client'] || 'local').toLowerCase(),
        user: 'system_local',
        ip: req.ip || req.socket.remoteAddress,
      };
    }

    const ticket = createDownloadTicket(serverId, targetPaths, creator);
    res.json({
      success: true,
      data: { ticket, expiresIn: DOWNLOAD_TICKET_TTL_MS / 1000, count: targetPaths.length },
    });
  } catch (error) {
    sendError(res, error, Number(error?.status || 400));
  }
}

/**
 * 查询远程文件系统指定路径的磁盘占用预估大小（排除隐藏文件后的解压/压缩前体积）。
 * POST /servers/:id/fs/size
 * Body: { paths: string[] }
 */
export async function handleGetServerFsSize(req, res) {
  try {
    const serverId = Number(req.params.id);
    if (!serverId) {
      throw Object.assign(new Error('无效的服务器 ID'), { status: 400 });
    }

    const targetPaths = parseDownloadPaths({
      paths: req.body?.paths,
      path: req.body?.path,
    });

    if (targetPaths.length === 0) {
      throw Object.assign(new Error('缺少查询大小的目标路径'), { status: 400 });
    }

    const data = await calculateRemoteFsSize(serverId, targetPaths);
    res.json({
      success: true,
      data,
    });
  } catch (error) {
    sendError(res, error, Number(error?.status || 400));
  }
}

/**
 * 流式下载服务器指定远程路径（支持单个路径直连或通过下载票据批量打包归档为 tar.gz）
 */
export async function handleDownloadServerFsEntry(req, res) {
  let isAborted = false;
  req.on('aborted', () => {
    isAborted = true;
  });
  res.on('close', () => {
    if (!res.writableEnded) isAborted = true;
  });

  try {
    const serverId = Number(req.params.id);
    if (!serverId) throw new Error('无效的服务器 ID');

    let targetPaths = [];

    // 1. 优先检查是否存在下载票据 (Ticket 模式，仅接受 query.ticket)
    const ticket = req.query.ticket;
    if (ticket) {
      const ticketInfo = consumeDownloadTicket(ticket, serverId);
      targetPaths = ticketInfo.paths;
      const creatorDesc = ticketInfo.creator?.user || ticketInfo.creator?.clientType || 'unknown';
      console.log(`[remote-fs-download] 票据消费触发下载: serverId=${serverId}, creator=${creatorDesc}, count=${targetPaths.length}`);
    } else {
      // 2. 传统参数解析（严格去重，绝不按逗号暴力切分支持文件名带逗号）
      targetPaths = parseDownloadPaths({
        paths: req.query.paths,
        path: req.query.path,
      });
    }

    if (!targetPaths.length) throw new Error('缺少目标路径');

    if (targetPaths.length === 1) {
      await streamRemoteFsEntry(
        serverId,
        targetPaths[0],
        res,
        ({ fileName, mimeType }) => {
          res.status(200);
          res.setHeader('Content-Type', mimeType || 'application/octet-stream');
          res.setHeader('Content-Disposition', buildSafeContentDisposition(fileName, 'remote-fs-entry.tar.gz'));
          res.setHeader('Content-Encoding', 'identity');
          res.setHeader('Cache-Control', 'no-cache, no-transform');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('X-Accel-Buffering', 'no');
          res.flushHeaders?.();
        },
        { isAborted: () => isAborted }
      );
    } else {
      await streamRemoteFsBatch(
        serverId,
        targetPaths,
        res,
        ({ fileName, mimeType }) => {
          res.status(200);
          res.setHeader('Content-Type', mimeType || 'application/gzip');
          res.setHeader('Content-Disposition', buildSafeContentDisposition(fileName, 'remote-fs-batch.tar.gz'));
          res.setHeader('Content-Encoding', 'identity');
          res.setHeader('Cache-Control', 'no-cache, no-transform');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('X-Accel-Buffering', 'no');
          res.flushHeaders?.();
        },
        { isAborted: () => isAborted }
      );
    }

    if (!res.writableEnded) res.end();
  } catch (error) {
    if (res.headersSent) {
      res.destroy(error);
      return;
    }
    sendError(res, error, Number(error?.status || 400));
  }
}

/**
 * 扫描托管/接入 Nginx 实例的静态运行目录与外置状态仓存储占用情况（只读）。
 */
export async function handleInspectNginxInstanceStorage(req, res) {
  try {
    const data = await inspectNginxInstanceStorage(Number(req.params.id));
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, Number(error?.statusCode || error?.status || 400));
  }
}

/**
 * 解析存储治理操作人身份：中央认证模式下强制优先使用服务端会话身份防伪造，仅本地兼容模式回退请求体/头（#63）。
 * @param {import('express').Request} req - 请求对象
 * @returns {string} 操作人标识
 */
function resolveGovernanceOperator(req) {
  const ctx = getRequestContext();
  if (ctx && !ctx.legacy) {
    const fromSession = String(ctx.displayName || ctx.username || ctx.userId || ctx.accountId || '').trim();
    if (fromSession) return fromSession;
  }
  const body = req?.body || {};
  return String(body.operator || req?.headers?.['x-yuyan-operator'] || '').trim();
}

/**
 * 解析 Nginx 实例对应的物理机存储清理互斥键（失败时降级为空，不影响主流程）。
 * @param {number} instanceId - 实例 ID
 * @returns {Promise<string>}
 */
async function resolveInstancePhysicalPruneKey(instanceId) {
  try {
    const ctx = await getNginxInstanceContext(Number(instanceId));
    return buildPhysicalPruneKey(ctx?.server, ctx?.instance);
  } catch {
    return '';
  }
}

/**
 * 执行 Nginx 实例级存量内嵌备份清理、三维策略瘦身与 CAS 对象池 GC（同步兼容接口，纳入统一互斥与审计，支持客户端断连中止）。
 */
export async function handlePruneNginxInstanceBackups(req, res) {
  const abortController = new AbortController();
  const handleClose = () => {
    if (!res.writableEnded && !abortController.signal.aborted) {
      abortController.abort(
        Object.assign(new Error('客户端连接已断开，已中止存储清理'), { name: 'AbortError', code: 'ERR_CANCELED' })
      );
    }
  };
  res.on('close', handleClose);
  try {
    const body = req.body || {};
    const instanceId = Number(req.params.id);
    const operator = resolveGovernanceOperator(req);
    const physicalKey = await resolveInstancePhysicalPruneKey(instanceId);
    const data = await runNginxStoragePruneSynchronously(
      instanceId,
      {
        inlineAction: body.inlineAction,
        applyRetentionPolicy: body.applyRetentionPolicy,
        runCasGc: body.runCasGc,
        gcGraceMinutes: body.gcGraceMinutes,
        targetRoots: Array.isArray(body.targetRoots) ? body.targetRoots : [],
        operator,
        signal: abortController.signal,
      },
      { physicalKey }
    );
    if (!res.writableEnded) {
      res.json({ success: true, data });
    }
  } catch (error) {
    if (!res.writableEnded) {
      sendError(res, error, Number(error?.statusCode || error?.status || 400));
    }
  } finally {
    res.off('close', handleClose);
  }
}

/**
 * 启动 Nginx 实例存储备份后台异步清理任务（立即返回 jobId，彻底消除 HTTP 超时）。
 */
export async function handleStartNginxStoragePruneJob(req, res) {
  try {
    const body = req.body || {};
    const instanceId = Number(req.params.id);
    const operator = resolveGovernanceOperator(req);
    const physicalKey = await resolveInstancePhysicalPruneKey(instanceId);
    const data = startNginxStoragePruneJob(
      instanceId,
      {
        inlineAction: body.inlineAction,
        applyRetentionPolicy: body.applyRetentionPolicy,
        runCasGc: body.runCasGc,
        gcGraceMinutes: body.gcGraceMinutes,
        targetRoots: Array.isArray(body.targetRoots) ? body.targetRoots : [],
        operator,
      },
      { physicalKey }
    );
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, Number(error?.statusCode || error?.status || 400));
  }
}

/**
 * 查询 Nginx 实例当前运行中（或近期刚结束）的异步存储清理任务快照。
 */
export async function handleGetLatestNginxStoragePruneJob(req, res) {
  try {
    const data = getLatestNginxStoragePruneJob(Number(req.params.id));
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, Number(error?.statusCode || error?.status || 400));
  }
}

/**
 * 查询指定异步存储清理任务的最新阶段与进度快照。
 */
export async function handleGetNginxStoragePruneJob(req, res) {
  try {
    const data = getNginxStoragePruneJob(Number(req.params.id), req.params.jobId);
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, Number(error?.statusCode || error?.status || 400));
  }
}

/**
 * 取消正在运行中的异步存储清理任务（触发中止并释放目录锁）。
 */
export async function handleCancelNginxStoragePruneJob(req, res) {
  try {
    const data = cancelNginxStoragePruneJob(Number(req.params.id), req.params.jobId);
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, Number(error?.statusCode || error?.status || 400));
  }
}

/**
 * 只读预览单个部署目标带哈希目录下的无主历史静态资源。
 */
export async function handlePreviewTargetOrphanAssets(req, res) {
  try {
    const body = req.body || {};
    const data = await previewTargetOrphanAssets(Number(req.params.id), {
      minAgeDays: body.minAgeDays,
    });
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, Number(error?.statusCode || error?.status || 400));
  }
}

/**
 * 清理经二次确认的单个部署目标无主历史静态资源。
 */
export async function handleCleanTargetOrphanAssets(req, res) {
  try {
    const body = req.body || {};
    const operator = resolveGovernanceOperator(req);
    const data = await cleanTargetOrphanAssets(Number(req.params.id), {
      previewToken: body.previewToken,
      relativePaths: Array.isArray(body.relativePaths) ? body.relativePaths : [],
      operator,
    });
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, Number(error?.statusCode || error?.status || 400));
  }
}

/**
 * 读取中央库备份配置与最近执行/巡检状态（不返回服务器凭据）。
 */
/**
 * 中央灾备四个特权接口的系统管理员白名单门禁（不含 /central-backup/access）。
 * @description 未配置或当前会话不在 YUYAN_SYSTEM_ADMINS 中时返回 403。定时任务不经过本中间件。
 */
export async function requireSystemAdmin(req, res, next) {
  try {
    if (!isPrivilegedCentralBackupPath(req.path)) {
      next();
      return;
    }
    await assertSystemAdminAccess(req);
    next();
  } catch (error) {
    sendError(res, error, 403);
  }
}

/**
 * 探测当前会话是否为系统管理员（始终 200，供前端决定是否展示「中央灾备」入口）。
 */
export async function handleGetCentralBackupAccess(req, res) {
  try {
    const access = await resolveSystemAdminAccess(req);
    res.json({
      success: true,
      data: {
        configured: access.configured,
        isSystemAdmin: access.isSystemAdmin,
      },
    });
  } catch (error) {
    sendError(res, error);
  }
}

export async function handleGetCentralBackupStatus(_req, res) {
  try {
    const data = await getCentralBackupStatus();
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, Number(error?.statusCode || error?.status || 400));
  }
}

/**
 * 更新中央库备份设置（仅管理员可调用）。
 */
export async function handleUpdateCentralBackupSettings(req, res) {
  try {
    const operator = resolveGovernanceOperator(req);
    const data = await updateCentralBackupSettings(req.body || {}, operator);
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, Number(error?.statusCode || error?.status || 400));
  }
}

/**
 * 手动触发一次中央库异地备份（进程内互斥，并发返回 409）。
 */
export async function handleRunCentralBackup(req, res) {
  try {
    const operator = resolveGovernanceOperator(req);
    if (req.query?.background === '1') {
      const { runId, completion } = startCentralBackup({ trigger: 'manual', operator });
      void completion.catch((error) => {
        console.warn('[central-backup] 后台备份结束：', error?.code || 'backup_failed');
      });
      return res.status(202).json({ success: true, data: { runId } });
    }
    const data = await runCentralBackup({ trigger: 'manual', operator });
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, Number(error?.statusCode || error?.status || 400));
  }
}

/**
 * 手动触发一次纳管 Nginx 配置与证书到期巡检。
 */
export async function handleRunNginxConfigPatrol(req, res) {
  try {
    if (req.query?.background === '1') {
      const { runId, completion } = startNginxConfigPatrol();
      void completion.catch(() => {
        console.warn('[central-backup] 后台巡检未能写入摘要');
      });
      return res.status(202).json({ success: true, data: { runId } });
    }
    const data = await patrolNginxConfigSnapshots();
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, Number(error?.statusCode || error?.status || 400));
  }
}

/**
 * 读取部署目标对应的 Nginx 配置中央快照（只读、不连 SSH）。
 */
export async function handleGetTargetNginxCentralSnapshot(req, res) {
  try {
    const data = await getTargetNginxCentralSnapshot(Number(req.params.id));
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error, Number(error?.statusCode || error?.status || 400));
  }
}



