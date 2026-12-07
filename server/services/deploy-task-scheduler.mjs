/**
 * 独立服务器部署任务并发与 FIFO 排队调度器。
 * @description 控制全局同时执行的任务槽位上限（默认 7），超出并发时进入有界 FIFO 队列（默认 20）；
 * 支持排队名次实时推进通知、排队期间取消（立即退队不创建脏记录）以及排队等待超时保护。
 * 调度器只负责「同一目标互斥 + 全局并发上限」。同服务器嵌套目录之间的互斥只发生在远程写入阶段，
 * 由 deploy-root-lock 的等待型目录锁负责（#61），拉代码、装依赖、构建可以并行。
 */

import { isPathNestedOrConflicting } from './deploy-cleanup-policy.mjs';

/** 排队原因：全局运行上限已满 */
export const DEPLOY_QUEUE_REASON_SLOT = 'slot';

/** 默认同时运行的部署/回滚/服务操作任务上限 */
export const DEFAULT_MAX_RUNNING_DEPLOY_TASKS = Math.max(
  1,
  Number(process.env.YUYAN_MAX_RUNNING_DEPLOY_TASKS || 7)
);

/** 默认最大排队等待任务上限 */
export const DEFAULT_MAX_QUEUED_DEPLOY_TASKS = Math.max(
  1,
  Number(process.env.YUYAN_MAX_QUEUED_DEPLOY_TASKS || 20)
);

/** 单任务排队最长等待毫秒数（默认 15 分钟） */
export const DEFAULT_QUEUE_WAIT_TIMEOUT_MS = Math.max(
  1_000,
  Number(process.env.YUYAN_DEPLOY_QUEUE_TIMEOUT_MS || 15 * 60_000)
);

/** 不涉及 Git 克隆与本地编译的轻量级远程操作集合（绕过全局构建/发布排队队列，仅受单目标互斥锁保护） */
export const LIGHTWEIGHT_DEPLOY_ACTIONS = new Set([
  'promoteSync',
  'rollback',
  'undoRollback',
  'start',
  'stop',
  'restart',
]);

/**
 * 判断任务动作是否属于轻量级快速通道操作（回滚、撤销回滚、服务启停重启）。
 * @param {string} action 任务动作
 * @returns {boolean}
 */
export function isLightweightDeployAction(action) {
  return LIGHTWEIGHT_DEPLOY_ACTIONS.has(String(action || '').trim());
}

/**
 * 根据排队位次与并发上限估算排队等待分钟数。
 * @param {number} queuePosition 当前排队名次（从 1 开始）
 * @param {number} maxRunning 最大并发运行数
 * @param {number} [avgWaveMinutes=4] 每批平均耗时（分钟）
 * @returns {number} 预计等待分钟数
 */
export function estimateQueueWaitMinutes(queuePosition, maxRunning, avgWaveMinutes = 4) {
  const pos = Math.max(1, Number(queuePosition || 1));
  const cap = Math.max(1, Number(maxRunning || DEFAULT_MAX_RUNNING_DEPLOY_TASKS));
  return Math.max(1, Math.ceil(pos / cap) * avgWaveMinutes);
}

/** 队列已满冲突错误 */
export class DeployQueueFullError extends Error {
  /**
   * @param {number} maxRunning 最大并发运行数
   * @param {number} maxQueued 最大排队数
   */
  constructor(maxRunning, maxQueued) {
    super(`当前已有 ${maxRunning} 个发布任务正在执行、${maxQueued} 个任务正在排队，队列已满，请稍后重试`);
    this.name = 'DeployQueueFullError';
    this.code = 'DEPLOY_QUEUE_FULL';
    this.status = 429;
    this.statusCode = 429;
  }
}

/** 部署任务动作的中文名（用于冲突提示） */
export const DEPLOY_ACTION_LABELS = Object.freeze({
  deploy: '发布',
  promoteSync: '产物同步',
  promoteRebuild: '编排重建',
  rollback: '回滚',
  undoRollback: '撤销回滚',
  start: '启动服务',
  stop: '停止服务',
  restart: '重启服务',
  openapi: 'OpenAPI 生成',
});

/**
 * 生成「同一部署目标已有任务」的 409 提示（#49）。
 * @description 同一目标的快速通道操作（回滚等）遇到正在执行/排队的任务时不排队，直接提示用户等待后再操作；
 * 文案里写清楚占用的是什么任务、谁发起、已进行多久，以及本次想做的操作。不带绝对时间，避免服务端时区与用户不一致。
 * @param {Object} [existingTask] 当前占用的任务
 * @param {string} [requestedAction] 本次被拒绝的操作动作
 * @param {number} [nowMs] 当前时间戳（测试用）
 * @returns {string}
 */
export function buildDeployTargetBusyMessage(existingTask = null, requestedAction = '', nowMs = Date.now()) {
  const existingLabel = DEPLOY_ACTION_LABELS[existingTask?.action] || '';
  const requestedLabel = DEPLOY_ACTION_LABELS[requestedAction] || '操作';
  const operatorText = existingTask?.operator ? `「${existingTask.operator}」` : '其他成员';
  const isQueued = Boolean(existingTask?.queued || existingTask?.currentStage === 'queued');
  if (isQueued) {
    return `该部署目标已有${operatorText}发起的${existingLabel || '任务'}在排队等待执行，请等待其完成后再${requestedLabel}，也可先停止排队中的${existingLabel || '任务'}后再操作`;
  }
  const startedMs = Date.parse(existingTask?.startedAt || '');
  let elapsedText = '';
  if (Number.isFinite(startedMs) && nowMs >= startedMs) {
    const minutes = Math.floor((nowMs - startedMs) / 60_000);
    elapsedText = minutes >= 1 ? `，已进行 ${minutes} 分钟` : '，刚开始执行';
  }
  return `该部署目标正在${existingLabel || '执行其他任务'}（由${operatorText}发起${elapsedText}），请等待完成后再${requestedLabel}`;
}

/** 同一部署目标已有活跃任务（运行中或排队中）时的互斥冲突错误 */
export class DeployTargetBusyError extends Error {
  /**
   * @param {number} targetId 部署目标 ID
   * @param {Object} [existingTask] 当前占用的任务对象
   * @param {string} [customMessage] 自定义错误信息
   * @param {string} [requestedAction] 本次被拒绝的操作动作
   */
  constructor(targetId, existingTask = null, customMessage = '', requestedAction = '') {
    super(customMessage || buildDeployTargetBusyMessage(existingTask, requestedAction));
    this.name = 'DeployTargetBusyError';
    this.code = 'DEPLOY_TARGET_BUSY';
    this.status = 409;
    this.statusCode = 409;
    this.targetId = targetId;
    this.existingTask = existingTask;
  }
}

/**
 * 判断两个部署任务是否存在物理服务器与部署根路径冲突（相同目标、或同服务器上的嵌套/相同路径）。
 * @description 调度器不再用它决定排队（#61），保留给诊断与提示使用；远程写入互斥见 deploy-root-lock。
 * @param {Object} taskA - 任务 A
 * @param {Object} taskB - 任务 B
 * @returns {boolean} 是否冲突
 */
export function isTaskConflicting(taskA, taskB) {
  if (!taskA || !taskB) return false;
  if (taskA === taskB) return false;
  // 1. 同一目标 ID 绝对冲突
  if (Number(taskA.targetId) === Number(taskB.targetId)) return true;

  // 2. 检查同物理服务器或同一 serverId 下的部署路径冲突
  const sameServer =
    (taskA.serverId && taskB.serverId && Number(taskA.serverId) === Number(taskB.serverId)) ||
    (taskA.host && taskB.host && taskA.host === taskB.host && Number(taskA.port || 22) === Number(taskB.port || 22));

  if (sameServer && taskA.deployRoot && taskB.deployRoot) {
    return isPathNestedOrConflicting(taskA.deployRoot, taskB.deployRoot);
  }

  return false;
}

/**
 * 创建部署任务并发与 FIFO 队列调度器实例。
 * @param {Object} [options] 调度器参数
 * @param {number} [options.maxRunning] 最大并发运行数
 * @param {number} [options.maxQueued] 最大等待队列长度
 * @param {number} [options.queueTimeoutMs] 排队最大等待时长（毫秒）
 * @returns {Object} 调度器实例
 */
export function createDeployTaskScheduler(options = {}) {
  const maxRunning = Math.max(1, Number(options.maxRunning || DEFAULT_MAX_RUNNING_DEPLOY_TASKS));
  const maxQueued = Math.max(1, Number(options.maxQueued || DEFAULT_MAX_QUEUED_DEPLOY_TASKS));
  const hasCustomTimeout = options.queueTimeoutMs !== undefined && options.queueTimeoutMs !== null;
  const queueTimeoutMs = Math.max(20, Number(options.queueTimeoutMs || DEFAULT_QUEUE_WAIT_TIMEOUT_MS));

  /** @type {Map<number, Object>} 包含正在运行与正在排队的全部活跃任务（按 targetId 唯一） */
  const tasksByTargetId = new Map();

  /** @type {Set<number>} 当前正占用执行槽位的 targetId 集合 */
  const runningTargetIds = new Set();

  /** @type {Set<Object>} 当前正在执行的快速通道任务集合（不占用执行槽位，但参与路径冲突检测） */
  const runningBypassTasks = new Set();

  /** @type {Array<{task: Object, runner: () => Promise<Object>, hooks: Object, resolve: Function, reject: Function, cleanupQueueListeners: () => void}>} */
  const pendingQueue = [];

  /**
   * 获取当前运行与队列统计信息。
   * @returns {{runningCount: number, queuedCount: number, activeCount: number, maxConcurrent: number, maxQueueSize: number}}
   */
  function getStats() {
    return {
      runningCount: runningTargetIds.size,
      queuedCount: pendingQueue.length,
      activeCount: tasksByTargetId.size,
      maxConcurrent: maxRunning,
      maxQueueSize: maxQueued,
    };
  }

  /**
   * 判断当前是否还能接纳新任务（运行槽位未满或等待队列未满）。
   * @returns {boolean}
   */
  function canAcceptTask() {
    return runningTargetIds.size < maxRunning || pendingQueue.length < maxQueued;
  }

  /**
   * 重新计算等待队列中所有任务的排队名次，并在名次变化时触发回调。
   */
  function refreshQueuePositions() {
    const stats = getStats();
    pendingQueue.forEach((entry, index) => {
      const nextPosition = index + 1;
      const changed = entry.task.queuePosition !== nextPosition;
      entry.task.queuePosition = nextPosition;
      if (changed) {
        try {
          entry.hooks?.onPositionChanged?.(entry.task, nextPosition, stats);
        } catch {}
      }
    });
  }

  /**
   * 按 FIFO 顺序从队列取任务补充到空闲运行槽位。
   */
  function drainQueue() {
    while (runningTargetIds.size < maxRunning && pendingQueue.length > 0) {
      const nextEntry = pendingQueue.shift();
      if (!nextEntry) break;
      nextEntry.cleanupQueueListeners();
      const { task, runner, hooks, resolve, reject } = nextEntry;
      if (task.completed || task.controller?.signal?.aborted) {
        if (tasksByTargetId.get(task.targetId) === task) {
          tasksByTargetId.delete(task.targetId);
        }
        continue;
      }
      task.queued = false;
      task.queuePosition = 0;
      task.queueReason = '';
      task.currentStage = 'validate';
      runningTargetIds.add(task.targetId);
      refreshQueuePositions();
      try {
        hooks?.onStartExecution?.(task, getStats());
      } catch {}
      executeTask(task, runner, hooks).then(resolve, reject);
    }
    refreshQueuePositions();
  }

  /**
   * 实际执行已获得运行槽位的任务。
   * @param {Object} task 任务对象
   * @param {() => Promise<Object>} runner 执行函数
   * @param {Object} hooks 生命周期回调
   * @param {{bypassQueue?: boolean}} [execOptions] 执行选项
   * @returns {Promise<Object>}
   */
  async function executeTask(task, runner, hooks, execOptions = {}) {
    const bypassQueue = Boolean(execOptions.bypassQueue);
    if (bypassQueue) {
      runningBypassTasks.add(task);
    }
    try {
      const result = await runner();
      if (hooks?.onSuccess) {
        await hooks.onSuccess(task, result, getStats());
      }
      return result;
    } catch (error) {
      if (hooks?.onError) {
        await hooks.onError(task, error, getStats());
      }
      throw error;
    } finally {
      if (bypassQueue) {
        runningBypassTasks.delete(task);
      } else {
        runningTargetIds.delete(task.targetId);
      }
      if (tasksByTargetId.get(task.targetId) === task) {
        tasksByTargetId.delete(task.targetId);
      }
      try {
        hooks?.onComplete?.(task, getStats());
      } catch {}
      drainQueue();
    }
  }

  /**
   * 提交任务：轻量操作走快速通道直通执行；重型发布/构建任务若有空闲槽位则立即执行，否则进入 FIFO 等待队列。
   * @param {Object} task 任务上下文
   * @param {() => Promise<Object>} runner 实际执行函数
   * @param {Object} [hooks] 生命周期钩子
   * @returns {Promise<Object>} 任务终态 Promise
   */
  function scheduleTask(task, runner, hooks = {}) {
    const existingTask = tasksByTargetId.get(task.targetId);
    if (existingTask && existingTask !== task && !existingTask.completed) {
      throw new DeployTargetBusyError(task.targetId, existingTask, '', task?.action);
    }

    const bypassQueue = Boolean(hooks?.bypassQueue ?? isLightweightDeployAction(task?.action));

    if (bypassQueue) {
      // 嵌套目录的远程写入由等待型目录锁串行，快速通道不再因嵌套目录直接 409（#61）
      tasksByTargetId.set(task.targetId, task);
      task.queued = false;
      task.queuePosition = 0;
      try {
        hooks?.onStartExecution?.(task, getStats());
      } catch {}
      const promise = executeTask(task, runner, hooks, { bypassQueue: true });
      task.promise = promise;
      promise.catch(() => {});
      return promise;
    }

    if (!canAcceptTask()) {
      throw new DeployQueueFullError(maxRunning, maxQueued);
    }

    tasksByTargetId.set(task.targetId, task);

    if (runningTargetIds.size < maxRunning) {
      task.queued = false;
      task.queuePosition = 0;
      task.queueReason = '';
      runningTargetIds.add(task.targetId);
      try {
        hooks?.onStartExecution?.(task, getStats());
      } catch {}
      const promise = executeTask(task, runner, hooks);
      task.promise = promise;
      promise.catch(() => {});
      return promise;
    }

    task.queued = true;
    task.currentStage = 'queued';
    task.queuePosition = pendingQueue.length + 1;
    task.queueReason = DEPLOY_QUEUE_REASON_SLOT;

    const effectiveQueueTimeoutMs = hasCustomTimeout
      ? queueTimeoutMs
      : Math.max(queueTimeoutMs, Math.ceil(task.queuePosition / maxRunning) * 10 * 60_000);

    const promise = new Promise((resolve, reject) => {
      let timeoutId = null;

      /** 清理排队期间的取消与超时监听 */
      const cleanupQueueListeners = () => {
        if (timeoutId) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        task.controller?.signal?.removeEventListener?.('abort', handleAbortWhileQueued);
      };

      const entry = {
        task,
        runner,
        hooks,
        resolve,
        reject,
        cleanupQueueListeners,
      };

      /** 排队期间收到停止信号或等待超时 */
      function handleAbortWhileQueued() {
        cleanupQueueListeners();
        const index = pendingQueue.indexOf(entry);
        if (index >= 0) pendingQueue.splice(index, 1);
        task.queued = false;
        task.queuePosition = 0;
        if (tasksByTargetId.get(task.targetId) === task) {
          tasksByTargetId.delete(task.targetId);
        }
        refreshQueuePositions();

        Promise.resolve()
          .then(async () => {
            if (hooks?.onAbortedWhileQueued) {
              return await hooks.onAbortedWhileQueued(task, task.controller?.signal?.reason, getStats());
            }
            throw task.controller?.signal?.reason || new Error('排队任务已取消');
          })
          .then(
            (resVal) => {
              try {
                hooks?.onComplete?.(task, getStats());
              } catch {}
              resolve(resVal);
            },
            (errVal) => {
              try {
                hooks?.onComplete?.(task, getStats());
              } catch {}
              reject(errVal);
            }
          );
      }

      timeoutId = setTimeout(() => {
        timeoutId = null;
        if (!task.controller?.signal?.aborted) {
          const timeoutError = new Error('排队超时，未产生任何变更');
          timeoutError.code = 'DEPLOY_QUEUE_TIMEOUT';
          task.controller?.abort?.(timeoutError);
        }
      }, effectiveQueueTimeoutMs);

      task.controller?.signal?.addEventListener?.('abort', handleAbortWhileQueued, { once: true });
      pendingQueue.push(entry);

      try {
        hooks?.onQueued?.(task, task.queuePosition, getStats());
      } catch {}
    });

    task.promise = promise;
    promise.catch(() => {});
    return promise;
  }

  return {
    maxRunning,
    maxQueued,
    tasksByTargetId,
    getTask: (targetId) => tasksByTargetId.get(Number(targetId)),
    getStats,
    canAcceptTask,
    scheduleTask,
  };
}

/** 进程级默认部署任务调度器单例 */
export const deployTaskScheduler = createDeployTaskScheduler();
