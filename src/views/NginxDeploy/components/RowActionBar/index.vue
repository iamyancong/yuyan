<script setup lang="ts">
import { computed, shallowReactive, toRaw } from 'vue';
import { Modal } from 'ant-design-vue';
import { LoadingOutlined, MoreOutlined } from '@ant-design/icons-vue';
import DisabledTip from '@/components/DisabledTip/index.vue';
import { resolveRowActionLayout, resolveRowActionToken, type RowActionButton } from './rowActionLayout';

defineOptions({ name: 'RowActionBar' });

interface RowActionBarProps {
  buttons: RowActionButton[];
  /** 与 YTable 一致：{ row } */
  scope: { row: any };
  /** 最多直接展示的图标按钮个数，其余进「更多」 */
  maxIcons?: number;
  /** 最多直接展示的文字链接个数（link 形态），其余进「更多」 */
  maxLinks?: number;
  /** 二次确认弹窗里展示的对象名，默认取 row.projectName */
  labelOf?: (scope: { row: any }) => string;
}

const props = withDefaults(defineProps<RowActionBarProps>(), { maxIcons: 2, maxLinks: 2, labelOf: undefined });

const layout = computed(() => resolveRowActionLayout(props.buttons, props.scope, { maxIcons: props.maxIcons, maxLinks: props.maxLinks }));
/** 按「按钮 key -> 触发该操作的行标识」记录执行态，防止行节点复用时 loading 串行 */
const busyRowByKey = shallowReactive<Record<string, unknown>>({});

function currentRowToken(): unknown {
  const row = props.scope?.row;
  const rawRow = row && typeof row === 'object' ? toRaw(row) : row;
  return resolveRowActionToken({ row: rawRow });
}

function isBusy(btn: RowActionButton): boolean {
  return Object.prototype.hasOwnProperty.call(busyRowByKey, btn.key) && busyRowByKey[btn.key] === currentRowToken();
}

/** 禁用原因（给 tooltip 用）：来自 disabledReasonFn；仅 disabledFn 命中时没有文案。 */
function reasonOf(btn: RowActionButton): string {
  return btn.disabledReasonFn?.(props.scope) || '';
}

function isDisabled(btn: RowActionButton): boolean {
  return Boolean(reasonOf(btn)) || Boolean(btn.disabledFn?.(props.scope)) || isBusy(btn);
}

/** tooltip 只展示业务禁用原因；执行中（busy）不提示。 */
function tipOf(btn: RowActionButton): string {
  return reasonOf(btn);
}

async function run(btn: RowActionButton) {
  const token = currentRowToken();
  busyRowByKey[btn.key] = token;
  try {
    await btn.clickFn?.(props.scope, btn, { close: () => undefined, hideLoading: () => undefined });
  } finally {
    if (busyRowByKey[btn.key] === token) {
      delete busyRowByKey[btn.key];
    }
  }
}

/** 触发操作：需要确认的先弹确认框（危险操作为红色确认键），确认键自带 loading */
function trigger(btn: RowActionButton) {
  if (isDisabled(btn)) return;
  if (!btn.isConfirm) {
    void run(btn);
    return;
  }
  const label = props.labelOf?.(props.scope) ?? props.scope.row?.projectName;
  const content = btn.confirmProps?.content || (label ? `对象：${label}` : undefined);
  Modal.confirm({
    title: btn.confirmProps?.title || `确认${btn.text}？`,
    content,
    okText: btn.confirmProps?.okText || '确认',
    cancelText: btn.confirmProps?.cancelText || '取消',
    okType: 'primary',
    okButtonProps: btn.danger ? { danger: true } : undefined,
    centered: true,
    maskClosable: false,
    onOk: () => run(btn),
  });
}

function onMenuClick({ key }: { key: string | number }) {
  const btn = layout.value.menu.find((item) => item.key === key);
  if (btn) trigger(btn);
}

const safeMenu = computed(() => layout.value.menu.filter((btn) => !btn.danger));
const dangerMenu = computed(() => layout.value.menu.filter((btn) => btn.danger));
</script>

<template>
  <div class="row-action-bar" @click.stop>
    <DisabledTip v-if="layout.primary" :reason="tipOf(layout.primary)">
      <button
        type="button"
        class="row-action-bar__primary"
        :disabled="isDisabled(layout.primary)"
        @click="trigger(layout.primary)"
      >
        <LoadingOutlined v-if="isBusy(layout.primary)" spin />
        {{ layout.primary.text }}
      </button>
    </DisabledTip>
    <template v-for="btn in layout.links" :key="btn.key">
      <DisabledTip :reason="tipOf(btn)">
        <button type="button" class="row-action-bar__link" :disabled="isDisabled(btn)" @click="trigger(btn)">
          <LoadingOutlined v-if="isBusy(btn)" spin />
          {{ btn.text }}
        </button>
      </DisabledTip>
    </template>
    <template v-for="btn in layout.icons" :key="btn.key">
      <DisabledTip v-if="tipOf(btn)" :reason="tipOf(btn)">
        <button type="button" class="row-action-bar__icon" :aria-label="btn.text" disabled>
          <component :is="btn.icon" />
        </button>
      </DisabledTip>
      <a-tooltip v-else :title="btn.text" placement="top">
        <button
          type="button"
          class="row-action-bar__icon"
          :class="{ 'is-danger': btn.danger }"
          :aria-label="btn.text"
          :disabled="isDisabled(btn)"
          @click="trigger(btn)"
        >
          <LoadingOutlined v-if="isBusy(btn)" spin />
          <component :is="btn.icon" v-else />
        </button>
      </a-tooltip>
    </template>
    <a-dropdown v-if="layout.menu.length" :trigger="['click']" placement="bottomRight" overlay-class-name="row-action-bar__overlay">
      <button type="button" class="row-action-bar__icon" aria-label="更多操作">
        <MoreOutlined />
      </button>
      <template #overlay>
        <a-menu class="row-action-bar__menu" @click="onMenuClick">
          <a-menu-item
            v-for="btn in safeMenu"
            :key="btn.key"
            :disabled="isDisabled(btn)"
          >
            <DisabledTip :reason="tipOf(btn)" placement="left" block>
              <component :is="btn.icon" v-if="btn.icon" />
              <span>{{ btn.text }}</span>
            </DisabledTip>
          </a-menu-item>
          <a-menu-divider v-if="safeMenu.length && dangerMenu.length" />
          <a-menu-item
            v-for="btn in dangerMenu"
            :key="btn.key"
            danger
            :disabled="isDisabled(btn)"
            class="row-action-bar__menu-danger"
          >
            <DisabledTip :reason="tipOf(btn)" placement="left" block>
              <component :is="btn.icon" v-if="btn.icon" />
              <span>{{ btn.text }}</span>
            </DisabledTip>
          </a-menu-item>
        </a-menu>
      </template>
    </a-dropdown>
  </div>
</template>

<style lang="less">
@import './style.less';
</style>
