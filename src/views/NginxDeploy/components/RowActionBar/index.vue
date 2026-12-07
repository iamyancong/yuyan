<script setup lang="ts">
import { computed, shallowReactive, toRaw } from 'vue';
import { Modal } from 'ant-design-vue';
import { LoadingOutlined, MoreOutlined } from '@ant-design/icons-vue';
import DisabledTip from '@/components/DisabledTip/index.vue';
import { vFastTip } from '@/utils/fastTooltip';
import { isRowActionBusy, resolveRowActionLayout, resolveRowActionToken, type RowActionButton } from './rowActionLayout';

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

/** 预计算后的单个操作按钮视图模型 */
interface ResolvedActionItem {
  btn: RowActionButton;
  reason: string;
  busy: boolean;
  disabled: boolean;
}

const props = withDefaults(defineProps<RowActionBarProps>(), { maxIcons: 2, maxLinks: 2, labelOf: undefined });

const layout = computed(() => resolveRowActionLayout(props.buttons, props.scope, { maxIcons: props.maxIcons, maxLinks: props.maxLinks }));

/** 按「按钮 key -> 触发该操作的行标识」记录执行态，防止行节点复用时 loading 串行 */
const busyRowByKey = shallowReactive<Record<string, unknown>>({});

const rowToken = computed(() => {
  const row = props.scope?.row;
  const rawRow = row && typeof row === 'object' ? toRaw(row) : row;
  return resolveRowActionToken({ row: rawRow });
});

/** 将单个按钮一次性解析为视图项，避免模板内对同一按钮重复求值 disabledReasonFn / disabledFn */
const toActionItem = (btn: RowActionButton): ResolvedActionItem => {
  const reason = btn.disabledReasonFn?.(props.scope) || '';
  const busy = isRowActionBusy(busyRowByKey, btn.key, rowToken.value);
  const disabled = Boolean(reason) || Boolean(btn.disabledFn?.(props.scope)) || busy;
  return { btn, reason, busy, disabled };
};

const primaryItem = computed<ResolvedActionItem | null>(() => (layout.value.primary ? toActionItem(layout.value.primary) : null));
const linkItems = computed<ResolvedActionItem[]>(() => layout.value.links.map(toActionItem));
const iconItems = computed<ResolvedActionItem[]>(() => layout.value.icons.map(toActionItem));
const safeMenuItems = computed<ResolvedActionItem[]>(() => layout.value.menu.filter((btn) => !btn.danger).map(toActionItem));
const dangerMenuItems = computed<ResolvedActionItem[]>(() => layout.value.menu.filter((btn) => btn.danger).map(toActionItem));

async function run(btn: RowActionButton) {
  const token = rowToken.value;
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
function trigger(item: ResolvedActionItem) {
  if (item.disabled) return;
  const { btn } = item;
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
  const item = safeMenuItems.value.find((entry) => entry.btn.key === key) || dangerMenuItems.value.find((entry) => entry.btn.key === key);
  if (item) trigger(item);
}
</script>

<template>
  <div class="row-action-bar" @click.stop>
    <DisabledTip v-if="primaryItem" :reason="primaryItem.reason">
      <button
        type="button"
        class="row-action-bar__primary"
        :class="{ 'is-busy': primaryItem.busy }"
        :disabled="primaryItem.disabled"
        @click="trigger(primaryItem)"
      >
        <LoadingOutlined v-if="primaryItem.busy" spin />
        {{ primaryItem.btn.text }}
      </button>
    </DisabledTip>
    <template v-for="item in linkItems" :key="item.btn.key">
      <DisabledTip :reason="item.reason">
        <button
          type="button"
          class="row-action-bar__link"
          :class="{ 'is-busy': item.busy }"
          :disabled="item.disabled"
          @click="trigger(item)"
        >
          <LoadingOutlined v-if="item.busy" spin />
          {{ item.btn.text }}
        </button>
      </DisabledTip>
    </template>
    <template v-for="item in iconItems" :key="item.btn.key">
      <DisabledTip v-if="item.reason" :reason="item.reason">
        <button type="button" class="row-action-bar__icon" :aria-label="item.btn.text" disabled>
          <component :is="item.btn.icon" />
        </button>
      </DisabledTip>
      <button
        v-else
        v-fast-tip="item.btn.text"
        type="button"
        class="row-action-bar__icon"
        :class="{ 'is-danger': item.btn.danger, 'is-busy': item.busy }"
        :aria-label="item.btn.text"
        :disabled="item.disabled"
        @click="trigger(item)"
      >
        <LoadingOutlined v-if="item.busy" spin />
        <component :is="item.btn.icon" v-else />
      </button>
    </template>
    <a-dropdown v-if="layout.menu.length" :trigger="['click']" placement="bottomRight" overlay-class-name="row-action-bar__overlay">
      <button type="button" class="row-action-bar__icon" aria-label="更多操作">
        <MoreOutlined />
      </button>
      <template #overlay>
        <a-menu class="row-action-bar__menu" @click="onMenuClick">
          <a-menu-item
            v-for="item in safeMenuItems"
            :key="item.btn.key"
            :disabled="item.disabled"
          >
            <DisabledTip :reason="item.reason" placement="left" block>
              <LoadingOutlined v-if="item.busy" spin />
              <component :is="item.btn.icon" v-else-if="item.btn.icon" />
              <span>{{ item.btn.text }}</span>
            </DisabledTip>
          </a-menu-item>
          <a-menu-divider v-if="safeMenuItems.length && dangerMenuItems.length" />
          <a-menu-item
            v-for="item in dangerMenuItems"
            :key="item.btn.key"
            danger
            :disabled="item.disabled"
            class="row-action-bar__menu-danger"
          >
            <DisabledTip :reason="item.reason" placement="left" block>
              <LoadingOutlined v-if="item.busy" spin />
              <component :is="item.btn.icon" v-else-if="item.btn.icon" />
              <span>{{ item.btn.text }}</span>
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
