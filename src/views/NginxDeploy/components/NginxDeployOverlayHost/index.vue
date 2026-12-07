<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { defineResilientAsyncComponent } from '@/utils/resilientAsyncComponent';
import { hasAnyVisibleOverlay, type NginxDeployOverlayHostProps } from './constant';

defineOptions({ name: 'NginxDeployOverlayHost' });

const props = defineProps<NginxDeployOverlayHostProps>();

/** 重型弹窗与抽屉仅在首次打开时加载 */
const NginxDeployOverlays = defineResilientAsyncComponent(() => import('../NginxDeployOverlays/index.vue'));

/** 当前是否存在需要渲染的部署弹层 */
const hasVisibleOverlay = computed(() => hasAnyVisibleOverlay(props));

/** 首次有任意弹层打开后保持保活，避免全部关闭后整树卸载销毁导致二次打开重新渲染与保活失效 */
const hasEverOpened = ref(false);
watch(
  hasVisibleOverlay,
  (visible) => {
    if (visible && !hasEverOpened.value) {
      hasEverOpened.value = true;
    }
  },
  { immediate: true }
);

/**
 * 首屏挂载后利用浏览器空闲调度预加载核心抽屉与弹层 chunk，消除首次点击时的网络拉取顿挫
 */
onMounted(() => {
  const scheduleIdlePrefetch = window.requestIdleCallback || ((cb: () => void) => setTimeout(cb, 1200));
  scheduleIdlePrefetch(() => {
    void import('../NginxDeployOverlays/index.vue');
    // 发布抽屉与进度面板最常用，提前取回，镜像更新后也能尽早暴露 chunk 失效（#61）
    void import('../PublishConfirmModal/index.vue');
    void import('../ProgressPanel/index.vue');
    void import('../ServerConfigDrawer/index.vue');
    void import('../NginxRuntimeDrawer/index.vue');
    void import('../DeployTargetConfigModal/index.vue');
    void import('../RemoteFsBrowseDrawer/index.vue');
    void import('../NginxConfigDrawer/index.vue');
  });
});
</script>

<template>
  <NginxDeployOverlays
    v-if="hasEverOpened"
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
