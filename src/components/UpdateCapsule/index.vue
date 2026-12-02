<script setup lang="ts">
import { computed, ref } from 'vue';
import { useAppUpdate } from './hooks/useAppUpdate';
import { formatCapsuleProgressLabel, formatVersion, STATUS_CONFIG_MAP } from './constant';

defineOptions({ name: 'UpdateCapsule' });

const {
  hasUpdate,
  capsuleVisible,
  updateState,
  updatePercent,
  latestVersion,
  updateLogs,
  handleCapsuleClick,
} = useAppUpdate();

/** 更新说明确认层是否展开。 */
const popoverOpen = ref(false);

/** 当前状态对应的胶囊配置。 */
const config = computed(() => STATUS_CONFIG_MAP[updateState.value.status]);

/** 带统一 `v` 前缀的版本号。 */
const versionLabel = computed(() => formatVersion(latestVersion.value));

/** 胶囊文案：区分就绪态、服务端准备态、本机下载态与失败重试态。 */
const capsuleLabel = computed(() => formatCapsuleProgressLabel(
  updateState.value.status,
  latestVersion.value,
  updatePercent.value,
  updateState.value.bytesPerSecond,
  config.value.label
));

/** 支持键盘打开或关闭更新说明确认层。 */
const handleKeydown = (event: KeyboardEvent) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  popoverOpen.value = !popoverOpen.value;
};

/** 失败态支持键盘触发一键重试。 */
const handleRetryKeydown = (event: KeyboardEvent) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  handleCapsuleClick();
};

/** 用户在查看更新说明后确认安装。 */
const confirmInstall = () => {
  popoverOpen.value = false;
  handleCapsuleClick();
};
</script>

<template>
  <template v-if="capsuleVisible">
    <a-popover
      v-if="hasUpdate"
      v-model:open="popoverOpen"
      trigger="click"
      placement="bottomLeft"
    >
      <template #content>
        <div class="update-ready-panel">
          <div class="update-ready-title">新版本 {{ versionLabel }} 已准备完成</div>
          <div class="update-ready-hint">确认后将安全停止本地服务、覆盖安装并自动重启</div>
          <div class="update-ready-logs">{{ updateLogs }}</div>
          <div class="update-ready-actions">
            <a-button size="small" @click="popoverOpen = false">稍后</a-button>
            <a-button type="primary" size="small" @click="confirmInstall">立即安装</a-button>
          </div>
        </div>
      </template>

      <div
        class="update-capsule"
        :class="config.className"
        role="button"
        tabindex="0"
        :aria-label="capsuleLabel"
        :aria-expanded="popoverOpen"
        @keydown="handleKeydown"
      >
        <div class="glass-glare"></div>
        <span class="capsule-led"></span>
        <component :is="config.icon" class="capsule-icon" />
        <span class="capsule-label">{{ capsuleLabel }}</span>
      </div>
    </a-popover>

    <div
      v-else-if="updateState.status === 'preparing' || updateState.status === 'downloading'"
      class="update-capsule"
      :class="config.className"
      role="status"
      aria-live="polite"
      :aria-label="capsuleLabel"
    >
      <div class="progress-bar-bg" :style="{ width: `${updatePercent}%` }"></div>
      <div class="glass-glare"></div>
      <span class="capsule-led"></span>
      <component :is="config.icon" class="capsule-icon" />
      <span class="progress-text">{{ capsuleLabel }}</span>
    </div>

    <a-tooltip
      v-else-if="updateState.status === 'error'"
      :title="updateState.error || '更新包准备失败，点击重新下载'"
      placement="bottomLeft"
    >
      <div
        class="update-capsule"
        :class="config.className"
        role="button"
        tabindex="0"
        :aria-label="capsuleLabel"
        @click="handleCapsuleClick"
        @keydown="handleRetryKeydown"
      >
        <div class="glass-glare"></div>
        <span class="capsule-led"></span>
        <component :is="config.icon" class="capsule-icon" />
        <span class="capsule-label">{{ capsuleLabel }}</span>
      </div>
    </a-tooltip>
  </template>
</template>

<style scoped lang="less">
@import './style.less';
</style>
