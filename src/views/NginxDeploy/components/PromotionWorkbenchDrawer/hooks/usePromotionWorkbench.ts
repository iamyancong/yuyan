/**
 * 单应用晋级工作台 Composable（供发布抽屉即时推进、矩阵/目标/历史延迟推进统一复用）。
 */

import { computed, reactive, ref, type Ref } from 'vue';
import message from 'ant-design-vue/es/message';
import {
  stopTargetDeploy,
  type DeployProgressEvent,
  type DeployRecord,
} from '@/api/deploy';
import {
  previewPipelinePromotion,
  promotePipelineTargetWithProgress,
  type PromotionPreviewResult,
  type PromotionSyncMode,
} from '@/api/deployPipeline';
import { getErrorMessage, isAbortError } from '../../../utils';
import { resolvePipelinePermissions } from '../../../hooks/pipelinePermissionPolicy';

export interface OpenPromotionConfirmParams {
  pipelineId: number;
  sourceTargetId: number;
  toStageId: number;
  modeOverride?: PromotionSyncMode;
}

interface UsePromotionWorkbenchParams {
  ensureLoggedIn: () => boolean;
  userName: Ref<string>;
  userRole: Ref<string>;
  onCompleted?: () => Promise<void> | void;
}

/**
 * 管理单应用晋级预检、同步模式临时切换、SSE 实时日志与停止控制。
 */
export function usePromotionWorkbench(params: UsePromotionWorkbenchParams) {
  const open = ref(false);
  const previewLoading = ref(false);
  const previewError = ref('');
  const preview = ref<PromotionPreviewResult | null>(null);
  const selectedMode = ref<PromotionSyncMode>('artifactSync');
  const forceInstallDependencies = ref(false);
  const cleanReplaceConfirmed = ref(false);

  const started = ref(false);
  const running = ref(false);
  const stopped = ref(false);
  const stopping = ref(false);
  const resultRecord = ref<DeployRecord | null>(null);
  const activeRequest = ref<OpenPromotionConfirmParams | null>(null);

  /** 当前账号的编排权限（viewer 只能预检，不能执行同步） */
  const permissions = computed(() => resolvePipelinePermissions(params.userRole.value));

  const progress = reactive({
    percent: 0,
    title: '',
    detail: '',
    stage: '',
    logs: [] as DeployProgressEvent[],
    error: '',
  });

  let abortController: AbortController | null = null;
  let sessionSeq = 0;

  const resetProgress = () => {
    started.value = false;
    running.value = false;
    stopped.value = false;
    stopping.value = false;
    resultRecord.value = null;
    progress.percent = 0;
    progress.title = '';
    progress.detail = '';
    progress.stage = '';
    progress.logs = [];
    progress.error = '';
    cleanReplaceConfirmed.value = false;
  };

  /** 拉取晋级预检（含 UAT 目录清理预览） */
  const loadPreview = async (req: OpenPromotionConfirmParams) => {
    previewLoading.value = true;
    previewError.value = '';
    try {
      const data = await previewPipelinePromotion(req.pipelineId, {
        sourceTargetId: req.sourceTargetId,
        toStageId: req.toStageId,
        modeOverride: req.modeOverride,
      });
      preview.value = data;
      selectedMode.value = data.effectiveSyncMode;
      // 非共享目录或与上次指纹一致时免额外勾选
      cleanReplaceConfirmed.value = Boolean(
        !data.cleanupPreview?.isSharedRoot || data.cleanupPreview?.matchesConfirmed || data.cleanupPreview?.directoryExists === false
      );
    } catch (error) {
      previewError.value = getErrorMessage(error);
      preview.value = null;
    } finally {
      previewLoading.value = false;
    }
  };

  /** 打开单应用晋级抽屉 */
  const openPromotionConfirm = async (req: OpenPromotionConfirmParams) => {
    if (!params.ensureLoggedIn()) return;
    if (running.value) {
      message.warning('当前已有环境同步任务正在执行，请先等待完成');
      open.value = true;
      return;
    }
    activeRequest.value = { ...req };
    resetProgress();
    open.value = true;
    await loadPreview(req);
  };

  /** 刷新预检 */
  const reloadPreview = async () => {
    if (!activeRequest.value) return;
    await loadPreview({
      ...activeRequest.value,
      modeOverride: selectedMode.value,
    });
  };

  /** 执行单应用晋级并订阅实时进度流 */
  const startPromotion = async () => {
    if (!params.ensureLoggedIn()) return;
    if (!permissions.value.canPromote) {
      message.warning(permissions.value.readonlyReason);
      return;
    }
    const req = activeRequest.value;
    const curPreview = preview.value;
    if (!req || !curPreview || !curPreview.canExecute) return;

    const currentSession = ++sessionSeq;
    abortController?.abort();
    abortController = new AbortController();

    resetProgress();
    started.value = true;
    running.value = true;
    progress.percent = 5;
    progress.title = `正在同步到 ${curPreview.toStage.envLabel}`;
    progress.detail = `${curPreview.sourceTarget.projectName} · ${curPreview.derivedDeployRoot}`;

    try {
      const record = await promotePipelineTargetWithProgress(
        req.pipelineId,
        {
          sourceTargetId: req.sourceTargetId,
          toStageId: req.toStageId,
          expectedSourceRecordId: curPreview.sourceVersion?.recordId,
          modeOverride: selectedMode.value,
          operator: params.userName.value || '',
          forceInstallDependencies: selectedMode.value === 'rebuildCommit' ? forceInstallDependencies.value : false,
          cleanReplaceConfirmed: cleanReplaceConfirmed.value,
          confirmedFingerprint: curPreview.cleanupPreview?.scopeFingerprint || undefined,
        },
        {
          signal: abortController.signal,
          onEvent(event) {
            if (currentSession !== sessionSeq) return;
            progress.logs = [...progress.logs, event];
            if (event.type === 'stage') {
              progress.stage = event.stage || '';
              if (typeof event.percent === 'number') progress.percent = event.percent;
              progress.title = event.message || progress.title;
              progress.detail = event.detail || '';
            } else if (event.type === 'error') {
              progress.error = event.message || '同步失败';
            }
          },
        }
      );
      if (currentSession !== sessionSeq) return;
      resultRecord.value = record;
      if (record.status === 'stopped') {
        stopped.value = true;
        progress.title = '同步已停止';
        progress.detail = '任务在进入远程上传前已停止';
      } else {
        progress.percent = 100;
        progress.title = `已成功同步至 ${curPreview.toStage.envLabel}`;
        progress.detail = `${curPreview.sourceTarget.projectName} (${String(record.commitSha || '').slice(0, 8)})`;
        message.success(`${curPreview.sourceTarget.projectName} 已同步到 ${curPreview.toStage.envLabel}`);
      }
      await params.onCompleted?.();
    } catch (error) {
      if (isAbortError(error) || currentSession !== sessionSeq) return;
      const errMsg = getErrorMessage(error);
      progress.error = errMsg;
      progress.title = `同步到 ${curPreview.toStage.envLabel} 失败`;
      progress.detail = errMsg;
      progress.logs = [
        ...progress.logs,
        { type: 'error', message: errMsg, timestamp: new Date().toISOString() },
      ];
      message.error(errMsg);
      await params.onCompleted?.();
    } finally {
      if (currentSession === sessionSeq) {
        running.value = false;
        stopping.value = false;
      }
    }
  };

  /** 停止当前同步任务（进入上传前支持） */
  const stopCurrentPromotion = async () => {
    const downstreamId = preview.value?.downstreamTarget?.id;
    stopping.value = true;
    try {
      if (downstreamId) {
        await stopTargetDeploy(downstreamId, 'frontend', {
          operator: params.userName.value || '',
          role: params.userRole.value || '',
        });
      } else {
        abortController?.abort();
      }
    } catch (error) {
      message.warning(getErrorMessage(error));
    } finally {
      stopping.value = false;
    }
  };

  return {
    permissions,
    open,
    previewLoading,
    previewError,
    preview,
    selectedMode,
    forceInstallDependencies,
    cleanReplaceConfirmed,
    started,
    running,
    stopped,
    stopping,
    resultRecord,
    progress,
    openPromotionConfirm,
    reloadPreview,
    startPromotion,
    stopCurrentPromotion,
  };
}
