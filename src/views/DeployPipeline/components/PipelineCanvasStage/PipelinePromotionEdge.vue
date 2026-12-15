<script setup lang="ts">
import { computed } from 'vue';
import {
  CheckCircleFilled,
  CloseOutlined,
  ExclamationCircleFilled,
  RetweetOutlined,
  SyncOutlined,
  ThunderboltFilled,
  ToolOutlined,
} from '@ant-design/icons-vue';
import { EdgeLabelRenderer, getBezierPath, type Position } from '@xyflow/vue';
import {
  canEnableEdgeAutoSync,
  canToggleEdgeAutoSync,
  formatAutoSyncLastRunMeta,
  getEdgeAutoSyncToggleTitle,
} from '../../hooks/pipelineAutoSyncPolicy';
import type { PromotionEdgeData } from '../../types';

defineOptions({ name: 'PipelinePromotionEdge' });

const props = defineProps<{
  id: string;
  source: string;
  target: string;
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourcePosition: Position;
  targetPosition: Position;
  data?: PromotionEdgeData;
  selected?: boolean;
}>();

const emit = defineEmits<{
  (e: 'selectEdge', edgeId: string): void;
  (e: 'toggleSyncMode', edgeId: string): void;
  (e: 'toggleAutoSync', edgeId: string): void;
  (e: 'removeEdge', edgeId: string): void;
  (e: 'quickPromote', edgeId: string): void;
}>();

/** 平滑贝塞尔路径及中点坐标 */
const bezierGeometry = computed(() => {
  const [path, labelX, labelY] = getBezierPath({
    sourceX: props.sourceX,
    sourceY: props.sourceY,
    sourcePosition: props.sourcePosition,
    targetX: props.targetX,
    targetY: props.targetY,
    targetPosition: props.targetPosition,
    curvature: 0.24,
  });
  return { path, labelX, labelY };
});

/** 唯一 SVG 渐变与滤镜 ID，防止多边相互覆盖 */
const gradientId = computed(() => `yuyan-edge-grad-${props.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`);
const particleGradId = computed(() => `yuyan-edge-dot-${props.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`);
const arrowMarkerId = computed(() => `yuyan-edge-arrow-${props.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`);

const isArtifactSync = computed(() => (props.data?.syncMode || 'artifactSync') === 'artifactSync');
const canEnableAutoSync = computed(() => canEnableEdgeAutoSync(props.data?.syncMode));
const isAutoSyncEnabled = computed(() => Boolean(props.data?.autoSync));
const canToggleAutoSync = computed(() => canToggleEdgeAutoSync(props.data?.syncMode, isAutoSyncEnabled.value));
const autoSyncButtonTitle = computed(() => getEdgeAutoSyncToggleTitle(props.data?.syncMode, isAutoSyncEnabled.value));
const autoSyncBadgeTitle = computed(() =>
  isArtifactSync.value
    ? '已开启自动同步：上游发布生效后自动同步到下游'
    : '已配置自动同步，但当前同步方式为「同 Commit 重建」，触发时将自动跳过'
);
const autoSyncLastRunDisplay = computed(() => formatAutoSyncLastRunMeta(props.data?.autoSyncLastRun));
const isActive = computed(() => Boolean(props.data?.isActiveTransition || props.selected));
const isSyncing = computed(() => Boolean(props.data?.syncing));
const hasPending = computed(() => Number(props.data?.pendingCount || 0) > 0);
const hasAmbiguous = computed(() => Number(props.data?.ambiguousCount || 0) > 0);
const isAligned = computed(
  () =>
    Boolean(props.data?.isActiveTransition) &&
    Number(props.data?.totalCount || 0) > 0 &&
    !hasPending.value &&
    !hasAmbiguous.value
);

/** 是否开启动态流光（激活边、有待同步、同步中，或编辑态选中时开启；失活页面自动暂停） */
const showEnergyFlow = computed(() => {
  if (props.data?.animationPaused) return false;
  return isSyncing.value || hasPending.value || isActive.value;
});

/** 光点巡航周期（同步中加速流转，待同步舒缓呼吸流动） */
const particleDuration = computed(() => {
  if (isSyncing.value) return '1.1s';
  if (hasPending.value) return '2.2s';
  return '3.1s';
});

/** 同步策略短文案 */
const syncModeLabel = computed(() => (isArtifactSync.value ? '复用产物直推' : '同 Commit 重建'));

/** 胶囊状态视觉类 */
const stateToneClass = computed(() => {
  if (isSyncing.value) return 'is-syncing';
  if (hasAmbiguous.value) return 'is-warning';
  if (hasPending.value) return 'is-pending';
  if (isAligned.value) return 'is-aligned';
  return 'is-idle';
});
</script>

<template>
  <g
    class="c4d-promotion-edge"
    :class="[stateToneClass, { 'is-active': isActive, 'is-selected': selected, 'is-rebuild': !isArtifactSync }]"
    @click.stop="emit('selectEdge', id)"
  >
    <defs>
      <linearGradient :id="gradientId" gradientUnits="userSpaceOnUse" :x1="sourceX" :y1="sourceY" :x2="targetX" :y2="targetY">
        <stop offset="0%" class="c4d-edge-stop-start" />
        <stop offset="52%" class="c4d-edge-stop-mid" />
        <stop offset="100%" class="c4d-edge-stop-end" />
      </linearGradient>

      <radialGradient :id="particleGradId">
        <stop offset="0%" stop-color="#ffffff" stop-opacity="1" />
        <stop offset="45%" class="c4d-edge-stop-mid" stop-opacity="0.95" />
        <stop offset="100%" class="c4d-edge-stop-end" stop-opacity="0" />
      </radialGradient>

      <marker
        :id="arrowMarkerId"
        viewBox="0 0 12 12"
        refX="9"
        refY="6"
        markerWidth="8"
        markerHeight="8"
        orient="auto-start-reverse"
      >
        <path
          d="M 1.5 2 L 10 6 L 1.5 10 L 3.8 6 Z"
          class="c4d-edge-arrow-head"
          :class="{ 'is-active': isActive || hasPending }"
        />
      </marker>
    </defs>

    <!-- 透明宽热区：提升连线点击和悬浮容错 -->
    <path :d="bezierGeometry.path" fill="none" stroke="transparent" stroke-width="26" class="c4d-edge-hit-area" />

    <!-- Layer 1：C4D 霓虹柔光底层轨道 -->
    <path
      :d="bezierGeometry.path"
      fill="none"
      :stroke="`url(#${gradientId})`"
      class="c4d-edge-glow-track"
      :class="{ 'is-active': isActive || hasPending || isSyncing }"
    />

    <!-- Layer 2：核心渐变主光轨 -->
    <path
      :d="bezierGeometry.path"
      fill="none"
      :stroke="`url(#${gradientId})`"
      :marker-end="`url(#${arrowMarkerId})`"
      class="c4d-edge-core-track"
      :class="{ 'is-active': isActive, 'is-rebuild': !isArtifactSync }"
    />

    <!-- Layer 3：能量虚线流光叠加层 -->
    <path
      v-if="showEnergyFlow"
      :d="bezierGeometry.path"
      fill="none"
      :stroke="`url(#${gradientId})`"
      class="c4d-edge-energy-dash"
      :class="{ 'is-fast': isSyncing }"
    />

    <!-- Layer 4：沿曲线平滑穿梭的 C4D 能量光点（附柔光尾晕） -->
    <g v-if="showEnergyFlow" class="c4d-edge-particle-group">
      <circle r="7.5" :fill="`url(#${particleGradId})`" opacity="0.88">
        <animateMotion :dur="particleDuration" repeatCount="indefinite" :path="bezierGeometry.path" />
      </circle>
      <circle r="2.6" fill="#ffffff" opacity="0.98">
        <animateMotion :dur="particleDuration" repeatCount="indefinite" :path="bezierGeometry.path" />
      </circle>
    </g>
  </g>

  <!-- 中点悬浮 C4D 玻璃交互胶囊 -->
  <EdgeLabelRenderer>
    <div
      class="c4d-edge-label-wrap nodrag nopan"
      :data-edge-id="id"
      :style="{
        transform: `translate(-50%, -50%) translate(${bezierGeometry.labelX}px, ${bezierGeometry.labelY}px)`,
      }"
    >
      <div
        class="c4d-edge-pill"
        :class="[stateToneClass, { 'is-active': isActive, 'is-selected': selected }]"
        @click.stop="emit('selectEdge', id)"
      >
        <span class="c4d-edge-pill__mode-icon">
          <ThunderboltFilled v-if="isArtifactSync" />
          <ToolOutlined v-else />
        </span>

        <span class="c4d-edge-pill__text">
          <span class="c4d-edge-chip__label">{{ syncModeLabel }}</span>
        </span>

        <!-- 运维态自动同步徽标与最近执行结果 -->
        <span
          v-if="!data?.editable && isAutoSyncEnabled"
          class="c4d-edge-pill__auto-badge"
          :class="{ 'is-inactive': !isArtifactSync }"
          :title="autoSyncBadgeTitle"
        >
          <SyncOutlined class="c4d-edge-chip__icon" />
          <span class="c4d-edge-chip__label">自动</span>
        </span>
        <a-tooltip v-if="!data?.editable && autoSyncLastRunDisplay" placement="top">
          <template #title>
            <div class="c4d-edge-auto-tip">
              <div class="c4d-edge-auto-tip__title">
                最近自动同步：{{ autoSyncLastRunDisplay.label }}
                <span v-if="autoSyncLastRunDisplay.attempts > 1">（第 {{ autoSyncLastRunDisplay.attempts }} 次）</span>
              </div>
              <div v-if="autoSyncLastRunDisplay.sourceNote" class="c4d-edge-auto-tip__meta">
                来源：{{ autoSyncLastRunDisplay.sourceNote }}
              </div>
              <div v-if="autoSyncLastRunDisplay.timeText" class="c4d-edge-auto-tip__meta">
                时间：{{ autoSyncLastRunDisplay.timeText }}
              </div>
              <div v-if="autoSyncLastRunDisplay.errorSummary" class="c4d-edge-auto-tip__err">
                {{ autoSyncLastRunDisplay.errorSummary }}
              </div>
            </div>
          </template>
          <span class="c4d-edge-pill__last-run" :class="`is-${autoSyncLastRunDisplay.tone}`">
            <span class="c4d-edge-pill__last-run-dot" />
            <span class="c4d-edge-chip__label">{{ autoSyncLastRunDisplay.label }}</span>
          </span>
        </a-tooltip>

        <!-- 实时对齐/待同步状态胶囊 -->
        <span v-if="hasPending && !data?.editable" class="c4d-edge-pill__metric is-pending">
          <span class="c4d-edge-chip__label">{{ data?.pendingCount }} 待同步</span>
        </span>
        <span v-else-if="hasAmbiguous && !data?.editable" class="c4d-edge-pill__metric is-warning">
          <ExclamationCircleFilled class="c4d-edge-chip__icon" />
          <span class="c4d-edge-chip__label">{{ data?.ambiguousCount }} 待绑定</span>
        </span>
        <span v-else-if="isAligned && !data?.editable" class="c4d-edge-pill__metric is-aligned">
          <CheckCircleFilled class="c4d-edge-chip__icon" />
          <span class="c4d-edge-chip__label">已对齐</span>
        </span>

        <!-- 运维态下存在待同步应用时的极速触发按钮 -->
        <button
          v-if="hasPending && !data?.editable && data?.toStageId"
          type="button"
          class="c4d-edge-pill__quick-sync"
          title="批量同步当前待更新应用"
          @click.stop="emit('quickPromote', id)"
        >
          <span class="c4d-edge-chip__label">同步</span>
        </button>

        <!-- 编辑态快捷微按钮：切换同步方式 / 自动同步开关 / 断开连线 -->
        <div v-if="data?.editable" class="c4d-edge-pill__edit-ops">
          <button
            type="button"
            class="edge-op-btn"
            :title="isArtifactSync ? '切换为「同 Commit 重新构建」' : '切换为「复用同份产物直推」'"
            @click.stop="emit('toggleSyncMode', id)"
          >
            <RetweetOutlined />
          </button>
          <button
            type="button"
            class="edge-op-btn is-auto-toggle"
            :class="{
              'is-auto-on': isAutoSyncEnabled,
              'is-auto-warn': isAutoSyncEnabled && !canEnableAutoSync,
              'is-auto-off': !isAutoSyncEnabled,
            }"
            :disabled="!canToggleAutoSync"
            :title="autoSyncButtonTitle"
            @click.stop="emit('toggleAutoSync', id)"
          >
            <SyncOutlined class="c4d-edge-chip__icon" />
            <span class="edge-op-btn__label c4d-edge-chip__label">自动</span>
          </button>
          <button
            type="button"
            class="edge-op-btn is-danger"
            title="断开该晋级连线"
            @click.stop="emit('removeEdge', id)"
          >
            <CloseOutlined />
          </button>
        </div>
      </div>
    </div>
  </EdgeLabelRenderer>
</template>
