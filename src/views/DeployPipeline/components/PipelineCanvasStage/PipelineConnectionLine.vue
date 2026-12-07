<script setup lang="ts">
import { computed } from 'vue';
import { getBezierPath, type Position } from '@xyflow/vue';

defineOptions({ name: 'PipelineConnectionLine' });

const props = defineProps<{
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  fromPosition: Position;
  toPosition: Position;
  connectionStatus?: 'valid' | 'invalid' | null;
}>();

const linePath = computed(() => {
  const [path] = getBezierPath({
    sourceX: props.fromX,
    sourceY: props.fromY,
    sourcePosition: props.fromPosition,
    targetX: props.toX,
    targetY: props.toY,
    targetPosition: props.toPosition,
    curvature: 0.35,
  });
  return path;
});

const isValidSnap = computed(() => props.connectionStatus === 'valid');
const isInvalidSnap = computed(() => props.connectionStatus === 'invalid');
</script>

<template>
  <g
    class="c4d-connection-line"
    :class="{ 'is-valid': isValidSnap, 'is-invalid': isInvalidSnap }"
  >
    <defs>
      <linearGradient id="yuyan-live-connect-grad" gradientUnits="userSpaceOnUse" :x1="fromX" :y1="fromY" :x2="toX" :y2="toY">
        <stop offset="0%" class="live-stop-start" />
        <stop offset="100%" class="live-stop-end" />
      </linearGradient>
    </defs>

    <!-- 外层柔光激光晕 -->
    <path :d="linePath" fill="none" stroke="url(#yuyan-live-connect-grad)" class="c4d-connection-line__glow" />

    <!-- 中层流光高速虚线 -->
    <path :d="linePath" fill="none" stroke="url(#yuyan-live-connect-grad)" class="c4d-connection-line__beam" />

    <!-- 起点宝石光环 -->
    <circle :cx="fromX" :cy="fromY" r="5" class="c4d-connection-line__origin" />

    <!-- 终点吸附能量环 -->
    <g :transform="`translate(${toX}, ${toY})`">
      <circle r="11" class="c4d-connection-line__target-ring" />
      <circle r="4.5" class="c4d-connection-line__target-core" />
    </g>
  </g>
</template>
