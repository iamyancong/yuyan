<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { defineResilientAsyncComponent } from '@/utils/resilientAsyncComponent';
import { hasAnyVisibleOverlay, type NginxDeployOverlayHostProps } from './constant';
import {
  OVERLAY_PREFETCH_DELAYS,
  scheduleAfterFirstPaint,
  type CancelableSchedule,
} from './overlayPrefetchPolicy';

defineOptions({ name: 'NginxDeployOverlayHost' });

const props = defineProps<NginxDeployOverlayHostProps>();

/** 重型弹窗与抽屉仅在首次打开或静默预热后加载 */
const NginxDeployOverlays = defineResilientAsyncComponent(() => import('../NginxDeployOverlays/index.vue'));

/** 当前是否存在需要渲染的部署弹层 */
const hasVisibleOverlay = computed(() => hasAnyVisibleOverlay(props));

/** 首次有任意弹层打开（或完成编辑弹窗静默预热）后保持保活，避免重复卸载重建 */
const hasEverOpened = ref(false);
/** 编辑部署目标弹窗静默预热标记（隐藏态提前完成 Formily 45 字段冷初始化，彻底消除 WKWebView 首次点击顿挫） */
const prewarmTargetModal = ref(false);

watch(
  hasVisibleOverlay,
  (visible) => {
    if (visible && !hasEverOpened.value) {
      hasEverOpened.value = true;
    }
  },
  { immediate: true }
);

const pendingSchedules: CancelableSchedule[] = [];
let unmounted = false;

/**
 * 首屏双帧绘制完成后分阶段错峰预加载：
 * - Tier 1 (120ms): 仅拉取编辑弹窗所需 chunk，拉完后在隐藏态静默预热 Formily 实例（跳过 FormGrid 30 次 window.resize 回流）
 * - Tier 2 (1400ms): 预加载常用发布/进度/服务器弹层
 * - Tier 3 (2600ms): 错峰预加载重型目录与 Nginx 配置抽屉，避免 macOS WKWebView 并发解析争抢主线程
 */
onMounted(() => {
  pendingSchedules.push(
    scheduleAfterFirstPaint(() => {
      void Promise.all([
        import('../NginxDeployOverlays/index.vue'),
        import('../DeployTargetConfigModal/index.vue'),
      ])
        .then(() => {
          if (unmounted) return;
          pendingSchedules.push(
            scheduleAfterFirstPaint(() => {
              if (unmounted) return;
              hasEverOpened.value = true;
              prewarmTargetModal.value = true;
            }, OVERLAY_PREFETCH_DELAYS.prewarmYieldMs)
          );
        })
        .catch(() => undefined);
    }, OVERLAY_PREFETCH_DELAYS.targetModalMs)
  );

  pendingSchedules.push(
    scheduleAfterFirstPaint(() => {
      void import('../PublishConfirmModal/index.vue');
      void import('../ProgressPanel/index.vue');
      void import('../ServerConfigDrawer/index.vue');
    }, OVERLAY_PREFETCH_DELAYS.commonOverlaysMs)
  );

  pendingSchedules.push(
    scheduleAfterFirstPaint(() => {
      void import('../NginxRuntimeDrawer/index.vue');
      void import('../RemoteFsBrowseDrawer/index.vue');
      void import('../NginxConfigDrawer/index.vue');
    }, OVERLAY_PREFETCH_DELAYS.heavyDrawersMs)
  );
});

onBeforeUnmount(() => {
  unmounted = true;
  pendingSchedules.splice(0).forEach((handle) => handle.cancel());
});
</script>

<template>
  <NginxDeployOverlays
    v-if="hasEverOpened"
    :prewarm-target-modal="prewarmTargetModal"
    :lifecycle-state="lifecycleState"
    :server-state="serverState"
    :target-state="targetState"
    :record-state="recordState"
    :progress-state="progressState"
    :open-api-state="openApiState"
    :pipeline-state="pipelineState"
    :promotion-state="promotionState"
  />
</template>
