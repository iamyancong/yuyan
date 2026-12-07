<script setup lang="ts">
/**
 * 禁用态提示：给被禁用的按钮/控件加 tooltip 说明原因。
 * antd 的 disabled 按钮不触发鼠标事件，tooltip 出不来，所以统一用外层 span 接住悬停。
 * reason 为空表示控件可用：不显示提示，也不拦截点击。
 */
defineOptions({ name: 'DisabledTip' });

withDefaults(
  defineProps<{
    /** 禁用原因；空串/undefined 表示控件可用 */
    reason?: string;
    placement?: 'top' | 'bottom' | 'left' | 'right' | 'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight';
    /** 外层是否撑满（表格单元格、菜单项里用） */
    block?: boolean;
  }>(),
  { reason: '', placement: 'top', block: false }
);
</script>

<template>
  <a-tooltip :title="reason || undefined" :placement="placement" :open="reason ? undefined : false">
    <span class="disabled-tip" :class="{ 'is-disabled': Boolean(reason), 'is-block': block }" :aria-disabled="reason ? 'true' : undefined">
      <slot />
    </span>
  </a-tooltip>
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
