/**
 * 批量同步两阶段抽屉状态管理 Composable。
 * @description 阶段一：并发预检并高亮风险/自动托管项（可剔除）；阶段二：一次确认后独立调度执行、定时轮询进度与日志、失败项一键重试。
 */

import { computed, onScopeDispose, ref, watch, type Ref } from 'vue';
import message from 'ant-design-vue/es/message';
import {
  getBatchPipelinePromotion,
  previewBatchPipelinePromotion,
  retryBatchPipelinePromotionFailed,
  startBatchPipelinePromotion,
  type BatchPromotionBatch,
  type BatchPromotionItem,
  type BatchPromotionPreviewItem,
} from '@/api/deployPipeline';
import { getErrorMessage } from '../../../../../utils';

interface UseBatchPromoteParams {
  open: Ref<boolean>;
  pipelineId: Ref<number | null>;
  toStageId: Ref<number | null>;
  sourceTargetIds: Ref<number[]>;
  userName: Ref<string>;
  onCompleted?: () => Promise<void> | void;
}

export function useBatchPromote(params: UseBatchPromoteParams) {
  const phase = ref<'preview' | 'running'>('preview');
  const previewLoading = ref(false);
  const previewItems = ref<BatchPromotionPreviewItem[]>([]);
  const excludedIds = ref<Set<number>>(new Set());

  const starting = ref(false);
  const retrying = ref(false);
  const batch = ref<BatchPromotionBatch | null>(null);
  const activeLogTargetId = ref<number | null>(null);
  /** 用户是否手动点选过日志条目（手动选择后不再自动跳转） */
  const logPinnedByUser = ref(false);

  /** 手动切换查看某一项的实时日志 */
  const selectLogItem = (sourceTargetId: number) => {
    activeLogTargetId.value = sourceTargetId;
    logPinnedByUser.value = true;
  };

  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const stopPolling = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  /** 阶段一最终将参与同步的合法条目 */
  const readyPreviewItems = computed(() =>
    previewItems.value.filter(
      (item) =>
        item.ok &&
        item.preview?.canExecute &&
        item.preview?.cleanupPreview?.riskLevel !== 'block' &&
        !excludedIds.value.has(item.sourceTargetId)
    )
  );

  /** 批次内各类状态统计 */
  const batchCounts = computed(() => {
    const items = batch.value?.items || [];
    return {
      total: items.length,
      success: items.filter((i) => i.status === 'success').length,
      running: items.filter((i) => i.status === 'running' || i.status === 'queued').length,
      failed: items.filter((i) => i.status === 'failed' || i.status === 'stopped').length,
    };
  });

  /** 当前展开查看实时日志的单项 */
  const activeLogItem = computed<BatchPromotionItem | null>(() => {
    const items = batch.value?.items || [];
    if (!items.length) return null;
    return items.find((i) => i.sourceTargetId === activeLogTargetId.value) || items[0] || null;
  });

  const loadBatchPreview = async () => {
    const pid = params.pipelineId.value;
    const toStageId = params.toStageId.value;
    const ids = params.sourceTargetIds.value;
    if (!pid || !ids.length) {
      previewItems.value = [];
      return;
    }
    previewLoading.value = true;
    excludedIds.value = new Set();
    try {
      const res = await previewBatchPipelinePromotion(pid, {
        toStageId: toStageId || undefined,
        sourceTargetIds: ids,
      });
      previewItems.value = res.items || [];
    } catch (error) {
      message.error(getErrorMessage(error));
      previewItems.value = [];
    } finally {
      previewLoading.value = false;
    }
  };

  const pollBatchOnce = async (batchId: string) => {
    try {
      const latest = await getBatchPipelinePromotion(batchId);
      batch.value = latest;
      if (latest.status !== 'running') {
        stopPolling();
        // 批次结束且存在失败项时，未手动选择的情况下自动定位到首个失败项日志，便于直接排查
        const firstFailed = latest.items.find((i) => i.status === 'failed' || i.status === 'stopped');
        if (firstFailed && !logPinnedByUser.value) activeLogTargetId.value = firstFailed.sourceTargetId;
        await params.onCompleted?.();
        if (latest.status === 'completed') {
          message.success(`批量同步完成，共成功 ${latest.items.length} 项`);
        } else if (latest.status === 'partial_failed') {
          message.warning('批量同步结束，部分应用失败，可点击「一键重试失败项」');
        } else {
          message.error('批量同步失败，请点击条目查看日志');
        }
      }
    } catch {
      // 单次轮询网络抖动不终止轮询
    }
  };

  const startPolling = (batchId: string) => {
    stopPolling();
    pollTimer = setInterval(() => {
      void pollBatchOnce(batchId);
    }, 1200);
  };

  const toggleItemIncluded = (sourceTargetId: number, included: boolean) => {
    const next = new Set(excludedIds.value);
    if (included) next.delete(sourceTargetId);
    else next.add(sourceTargetId);
    excludedIds.value = next;
  };

  const confirmStartBatch = async () => {
    const pid = params.pipelineId.value;
    const toStageId = params.toStageId.value;
    const ready = readyPreviewItems.value;
    if (!pid || !ready.length) return;

    starting.value = true;
    try {
      const created = await startBatchPipelinePromotion(pid, {
        toStageId: toStageId || undefined,
        operator: params.userName.value || '',
        items: ready.map((item) => ({
          sourceTargetId: item.sourceTargetId,
          expectedSourceRecordId: item.preview?.sourceVersion?.recordId,
          modeOverride: item.preview?.effectiveSyncMode,
          cleanReplaceConfirmed: true,
          confirmedFingerprint: item.preview?.cleanupPreview?.scopeFingerprint || undefined,
        })),
      });
      batch.value = created;
      activeLogTargetId.value = created.items[0]?.sourceTargetId ?? null;
      logPinnedByUser.value = false;
      phase.value = 'running';
      if (created.status === 'running') {
        startPolling(created.id);
      } else {
        await params.onCompleted?.();
      }
    } catch (error) {
      message.error(getErrorMessage(error));
    } finally {
      starting.value = false;
    }
  };

  const retryFailedItems = async () => {
    const currentBatch = batch.value;
    if (!currentBatch?.id) return;
    retrying.value = true;
    try {
      const nextBatch = await retryBatchPipelinePromotionFailed(currentBatch.id, {
        operator: params.userName.value || '',
      });
      batch.value = nextBatch;
      activeLogTargetId.value = nextBatch.items[0]?.sourceTargetId ?? null;
      logPinnedByUser.value = false;
      if (nextBatch.status === 'running') {
        startPolling(nextBatch.id);
      } else {
        await params.onCompleted?.();
      }
    } catch (error) {
      message.error(getErrorMessage(error));
    } finally {
      retrying.value = false;
    }
  };

  watch(
    () => params.open.value,
    (isOpen) => {
      if (isOpen) {
        if (!batch.value || batch.value.status !== 'running') {
          phase.value = 'preview';
          batch.value = null;
          activeLogTargetId.value = null;
          void loadBatchPreview();
        } else {
          phase.value = 'running';
          startPolling(batch.value.id);
        }
      } else {
        stopPolling();
      }
    },
    // 抽屉按 everOpened 懒挂载：首次挂载时 open 已为 true，必须 immediate 才会触发首轮预检
    { immediate: true }
  );

  onScopeDispose(stopPolling);

  return {
    phase,
    previewLoading,
    previewItems,
    excludedIds,
    readyPreviewItems,
    starting,
    retrying,
    batch,
    batchCounts,
    activeLogTargetId,
    activeLogItem,
    loadBatchPreview,
    selectLogItem,
    toggleItemIncluded,
    confirmStartBatch,
    retryFailedItems,
  };
}
