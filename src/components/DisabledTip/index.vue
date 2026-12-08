<script setup lang="ts">
import { computed } from 'vue';
import { vFastTip, type FastTipPlacement } from '@/utils/fastTooltip';

/**
 * 禁用态提示：给被禁用的按钮/控件加 tooltip 说明原因。
 * antd 的 disabled 按钮不触发鼠标事件，tooltip 出不来，所以统一用外层 span 接住悬停。
 * reason 为空表示控件可用：直接透传 slot，不创建任何包装节点与 Tooltip 实例。
 */
defineOptions({ name: 'DisabledTip' });

const props = withDefaults(
  defineProps<{
    /** 禁用原因；空串/undefined 表示控件可用 */
    reason?: string;
    placement?: 'top' | 'bottom' | 'left' | 'right' | 'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight';
    /** 外层是否撑满（表格单元格、菜单项里用） */
    block?: boolean;
  }>(),
  { reason: '', placement: 'top', block: false }
);

/** 归一化方向，兼容 AntDV 全量 placement 枚举 */
const normalizedPlacement = computed<FastTipPlacement>(() => {
  if (props.placement === 'topLeft' || props.placement === 'bottom' || props.placement === 'left' || props.placement === 'right') {
    return props.placement;
  }
  if (props.placement === 'bottomLeft' || props.placement === 'bottomRight') {
    return 'bottom';
  }
  return 'top';
});

const tipPayload = computed(() => (props.reason ? { title: props.reason, placement: normalizedPlacement.value } : undefined));
</script>

<template>
  <span
    v-if="reason"
    v-fast-tip="tipPayload"
    class="disabled-tip is-disabled"
    :class="{ 'is-block': block }"
    aria-disabled="true"
    :aria-label="reason"
    tabindex="0"
  >
    <slot />
  </span>
  <slot v-else />
</template>

<style lang="less">
.disabled-tip {
  display: inline-flex;
  align-items: center;
  gap: 8px;

  &.is-block {
    display: flex;
    width: 100%;
  }

  &.is-disabled {
    cursor: not-allowed;

    > * {
      pointer-events: none;
    }
  }
}
</style>
