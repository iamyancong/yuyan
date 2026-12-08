import { computed, reactive, ref, watch, type Ref } from 'vue';
import message from 'ant-design-vue/es/message';
import { notifyDeployResult } from '@/utils/deployNotification';
import {
  deployTargetWithProgress,
  getTargetDeployProgress,
  rollbackRecordWithProgress,
  runBackendServiceActionWithProgress,
  stopTargetDeploy,
  subscribeTargetDeployProgress,
  undoRollbackRecordWithProgress,
  type DeployProgressEvent,
  type DeployProgressSnapshot,
  type DeployRecord,
  type DeployRecordAction,
  type DeployTarget,
} from '@/api/deploy';
import { DEPLOY_FAILURE_BRIEF, getDeployProgressActionLabel, getDeployProgressFailureTitle, getDeployProgressStageLabel } from '../constant';
import { createProgressLogBuffer, withOmittedEventsNotice } from './progressLogBuffer';
import type { DeployProgressMode, RefreshActiveTabOptions } from '../types';
import { getErrorMessage, isAbortError, isDeployConflictError, isNotFoundError } from '../utils';
import { extractSshFailure, normalizeSshFailure, type SshFailureInfo } from '../sshFailureGuide';

/** 发布停止前允许中断的阶段（包含排队等待阶段与等待构建资源阶段） */
const STOPPABLE_PUBLISH_STAGE_KEYS = new Set([
  'queued',
  'validate',
  'clone',
  'waiting-build-slot',
  'waiting-deploy-lock',
  'install',
  'build',
]);

import { useDeployConnectionState } from './useDeployConnectionState';
import { useNginxDeployContext } from './useNginxDeployContext';
import { resolveStoppedDeployProgressPresentation } from './targetRuntimePolicy';

export { resolveStoppedDeployProgressPresentation };

/** 发布进度 Hook 参数 */
interface UseNginxDeployProgressParams {
  ensureLoggedIn?: () => boolean;
  canStartOperation?: () => boolean;
  refreshActiveTab?: (options?: RefreshActiveTabOptions) => Promise<void>;
  authState?: Readonly<Ref<{ token?: string | null; role?: string }>>;
  userName?: Ref<string>;
  userRole?: Ref<string>;
  activeRecord?: Ref<DeployRecord | null>;
  setTargetRuntimeSnapshot?: (snapshot: DeployProgressSnapshot) => void;
  clearTargetRuntimeSnapshot?: (targetId: number) => void;
}

/** 发布启动选项 */
export interface StartPublishOptions {
  /** 是否强制重新安装依赖 */
  forceInstallDependencies?: boolean;
  /** 额外勾选清理的顶层文件名列表 */
  extraCleanupNames?: string[];
  /** 清空后替换是否已二次确认 */
  cleanReplaceConfirmed?: boolean;
  /** 用户确认的目录清理范围指纹 */
  confirmedFingerprint?: string;
}

/**
 * 管理发布、订阅运行中发布、停止发布、回滚和撤销回滚进度。
 * @description 支持零传参的依赖注入，解耦原本扁平化的数据传递网络。
 * @param params 可选的认证、刷新和当前记录依赖
 * @returns 发布进度状态和操作方法
 */
export function useNginxDeployProgress(params?: UseNginxDeployProgressParams) {
  const fallbackContext = useNginxDeployContext;
  const getContext = () => {
    try {
      return fallbackContext();
    } catch {
      return null;
    }
  };
  const context = getContext();

  const ensureLoggedIn = params?.ensureLoggedIn ?? context?.ensureLoggedIn!;
  const refreshActiveTab = params?.refreshActiveTab ?? context?.refreshActiveTab!;
  const authState = params?.authState ?? context?.authState!;
  const userName = params?.userName ?? context?.userName!;
  const userRole = params?.userRole ?? context?.userRole ?? computed(() => authState?.value?.role || '');
  const isSystemAdmin = computed(() => Boolean(authState?.value?.isSystemAdmin));
  const activeRecord = params?.activeRecord ?? context?.activeRecord!;
  const setTargetRuntimeSnapshot = params?.setTargetRuntimeSnapshot ?? context?.setTargetRuntimeSnapshot!;
  const clearTargetRuntimeSnapshot = params?.clearTargetRuntimeSnapshot ?? context?.clearTargetRuntimeSnapshot!;
  const rollbackProgressOpen = ref(false);
  const rollbackConfirmOpen = ref(false);
  const pendingRollbackRecord = ref<DeployRecord | null>(null);
  const pendingRollbackAction = ref<DeployRecordAction>('rollback');
  const publishConfirmOpen = ref(false);
  const publishStarted = ref(false);
  const progressMode = ref<DeployProgressMode>('deploy');
  const activePublishTarget = ref<DeployTarget | null>(null);
  const publishStopping = ref(false);
  let deployAbortController: AbortController | null = null;
  let progressSessionId = 0;

  const progressState = reactive({
    percent: 0,
    title: '',
    detail: '',
    logs: [] as DeployProgressEvent[],
    running: false,
    stopped: false,
    operator: '',
    startedAt: '',
    /** SSH 连接阶段失败详情（#47），用于展示修复引导 */
    sshFailure: null as SshFailureInfo | null,
  });
  /** 进度日志缓冲：Set 去重 + markRaw 数组 + 普通日志合批（#61） */
  const logBuffer = createProgressLogBuffer({
    read: () => progressState.logs,
    write: (logs) => {
      progressState.logs = logs;
    },
  });
  /** 查看他人任务时进度快照的加载态与错误（#61：抽屉先打开再加载） */
  const progressLoading = ref(false);
  const progressLoadError = ref('');
  let progressLoadToken = 0;
  const observedTask = ref<{ taskId?: number; operationId?: string; localOperationId?: string }>({});
  /** 读取进度快照的超时时间 */
  const PROGRESS_SNAPSHOT_TIMEOUT_MS = 10_000;
  /** 最近一次发布参数，「重试」/「重新发布」沿用 */
  let lastPublishOptions: StartPublishOptions = {};

  /**
   * 记录 SSH 失败详情。
   * @param error 接口错误或流式错误
   * @returns 是否为 SSH 失败
   */
  const captureSshFailure = (error: unknown) => {
    const failure = extractSshFailure(error);
    if (failure) progressState.sshFailure = failure;
    return Boolean(failure);
  };

  /** 执行结果先收口，页面刷新独立恢复，避免成功被刷新错误覆盖。 */
  const scheduleRefreshAfterTask = (options: RefreshActiveTabOptions = {}) => {
    void refreshActiveTab({ ...options, silent: true }).catch(() => undefined);
  };
  const connection = useDeployConnectionState({
    state: progressState,
    onResult: (result) => {
      handleProgressEvent({ type: 'result', data: result, timestamp: new Date().toISOString() });
      scheduleRefreshAfterTask({ resetRecordsPage: true, reloadRecordTargets: true });
    },
    onFailure: (error) => {
      appendProgressErrorLog(getErrorMessage(error));
      progressState.title = '任务执行失败或已中断';
      progressState.detail = getErrorMessage(error);
      scheduleRefreshAfterTask({ resetRecordsPage: true });
    },
  });

  /** 只阻止新操作，已有任务继续观察；确认框打开后也需要再检查。 */
  const ensureCanStartOperation = () => {
    if (!ensureLoggedIn()) return false;
    if (connection.unconfirmed.value || params?.canStartOperation?.() === false) {
      message.warning(connection.unconfirmed.value ? '请先核实当前任务结果，勿重复发布' : '中央服务暂不可用，恢复后可继续');
      return false;
    }
    return true;
  };

  /** 当前发布阶段 */
  const currentPublishStageKey = computed(() => {
    const logs = progressState.logs;
    for (let index = logs.length - 1; index >= 0; index -= 1) {
      const item = logs[index];
      if (item.type === 'stage') return item.stage;
    }
    return progressState.running ? 'validate' : '';
  });

  /** 当前发布是否允许停止 */
  const publishStoppable = computed(() => {
    const task = observedTask.value;
    return progressMode.value === 'deploy' && progressState.running &&
      Boolean(task.taskId || task.operationId || task.localOperationId) &&
      STOPPABLE_PUBLISH_STAGE_KEYS.has(currentPublishStageKey.value);
  });

  /** 恢复类操作进度弹窗标题 */
  const rollbackProgressTitle = computed(() => {
    if (progressMode.value === 'undoRollback') return '撤销回滚进度';
    if (progressMode.value === 'start') return '服务启动进度';
    if (progressMode.value === 'stop') return '服务停止进度';
    if (progressMode.value === 'restart') return '服务重启进度';
    return '回滚进度';
  });

  /**
   * 追加进度错误日志，避免流式错误事件和 catch 分支重复写入同一条错误。
   * @param errorMessage 错误消息
   * @param stage 失败阶段
   */
  const appendProgressErrorLog = (errorMessage: string, stage?: string) => {
    logBuffer.sync();
    logBuffer.flush();
    const lastLog = progressState.logs[progressState.logs.length - 1];
    if (lastLog?.type === 'error' && lastLog.message === errorMessage) return;
    logBuffer.append({ type: 'error', stage, message: errorMessage, timestamp: new Date().toISOString() }, true);
  };

  /** 追加发布停止日志 */
  const appendProgressStoppedLog = () => {
    logBuffer.sync();
    logBuffer.flush();
    const lastLog = progressState.logs[progressState.logs.length - 1];
    if (lastLog?.type === 'log' && lastLog.stage === 'cancel') return;
    logBuffer.append(
      {
        type: 'log',
        level: 'warn',
        stage: 'cancel',
        message: '用户已停止发布任务',
        timestamp: new Date().toISOString(),
      },
      true
    );
  };

  /** 重置发布进度 */
  const resetPublishProgress = () => {
    observedTask.value = {};
    connection.reset();
    progressLoading.value = false;
    progressLoadError.value = '';
    Object.assign(progressState, {
      percent: 0,
      title: '',
      detail: '',
      logs: [],
      running: false,
      stopped: false,
      operator: '',
      startedAt: '',
      sshFailure: null,
    });
  };

  /** 重置发布工作台临时态 */
  const resetPublishWorkbench = () => {
    activePublishTarget.value = null;
    publishStarted.value = false;
    resetPublishProgress();
  };

  /**
   * 断开当前页面对发布进度流的订阅，不停止后端发布任务。
   */
  const detachPublishProgressStream = () => {
    progressSessionId += 1;
    if (deployAbortController) {
      deployAbortController.abort();
      deployAbortController = null;
    }
    publishStopping.value = false;
  };

  /**
   * 使用运行中任务快照恢复进度展示。
   * @param snapshot 运行中任务快照
   */
  const hydrateProgressFromSnapshot = (snapshot: DeployProgressSnapshot) => {
    const stageEvent = [...snapshot.events].reverse().find((event) => event.type === 'stage');
    const isStopped = snapshot.result?.status === 'stopped';
    const stoppedPresentation = isStopped
      ? resolveStoppedDeployProgressPresentation({
          stopReason: (snapshot.result as unknown as { stopReason?: string })?.stopReason,
          message: (snapshot.result as unknown as { message?: string })?.message,
          stageMessage: stageEvent?.type === 'stage' ? stageEvent.message : undefined,
        })
      : null;
    Object.assign(progressState, {
      percent: stageEvent?.type === 'stage' ? stageEvent.percent : snapshot.result ? 100 : 0,
      title: stoppedPresentation
        ? stoppedPresentation.title
        : stageEvent?.type === 'stage'
          ? stageEvent.message
          : `正在${getDeployProgressActionLabel(snapshot.action)}`,
      detail:
        stageEvent?.type === 'stage'
          ? stageEvent.detail || ''
          : stoppedPresentation
            ? stoppedPresentation.detail
            : `${snapshot.operator || '未知操作人'}发起，当前阶段：${getDeployProgressStageLabel(snapshot)}`,
      running: snapshot.running,
      stopped: isStopped,
      operator: snapshot.operator || '',
      startedAt: snapshot.startedAt || '',
    });
    // 快照只带最近若干条事件，开头补一条说明；后续流式订阅按 afterSeq 续传（#61）
    logBuffer.replace(withOmittedEventsNotice(snapshot.events || [], snapshot.omittedEventCount || 0, snapshot.startedAt));
    if (snapshot.error && !isStopped) {
      progressState.title = getDeployProgressFailureTitle({
        action: snapshot.action,
        events: snapshot.events,
        fallbackStage: snapshot.currentStage,
      });
      progressState.detail = snapshot.action === 'deploy' ? DEPLOY_FAILURE_BRIEF : snapshot.error;
      const failure = normalizeSshFailure(snapshot.failure || (snapshot.failureCode ? { code: snapshot.failureCode } : null), snapshot.error);
      progressState.sshFailure = failure;
      if (failure) progressState.detail = failure.message;
    }
  };

  /** 处理流式进度事件 */
  const handleProgressEvent = (event: DeployProgressEvent) => {
    // 「已连接发布任务」属于传输层握手消息，重连时会以任务开始时间重复下发，不写入业务日志，避免时间乱序
    if (event.type === 'log' && event.stage === 'connection') return;
    logBuffer.append(event);
    if (event.type === 'stage') {
      progressState.percent = event.percent;
      progressState.title = event.message === '排队超时已停止' ? '排队超时' : event.message;
      progressState.detail = event.detail || '';
    }
    if (event.type === 'result') {
      if (event.data.status === 'stopped') {
        const stoppedPayload = event.data as unknown as { stopReason?: string; message?: string };
        const stoppedPresentation = resolveStoppedDeployProgressPresentation({
          stopReason: stoppedPayload?.stopReason,
          message: stoppedPayload?.message,
          currentTitle: progressState.title,
        });
        progressState.stopped = true;
        progressState.title = stoppedPresentation.title;
        progressState.detail = stoppedPresentation.detail;
        return;
      }
      progressState.percent = 100;
      progressState.title = `${getDeployProgressActionLabel(progressMode.value)}完成`;
      progressState.detail =
        progressMode.value === 'undoRollback'
          ? `${activeRecord.value?.projectName || activePublishTarget.value?.projectName || '当前项目'} 撤销回滚成功`
          : progressMode.value === 'rollback'
          ? `${activeRecord.value?.projectName || activePublishTarget.value?.projectName || '当前项目'} 回滚成功`
          : ['start', 'stop', 'restart'].includes(progressMode.value)
          ? `${activePublishTarget.value?.projectName || '当前服务'}${getDeployProgressActionLabel(progressMode.value)}成功`
          : `${activePublishTarget.value?.projectName || '当前项目'} 发布成功`;
    }
    if (event.type === 'error') {
      const failure = normalizeSshFailure(event.failure || (event.code ? { code: event.code } : null), event.message);
      if (failure) progressState.sshFailure = failure;
      const shouldShowRawError = progressMode.value !== 'deploy' || Boolean(failure);
      progressState.title = getDeployProgressFailureTitle({
        action: progressMode.value,
        events: progressState.logs,
        fallbackStage: event.stage || currentPublishStageKey.value,
      });
      progressState.detail = shouldShowRawError ? event.message : DEPLOY_FAILURE_BRIEF;
    }
  };

  /**
   * 创建当前订阅专属的进度处理器，避免切换目标后旧流继续写入当前抽屉。
   * @param sessionId 进度订阅编号
   * @returns 进度事件处理函数
   */
  const createScopedProgressHandler = (sessionId: number) => {
    return (event: DeployProgressEvent) => {
      if (sessionId !== progressSessionId) return;
      if (event.taskId && !observedTask.value.taskId) observedTask.value = { ...observedTask.value, taskId: event.taskId };
      handleProgressEvent(event);
    };
  };

  /** 连接状态同样绑定当前任务，切换账号或任务后忽略旧回调。 */
  const createScopedConnectionHandler = (sessionId: number) => (recovering: boolean) => {
    if (sessionId === progressSessionId) connection.onConnection(recovering);
  };

  /**
   * 执行发布。
   * @param target 部署目标
   * @param options 发布启动选项
   */
  const runDeploy = async (target: DeployTarget, options: StartPublishOptions = {}) => {
    if (!ensureCanStartOperation()) return;
    publishStopping.value = false;
    lastPublishOptions = { ...options };
    progressMode.value = 'deploy';
    const sessionId = ++progressSessionId;
    const abortController = new AbortController();
    deployAbortController = abortController;
    observedTask.value = {};
    const currentOperator = userName.value || '';
    const currentStartedAt = new Date().toISOString();
    Object.assign(progressState, {
      percent: 0,
      title: '准备发布',
      detail: '',
      logs: [],
      running: true,
      stopped: false,
      operator: currentOperator,
      startedAt: currentStartedAt,
      sshFailure: null,
    });
    try {
      const result = await deployTargetWithProgress(
        target.id,
        target.projectType,
        {
          branch: target.defaultBranch,
          gitlabToken: authState.value.token || '',
          operator: userName.value || '',
          forceInstallDependencies: Boolean(options.forceInstallDependencies),
          extraCleanupNames: options.extraCleanupNames,
          cleanReplaceConfirmed: options.cleanReplaceConfirmed,
          confirmedFingerprint: options.confirmedFingerprint,
        },
        {
          signal: abortController.signal,
          onEvent: createScopedProgressHandler(sessionId),
          onLocalOperation(localOperationId) {
            if (sessionId === progressSessionId) observedTask.value = { localOperationId };
          },
          onConnection: createScopedConnectionHandler(sessionId),
        }
      );
      if (sessionId !== progressSessionId) return;
      if (result.status === 'stopped' || abortController.signal.aborted) {
        const stoppedPayload = result as unknown as { stopReason?: string; message?: string };
        const stoppedPresentation = resolveStoppedDeployProgressPresentation({
          stopReason: stoppedPayload?.stopReason,
          message: stoppedPayload?.message,
          currentTitle: progressState.title,
        });
        progressState.stopped = true;
        progressState.title = stoppedPresentation.title;
        progressState.detail = stoppedPresentation.detail;
        void notifyDeployResult({
          status: 'stopped',
          projectName: target.projectName,
          targetName: target.serverName || target.envName,
          envName: target.envName,
          stage: currentPublishStageKey.value,
          deployId: sessionId,
        });
        scheduleRefreshAfterTask({ resetRecordsPage: true, force: true });
        return;
      }
      message.success('发布完成');
      const visitUrl = String(target.visitUrl || '').trim();
      const hasValidVisitUrl = Boolean(visitUrl && visitUrl !== '未配置' && visitUrl !== '-' && /^https?:\/\//i.test(visitUrl));

      void notifyDeployResult({
        status: 'success',
        projectName: target.projectName,
        targetName: target.serverName || target.envName,
        envName: target.envName,
        deployId: sessionId,
        visitUrl: hasValidVisitUrl ? visitUrl : undefined,
      });
      scheduleRefreshAfterTask({ resetRecordsPage: true, force: true });
    } catch (error: any) {
      if (isAbortError(error) || abortController.signal.aborted) {
        if (sessionId === progressSessionId && publishStopping.value) {
          appendProgressStoppedLog();
          Object.assign(progressState, {
            title: '已停止',
            detail: '发布任务已停止，未进入上传产物阶段。',
            stopped: true,
          });
          message.warning('发布任务已停止');
          void notifyDeployResult({
            status: 'stopped',
            projectName: target.projectName,
            targetName: target.serverName || target.envName,
            envName: target.envName,
            stage: currentPublishStageKey.value,
            deployId: sessionId,
          });
          await new Promise((resolve) => window.setTimeout(resolve, 500));
          scheduleRefreshAfterTask({ resetRecordsPage: true, force: true });
        }
        return;
      }
      if (sessionId !== progressSessionId) return;
      // SSH 失败（含主机密钥变化的 409 门禁）不是「他人正在发布」，不能进入协同观察。
      const isSshFailure = captureSshFailure(error);
      if (!isSshFailure && connection.handleError(error)) return;
      const errorMessage = getErrorMessage(error);
      if (!isSshFailure && isDeployConflictError(error)) {
        const conflictSnapshot = (error?.response?.data?.data ?? error?.response?.data?.details?.snapshot ??
          error?.data?.data ?? error?.details?.snapshot) as DeployProgressSnapshot | undefined;
        if (conflictSnapshot?.running) {
          const operatorName = conflictSnapshot.operator ? `「${conflictSnapshot.operator}」` : '其他成员';
          message.warning(`该目标当前正由 ${operatorName} 操作，已切换至协同观察模式`);
          setTargetRuntimeSnapshot?.(conflictSnapshot);
          void subscribeRunningTargetProgress(target, conflictSnapshot);
        } else {
          message.warning(errorMessage);
          progressState.detail = errorMessage;
          progressState.title = '暂时无法发布';
        }
        return;
      }
      appendProgressErrorLog(errorMessage, currentPublishStageKey.value);
      progressState.title = getDeployProgressFailureTitle({
        action: progressMode.value,
        events: progressState.logs,
        fallbackStage: currentPublishStageKey.value,
      });
      progressState.detail = progressState.sshFailure ? progressState.sshFailure.message : DEPLOY_FAILURE_BRIEF;
      void notifyDeployResult({
        status: 'error',
        projectName: target.projectName,
        targetName: target.serverName || target.envName,
        envName: target.envName,
        stage: currentPublishStageKey.value,
        errorMessage,
        deployId: sessionId,
      });
    } finally {
      if (sessionId === progressSessionId) {
        progressState.running = false;
        publishStopping.value = false;
        if (deployAbortController === abortController && !connection.unconfirmed.value) deployAbortController = null;
        if (!publishConfirmOpen.value && !connection.unconfirmed.value) resetPublishWorkbench();
      }
    }
  };

  /**
   * 订阅后端仍在运行的目标任务，用于查看其他页面或用户发起的发布、回滚进度。
   * @param target 部署目标
   * @param snapshot 运行中任务快照
   */
  const subscribeRunningTargetProgress = async (target: DeployTarget, snapshot: DeployProgressSnapshot) => {
    if (!['deploy', 'rollback', 'undoRollback', 'start', 'stop', 'restart'].includes(snapshot.action)) {
      message.info('该后台任务请在对应功能入口查看进度');
      return;
    }
    progressMode.value = snapshot.action as DeployProgressMode;
    const sessionId = ++progressSessionId;
    const abortController = new AbortController();
    deployAbortController = abortController;
    activePublishTarget.value = target;
    if (snapshot.action !== 'deploy' && snapshot.result && 'projectId' in snapshot.result) {
      activeRecord.value = snapshot.result;
    }
    setTargetRuntimeSnapshot?.(snapshot);
    hydrateProgressFromSnapshot(snapshot);
    observedTask.value = { taskId: snapshot.taskId ?? undefined, operationId: snapshot.operationId };
    let shouldClearRuntime = false;
    if (snapshot.action === 'deploy') {
      publishStarted.value = true;
      publishConfirmOpen.value = true;
      rollbackProgressOpen.value = false;
    } else {
      publishStarted.value = false;
      publishConfirmOpen.value = false;
      rollbackProgressOpen.value = true;
    }

    try {
      const result = await subscribeTargetDeployProgress(target.id, target.projectType, {
        taskId: snapshot.taskId ?? undefined,
        operationId: snapshot.operationId,
        afterSeq: snapshot.lastSeq || undefined,
        signal: abortController.signal,
        onEvent: createScopedProgressHandler(sessionId),
        onConnection: createScopedConnectionHandler(sessionId),
      });
      if (sessionId !== progressSessionId) return;
      if (result.status === 'stopped') {
        shouldClearRuntime = true;
        progressState.stopped = true;
        progressState.title = '已停止';
        progressState.detail = '发布任务已停止，未进入上传产物阶段。';
        if (snapshot.action === 'deploy') {
          void notifyDeployResult({
            status: 'stopped',
            projectName: target.projectName,
            targetName: target.serverName || target.envName,
            envName: target.envName,
            stage: currentPublishStageKey.value || snapshot.currentStage,
            deployId: sessionId,
          });
        }
        scheduleRefreshAfterTask({ resetRecordsPage: true, force: true });
        return;
      }
      shouldClearRuntime = true;
      const actionLabel = getDeployProgressActionLabel(snapshot.action);
      message.success(`${actionLabel}完成`);
      const visitUrl = String(target.visitUrl || '').trim();
      const hasValidVisitUrl = Boolean(visitUrl && visitUrl !== '未配置' && visitUrl !== '-' && /^https?:\/\//i.test(visitUrl));

      if (snapshot.action === 'deploy') {
        void notifyDeployResult({
          status: 'success',
          projectName: target.projectName,
          targetName: target.serverName || target.envName,
          envName: target.envName,
          deployId: sessionId,
          visitUrl: hasValidVisitUrl ? visitUrl : undefined,
        });
      }
      scheduleRefreshAfterTask({ resetRecordsPage: true, force: true });
    } catch (error: any) {
      if (isAbortError(error) || abortController.signal.aborted || sessionId !== progressSessionId) return;
      if (isNotFoundError(error)) {
        clearTargetRuntimeSnapshot?.(target.id);
        message.info('当前任务已结束，请查看发布历史');
        scheduleRefreshAfterTask({ resetRecordsPage: true, force: true });
        resetPublishWorkbench();
        publishConfirmOpen.value = false;
        rollbackProgressOpen.value = false;
        return;
      }
      const isSshFailure = captureSshFailure(error);
      if (!isSshFailure && connection.handleError(error)) return;
      const errorMessage = getErrorMessage(error);
      shouldClearRuntime = true;
      appendProgressErrorLog(errorMessage, currentPublishStageKey.value || snapshot.currentStage);
      progressState.title = getDeployProgressFailureTitle({
        action: snapshot.action,
        events: progressState.logs,
        fallbackStage: currentPublishStageKey.value || snapshot.currentStage,
      });
      progressState.detail = snapshot.action === 'deploy' ? DEPLOY_FAILURE_BRIEF : errorMessage;
      if (snapshot.action === 'deploy') {
        void notifyDeployResult({
          status: 'error',
          projectName: target.projectName,
          targetName: target.serverName || target.envName,
          envName: target.envName,
          stage: currentPublishStageKey.value || snapshot.currentStage,
          errorMessage,
          deployId: sessionId,
        });
      }
    } finally {
      if (sessionId === progressSessionId) {
        progressState.running = false;
        publishStopping.value = false;
        if (deployAbortController === abortController && !connection.unconfirmed.value) deployAbortController = null;
        if (shouldClearRuntime) clearTargetRuntimeSnapshot?.(target.id);
        if (!publishConfirmOpen.value && !rollbackProgressOpen.value && !connection.unconfirmed.value) resetPublishWorkbench();
      }
    }
  };

  /**
   * 执行后端服务启停并展示实时进度。
   * @param target 后端部署目标
   * @param action 服务动作
   */
  const runTargetServiceAction = async (target: DeployTarget, action: 'start' | 'stop' | 'restart') => {
    if (!ensureCanStartOperation()) return;
    detachPublishProgressStream();
    progressMode.value = action;
    activePublishTarget.value = target;
    publishStarted.value = false;
    publishConfirmOpen.value = false;
    rollbackProgressOpen.value = true;
    const sessionId = ++progressSessionId;
    const abortController = new AbortController();
    deployAbortController = abortController;
    Object.assign(progressState, {
      percent: 0,
      title: `准备${getDeployProgressActionLabel(action)}`,
      detail: target.projectName || '当前后端服务',
      logs: [],
      running: true,
      stopped: false,
      sshFailure: null,
    });
    try {
      await runBackendServiceActionWithProgress(target.id, action, {
        signal: abortController.signal,
        onEvent: createScopedProgressHandler(sessionId),
        onConnection: createScopedConnectionHandler(sessionId),
      });
      if (sessionId !== progressSessionId || abortController.signal.aborted) return;
      message.success(`服务${getDeployProgressActionLabel(action)}完成`);
      scheduleRefreshAfterTask({ force: true });
    } catch (error: any) {
      if (isAbortError(error) || abortController.signal.aborted || sessionId !== progressSessionId) return;
      const isSshFailure = captureSshFailure(error);
      if (!isSshFailure && connection.handleError(error)) return;
      const errorMessage = getErrorMessage(error);
      appendProgressErrorLog(errorMessage, currentPublishStageKey.value || action);
      progressState.title = getDeployProgressFailureTitle({
        action,
        events: progressState.logs,
        fallbackStage: currentPublishStageKey.value || action,
      });
      progressState.detail = errorMessage;
      message.error(errorMessage);
      scheduleRefreshAfterTask({ force: true });
    } finally {
      if (sessionId === progressSessionId) {
        progressState.running = false;
        if (!connection.unconfirmed.value) clearTargetRuntimeSnapshot?.(target.id);
        if (deployAbortController === abortController && !connection.unconfirmed.value) deployAbortController = null;
      }
    }
  };

  /** 停止当前发布任务 */
  const stopCurrentPublish = async () => {
    const target = activePublishTarget.value;
    if (!publishStoppable.value || !target) {
      message.warning('上传产物后不可停止当前发布任务');
      return;
    }
    if (publishStopping.value) return;
    const sessionId = progressSessionId;
    publishStopping.value = true;
    try {
      await stopTargetDeploy(target.id, target.projectType, observedTask.value);
      if (sessionId === progressSessionId && progressState.running) {
        progressState.title = '停止中';
        progressState.detail = '已发出停止请求，等待任务结束';
      }
    } catch (error: any) {
      if (sessionId !== progressSessionId) return;
      publishStopping.value = false;
      message.error(getErrorMessage(error));
    }
  };

  /**
   * 执行回滚。
   * @param record 发布记录
   */
  const runRollback = async (record: DeployRecord) => {
    if (!ensureCanStartOperation()) return;
    detachPublishProgressStream();
    progressMode.value = 'rollback';
    const sessionId = ++progressSessionId;
    const abortController = new AbortController();
    deployAbortController = abortController;
    activeRecord.value = record;
    rollbackProgressOpen.value = true;
    Object.assign(progressState, { percent: 0, title: '准备回滚', detail: '', logs: [], running: true, stopped: false, sshFailure: null });
    try {
      await rollbackRecordWithProgress(record.id, record.projectType, { operator: userName.value || '' }, {
        signal: abortController.signal,
        onEvent: createScopedProgressHandler(sessionId),
        onConnection: createScopedConnectionHandler(sessionId),
      });
      if (sessionId !== progressSessionId || abortController.signal.aborted) return;
      message.success('回滚完成');
      scheduleRefreshAfterTask({ resetRecordsPage: true, force: true });
    } catch (error: any) {
      if (isAbortError(error) || abortController.signal.aborted || sessionId !== progressSessionId) return;
      const isSshFailure = captureSshFailure(error);
      if (!isSshFailure && connection.handleError(error)) return;
      const errorMessage = getErrorMessage(error);
      if (!isSshFailure && isDeployConflictError(error)) {
        message.warning(errorMessage);
        rollbackProgressOpen.value = false;
        resetPublishProgress();
        return;
      }
      appendProgressErrorLog(errorMessage);
      progressState.title = '回滚失败';
      progressState.detail = errorMessage;
      message.error(errorMessage);
    } finally {
      if (sessionId === progressSessionId) {
        progressState.running = false;
        if (deployAbortController === abortController && !connection.unconfirmed.value) deployAbortController = null;
      }
    }
  };

  /**
   * 执行撤销回滚。
   * @param record 发布记录
   */
  const runUndoRollback = async (record: DeployRecord) => {
    if (!ensureCanStartOperation()) return;
    detachPublishProgressStream();
    progressMode.value = 'undoRollback';
    const sessionId = ++progressSessionId;
    const abortController = new AbortController();
    deployAbortController = abortController;
    activeRecord.value = record;
    rollbackProgressOpen.value = true;
    Object.assign(progressState, { percent: 0, title: '准备撤销回滚', detail: '', logs: [], running: true, stopped: false, sshFailure: null });
    try {
      await undoRollbackRecordWithProgress(record.id, record.projectType, { operator: userName.value || '' }, {
        signal: abortController.signal,
        onEvent: createScopedProgressHandler(sessionId),
        onConnection: createScopedConnectionHandler(sessionId),
      });
      if (sessionId !== progressSessionId || abortController.signal.aborted) return;
      message.success('撤销回滚完成');
      scheduleRefreshAfterTask({ resetRecordsPage: true, force: true });
    } catch (error: any) {
      if (isAbortError(error) || abortController.signal.aborted || sessionId !== progressSessionId) return;
      const isSshFailure = captureSshFailure(error);
      if (!isSshFailure && connection.handleError(error)) return;
      const errorMessage = getErrorMessage(error);
      if (!isSshFailure && isDeployConflictError(error)) {
        message.warning(errorMessage);
        rollbackProgressOpen.value = false;
        resetPublishProgress();
        return;
      }
      appendProgressErrorLog(errorMessage);
      progressState.title = '撤销回滚失败';
      progressState.detail = errorMessage;
      message.error(errorMessage);
    } finally {
      if (sessionId === progressSessionId) {
        progressState.running = false;
        if (deployAbortController === abortController && !connection.unconfirmed.value) deployAbortController = null;
      }
    }
  };

  /**
   * 打开结构化回滚确认卡片。
   * @param record 发布记录
   * @param action 回滚类型
   */
  const openRollbackConfirm = (record: DeployRecord, action: DeployRecordAction = 'rollback') => {
    pendingRollbackRecord.value = record;
    pendingRollbackAction.value = action;
    rollbackConfirmOpen.value = true;
  };

  /**
   * 确认执行回滚或撤销回滚。
   */
  const confirmRollback = async () => {
    if (!pendingRollbackRecord.value) return;
    const record = pendingRollbackRecord.value;
    const action = pendingRollbackAction.value;
    rollbackConfirmOpen.value = false;
    if (action === 'undoRollback') {
      await runUndoRollback(record);
    } else {
      await runRollback(record);
    }
  };

  /**
   * 打开部署目标当前运行任务进度。
   * @description 发布类任务先打开抽屉显示加载态，再读取快照（10 秒超时），失败时在抽屉内提示并可重试（#61）。
   * @param target 部署目标
   */
  const openTargetProgress = async (target: DeployTarget) => {
    if (!ensureLoggedIn()) return;
    const runtimeHint = context?.targetRuntimeSnapshots?.value?.[target.id] as DeployProgressSnapshot | undefined;
    const opensPublishDrawer = !runtimeHint?.action || runtimeHint.action === 'deploy';
    const loadToken = ++progressLoadToken;
    if (opensPublishDrawer) {
      detachPublishProgressStream();
      progressMode.value = 'deploy';
      activePublishTarget.value = target;
      publishStarted.value = true;
      rollbackProgressOpen.value = false;
      resetPublishProgress();
      Object.assign(progressState, {
        running: true,
        title: '正在加载发布进度…',
        detail: runtimeHint?.operator ? `${runtimeHint.operator} 发起的发布，正在读取最新进度` : '正在读取最新进度',
        operator: runtimeHint?.operator || '',
        startedAt: runtimeHint?.startedAt || '',
      });
      progressLoading.value = true;
      publishConfirmOpen.value = true;
    }
    const handleTaskEnded = () => {
      clearTargetRuntimeSnapshot?.(target.id);
      if (opensPublishDrawer) {
        publishConfirmOpen.value = false;
        resetPublishWorkbench();
      }
      message.info('当前任务已结束，请查看发布历史');
      scheduleRefreshAfterTask({ resetRecordsPage: true, force: true });
    };
    try {
      const runningTask = await getTargetDeployProgress(target.id, target.projectType, undefined, { timeout: PROGRESS_SNAPSHOT_TIMEOUT_MS });
      if (loadToken !== progressLoadToken) return;
      progressLoading.value = false;
      if (!runningTask.running) {
        handleTaskEnded();
        return;
      }
      detachPublishProgressStream();
      void subscribeRunningTargetProgress(target, runningTask);
    } catch (error: any) {
      if (loadToken !== progressLoadToken) return;
      progressLoading.value = false;
      if (isNotFoundError(error)) {
        handleTaskEnded();
        return;
      }
      const isTimeout = error?.code === 'ECONNABORTED' || /timeout/i.test(String(error?.message || ''));
      const errorMessage = isTimeout
        ? `读取发布进度超时（${PROGRESS_SNAPSHOT_TIMEOUT_MS / 1000} 秒），请检查与中央服务的连接后重试`
        : getErrorMessage(error);
      if (opensPublishDrawer && publishConfirmOpen.value) {
        progressLoadError.value = errorMessage;
        Object.assign(progressState, { running: false, title: '进度加载失败', detail: errorMessage });
        return;
      }
      message.error(errorMessage);
    }
  };

  /** 抽屉内「重试」重新读取当前目标进度 */
  const reloadTargetProgress = () => {
    const target = activePublishTarget.value;
    if (target) void openTargetProgress(target);
  };

  /**
   * 打开发布确认弹窗。
   * @param target 部署目标
   */
  const openPublishConfirm = async (target: DeployTarget) => {
    if (!ensureLoggedIn()) return;
    const loadToken = ++progressLoadToken;
    if (publishStarted.value && activePublishTarget.value?.id === target.id) {
      publishConfirmOpen.value = true;
      return;
    }
    if (!ensureCanStartOperation()) return;
    try {
      const runningTask = await getTargetDeployProgress(target.id, target.projectType);
      if (loadToken !== progressLoadToken) return;
      if (runningTask && runningTask.running) {
        detachPublishProgressStream();
        void subscribeRunningTargetProgress(target, runningTask);
        return;
      }
    } catch (error: any) {
      if (loadToken !== progressLoadToken) return;
      if (!isNotFoundError(error)) {
        message.error(getErrorMessage(error));
        return;
      }
    }
    detachPublishProgressStream();
    activePublishTarget.value = target;
    publishStarted.value = false;
    resetPublishProgress();
    progressState.operator = userName.value || '';
    publishConfirmOpen.value = true;
  };

  /** 从确认弹窗开始发布 */
  const startPublishFromConfirm = async (options: StartPublishOptions = {}) => {
    if (!ensureCanStartOperation()) return;
    const target = activePublishTarget.value;
    if (!target) {
      message.warning('发布目标不存在，请刷新后重试');
      return;
    }
    publishStarted.value = true;
    publishConfirmOpen.value = true;
    await runDeploy(target, options);
  };

  /**
   * 从确认弹窗重新发布
   * @param options 发布启动选项
   */
  const republishFromConfirm = async (options: StartPublishOptions = {}) => {
    if (!ensureCanStartOperation()) return;
    const target = activePublishTarget.value;
    if (!target) {
      message.warning('发布目标不存在，请刷新后重试');
      return;
    }
    publishStarted.value = true;
    resetPublishProgress();
    await runDeploy(target, options);
  };

  /**
   * SSH 引导中的「重试」：发布沿用上一次发布参数，回滚类操作重新执行同一记录。
   * @description 主机密钥变化、登录失败不可重试，按钮不会出现。
   */
  const retryLastOperation = async () => {
    if (progressState.sshFailure && !progressState.sshFailure.retryable) return;
    const mode = progressMode.value;
    if (mode === 'deploy') {
      const retryOptions: StartPublishOptions = {
        ...lastPublishOptions,
        extraCleanupNames: [],
      };
      await republishFromConfirm(retryOptions);
      return;
    }
    if (mode === 'rollback' && activeRecord.value) {
      await runRollback(activeRecord.value);
      return;
    }
    if (mode === 'undoRollback' && activeRecord.value) {
      await runUndoRollback(activeRecord.value);
      return;
    }
    if (['start', 'stop', 'restart'].includes(mode) && activePublishTarget.value) {
      await runTargetServiceAction(activePublishTarget.value, mode as 'start' | 'stop' | 'restart');
    }
  };

  /** 清空发布进度和临时态 */
  const clearProgressData = () => {
    progressLoadToken += 1;
    detachPublishProgressStream();
    activePublishTarget.value = null;
    rollbackProgressOpen.value = false;
    rollbackConfirmOpen.value = false;
    pendingRollbackRecord.value = null;
    publishConfirmOpen.value = false;
    publishStarted.value = false;
    publishStopping.value = false;
    resetPublishProgress();
  };

  watch(publishConfirmOpen, (open) => {
    if (!open) progressLoadToken += 1;
    if (!open && progressLoading.value) {
      // 加载中关闭抽屉：作废本次加载，避免返回后又自动弹开
      progressLoading.value = false;
      resetPublishWorkbench();
      return;
    }
    if (!open && !progressState.running && !connection.unconfirmed.value) {
      resetPublishWorkbench();
    }
  });

  return {
    progressMode,
    resultUnconfirmed: connection.unconfirmed,
    reconnecting: connection.reconnecting,
    verifyingResult: connection.verifying,
    canVerifyResult: computed(() => Boolean(connection.resume.value)),
    verifyResult: connection.verify,
    rollbackProgressOpen,
    rollbackConfirmOpen,
    pendingRollbackRecord,
    pendingRollbackAction,
    publishConfirmOpen,
    publishStarted,
    publishStopping,
    publishStoppable,
    rollbackProgressTitle,
    activePublishTarget,
    progressState,
    detachPublishProgressStream,
    openTargetProgress,
    reloadTargetProgress,
    progressLoading,
    progressLoadError,
    openPublishConfirm,
    startPublishFromConfirm,
    republishFromConfirm,
    retryLastOperation,
    stopCurrentPublish,
    openRollbackConfirm,
    confirmRollback,
    runRollback,
    runUndoRollback,
    runTargetServiceAction,
    clearProgressData,
    userName,
    userRole,
    isSystemAdmin,
  };
}
