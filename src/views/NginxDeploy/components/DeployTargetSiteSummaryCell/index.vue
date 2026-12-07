<script setup lang="ts">
import { computed } from 'vue';
import { ExclamationCircleOutlined, ExportOutlined } from '@ant-design/icons-vue';
import type { DeployTarget } from '@/api/deploy';
import { openExternal } from '@/utils/open';
import { vFastTip } from '@/utils/fastTooltip';
import { getSiteReadinessStatus, type TargetSiteMeta } from './constant';

defineOptions({ name: 'DeployTargetSiteSummaryCell' });

/**
 * 部署目标站点摘要属性
 */
interface DeployTargetSiteSummaryCellProps {
  /** 目标对象 */
  target?: DeployTarget | null;
  /** 可选由父表格批量预计算的站点摘要，避免重复 URL/正则计算 */
  siteMeta?: TargetSiteMeta | null;
  /** 预计算路由提示文本 */
  routeTip?: string;
  /** 预计算实例胶囊提示文本 */
  instancePillTip?: string;
}

const props = defineProps<DeployTargetSiteSummaryCellProps>();

const emit = defineEmits<{
  /** 触发去绑定实例动作 */
  (e: 'bindInstance', target: DeployTarget): void;
}>();

/** 计算站点摘要元信息 */
const meta = computed(() => props.siteMeta ?? getSiteReadinessStatus(props.target));

/** 路由提示文案 */
const resolvedRouteTip = computed(() => {
  if (props.routeTip !== undefined) return props.routeTip;
  if (meta.value.showSiteConfig) return `${meta.value.domainText} → ${meta.value.destinationText}`;
  if (meta.value.showDeploymentPath) return meta.value.destinationText;
  return '';
});

/** 实例胶囊提示文案 */
const resolvedInstancePillTip = computed(() => {
  if (props.instancePillTip !== undefined) return props.instancePillTip;
  if (!meta.value.instanceName) return '';
  return `关联实例：${meta.value.instanceName} (${meta.value.instanceTypeLabel || '默认'})${meta.value.listenPort ? ` · 端口 :${meta.value.listenPort}` : ''}`;
});

/** 点击访问地址 */
const handleOpenVisit = () => {
  if (meta.value.visitUrl) {
    openExternal(meta.value.visitUrl);
  }
};

/** 点击去绑定 */
const handleBindClick = () => {
  if (props.target) {
    emit('bindInstance', props.target);
  }
};
</script>

<template>
  <div class="deploy-target-site-summary">
    <!-- 主行：域名 → 目录:端口 路由映射 -->
    <div
      v-if="meta.showSiteConfig"
      v-fast-tip="resolvedRouteTip"
      class="deploy-target-site-summary__route"
    >
      <span :class="['route-domain', { 'is-fallback': meta.domainText === '未填域名' }]">
        {{ meta.domainText }}
      </span>
      <span class="route-arrow">→</span>
      <span class="route-dest">{{ meta.destinationText }}</span>
    </div>

    <!-- 微应用没有门户域名时仍展示实际部署路径，但不显示虚假的域名状态。 -->
    <div
      v-else-if="meta.showDeploymentPath"
      v-fast-tip="resolvedRouteTip"
      class="deploy-target-site-summary__route deploy-target-site-summary__route--path-only"
    >
      <span class="route-path-label">部署路径</span>
      <span class="route-arrow">→</span>
      <span class="route-dest">{{ meta.destinationText }}</span>
    </div>

    <!-- 副行：状态微标、去绑定动作、实例胶囊 -->
    <div class="deploy-target-site-summary__meta">
      <a-tag
        v-if="meta.status !== 'accessible' && (meta.showSiteConfig || meta.status === 'unlinked')"
        :color="meta.statusColor"
        :class="['status-badge', `status-${meta.status}`]"
        @click.stop="meta.isAccessible ? handleOpenVisit() : undefined"
      >
        {{ meta.statusLabel }}
        <ExportOutlined v-if="meta.isAccessible" />
      </a-tag>

      <!-- 未关联实例时展示便捷动作链接 -->
      <a
        v-if="meta.status === 'unlinked'"
        class="bind-action-btn"
        @click.stop.prevent="handleBindClick"
      >
        [去绑定]
      </a>

      <!-- 关联实例信息胶囊 -->
      <span
        v-if="meta.instanceName"
        v-fast-tip="resolvedInstancePillTip"
        class="instance-pill"
      >
        {{ meta.instanceTypeLabel ? `[${meta.instanceTypeLabel}] ` : '' }}{{ meta.instanceName }}{{ meta.listenPort ? ` :${meta.listenPort}` : '' }}
      </span>

      <!-- 访问地址端口与监听端口对不上时的轻量标记：端口展示仍以监听端口为准 -->
      <span
        v-if="meta.portMismatchHint"
        v-fast-tip="meta.portMismatchHint"
        class="port-mismatch-mark"
        role="img"
        :aria-label="meta.portMismatchHint"
      >
        <ExclamationCircleOutlined />
        端口不一致
      </span>
    </div>
  </div>
</template>

<style scoped lang="less">
@import './style.less';
</style>
