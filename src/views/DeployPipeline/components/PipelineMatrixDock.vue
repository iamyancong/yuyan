<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import {
  DownOutlined,
  LinkOutlined,
  ThunderboltOutlined,
  UpOutlined,
} from '@ant-design/icons-vue';
import type { DeployTarget } from '@/api/deploy';
import type {
  AutoSyncOverrideValue,
  DeployPipelineMatrix,
  DeployPipelineOverridePayload,
  PipelineMatrixRow,
} from '@/api/deployPipeline';
import {
  countPendingPromotionApps,
  getPromotionSyncModeLabel,
  type PipelineMatrixFilterPill,
} from '@/views/NginxDeploy/hooks/pipelineMatrixPolicy';
import PipelineMatrixTable from '@/views/NginxDeploy/components/DeployPipelineTab/components/PipelineMatrixTable.vue';

defineOptions({ name: 'PipelineMatrixDock' });

const props = defineProps<{
  matrix: DeployPipelineMatrix | null;
  rows: PipelineMatrixRow[];
  allTargets?: DeployTarget[];
  loading: boolean;
  filterPill: PipelineMatrixFilterPill;
  keyword: string;
  selectedSourceTargetIds: number[];
  /** 只读账号（viewer） */
  readonly?: boolean;
  /** 中心服务不可用 / 数据加载失败：批量同步等写操作置灰并说明 */
  centralUnavailable?: boolean;
  /** 批量设置自动同步进行中 */
  batchAutoSyncLoading?: boolean;
}>();

const emit = defineEmits<{
  'update:filterPill': [value: PipelineMatrixFilterPill];
  'update:keyword': [value: string];
  'update:selectedSourceTargetIds': [value: number[]];
  promoteRow: [row: PipelineMatrixRow];
  openBatchPromote: [];
  batchSetAutoSync: [value: AutoSyncOverrideValue];
  saveOverride: [payload: DeployPipelineOverridePayload, tip?: string];
  deleteOverride: [overrideId: number];
  goDeployCenter: [];
}>();

const collapsed = ref(false);
const dockRef = ref<HTMLElement | null>(null);
const dockHeight = ref(340);
const dragging = ref(false);

const pendingCount = computed(() => countPendingPromotionApps(props.matrix?.summary));
const transitionTitle = computed(() => {
  const t = props.matrix?.activeTransition;
  return t ? `${t.fromEnvLabel} → ${t.toEnvLabel}` : '跨环境版本对齐矩阵';
});

const syncModeLabel = computed(() =>
  getPromotionSyncModeLabel(props.matrix?.activeTransition?.defaultSyncMode)
);

// 上下拖拽调节矩阵高度
let dragStartY = 0;
let dragStartHeight = 0;

const handleMouseMove = (event: MouseEvent) => {
  if (!dragging.value) return;
  dockHeight.value = Math.max(0, dragStartHeight + dragStartY - event.clientY);
};

const stopDrag = () => {
  if (dragging.value && dockRef.value) {
    // 记录布局约束后的实际高度，下一次拖拽从当前位置开始。
    dockHeight.value = dockRef.value.getBoundingClientRect().height;
  }
  dragging.value = false;
  window.removeEventListener('mousemove', handleMouseMove);
  window.removeEventListener('mouseup', stopDrag);
};

const startResize = (event: MouseEvent) => {
  dragStartHeight = collapsed.value
    ? dockHeight.value
    : (dockRef.value?.getBoundingClientRect().height ?? dockHeight.value);
  dragStartY = event.clientY;
  collapsed.value = false;
  dragging.value = true;
  window.addEventListener('mousemove', handleMouseMove);
  window.addEventListener('mouseup', stopDrag);
};

onUnmounted(() => {
  stopDrag();
});
</script>

<template>
  <section
    ref="dockRef"
    class="pipeline-matrix-dock"
    :class="{ 'is-collapsed': collapsed, 'is-resizing': dragging }"
    :style="collapsed ? undefined : { height: `${dockHeight}px` }"
  >
    <!-- 顶部拖拽调高分隔条 -->
    <div
      class="pipeline-matrix-dock__resizer"
      title="上下拖拽调节版本对齐矩阵高度"
      @mousedown.prevent="startResize"
    >
      <span class="resizer-pill" />
    </div>

    <!-- 停靠坞标题栏 -->
    <div class="pipeline-matrix-dock__header" @dblclick="collapsed = !collapsed">
      <div class="dock-header__left">
        <span class="dock-header__badge">
          <ThunderboltOutlined />
          <span>{{ transitionTitle }}</span>
        </span>
        <a-tag :bordered="false" color="geekblue" style="margin: 0">{{ syncModeLabel }}</a-tag>
        <span v-if="matrix" class="dock-header__summary">
          共 <strong>{{ matrix.summary.total }}</strong> 个应用 ·
          <strong class="is-pending">{{ pendingCount }}</strong> 待同步 ·
          <strong class="is-aligned">{{ matrix.summary.aligned }}</strong> 已对齐
        </span>
      </div>

      <div class="dock-header__right">
        <button
          type="button"
          class="dock-header__btn"
          title="前往部署中心查看所有目标与历史"
          @click="emit('goDeployCenter')"
        >
          <LinkOutlined />
          <span>部署中心</span>
        </button>
        <button
          type="button"
          class="dock-header__btn"
          :title="collapsed ? '展开版本对齐矩阵' : '收起矩阵，全屏专注画布'"
          @click="collapsed = !collapsed"
        >
          <UpOutlined v-if="collapsed" />
          <DownOutlined v-else />
          <span>{{ collapsed ? '展开矩阵' : '收起' }}</span>
        </button>
      </div>
    </div>

    <!-- 复用已验证的高性能版本对齐矩阵表 -->
    <div v-show="!collapsed" class="pipeline-matrix-dock__body">
      <PipelineMatrixTable
        v-if="matrix"
        :matrix="matrix"
        :rows="rows"
        :all-targets="allTargets"
        :loading="loading"
        :filter-pill="filterPill"
        :keyword="keyword"
        :selected-source-target-ids="selectedSourceTargetIds"
        :readonly="readonly"
        :central-unavailable="centralUnavailable"
        :batch-auto-sync-loading="batchAutoSyncLoading"
        fit-container
        @update:filter-pill="(v) => emit('update:filterPill', v)"
        @update:keyword="(v) => emit('update:keyword', v)"
        @update:selected-source-target-ids="(v) => emit('update:selectedSourceTargetIds', v)"
        @promote-row="(row) => emit('promoteRow', row)"
        @open-batch-promote="emit('openBatchPromote')"
        @batch-set-auto-sync="(val) => emit('batchSetAutoSync', val)"
        @save-override="(payload, tip) => emit('saveOverride', payload, tip)"
        @delete-override="(oid) => emit('deleteOverride', oid)"
      />
    </div>
  </section>
</template>
