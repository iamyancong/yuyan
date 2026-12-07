<script setup lang="ts">
import { computed, toRef } from 'vue';
import {
  CheckCircleFilled,
  ClockCircleOutlined,
  CloseCircleFilled,
  CloudSyncOutlined,
  LockOutlined,
  MinusCircleOutlined,
  ReloadOutlined,
  SyncOutlined,
} from '@ant-design/icons-vue';
import type { BatchPromotionPreviewItem } from '@/api/deployPipeline';
import { YButton } from '@yss-ui/components/lite';
import { YMonaco } from 'virtual:yss-heavy-components';
import { getLogText } from '../../../PublishConfirmModal/constant';
import { getPromotionSyncModeLabel } from '../../../../hooks/pipelineMatrixPolicy';
import { useBatchPromote } from './hooks/useBatchPromote';
import DisabledTip from '@/components/DisabledTip/index.vue';
import { NO_PERMISSION_REASON } from '@/utils/rolePermission';
import { firstDisabledReason } from '@/utils/disabledReason';

defineOptions({ name: 'BatchPromoteDrawer' });

const props = defineProps<{
  open: boolean;
  pipelineId: number | null;
  pipelineName: string;
  toStageId: number | null;
  toEnvLabel: string;
  sourceTargetIds: number[];
  userName: string;
  /** 只读账号原因：非空时只能预检，不能执行批量同步 */
  readonlyReason?: string;
  onCompleted?: () => Promise<void> | void;
}>();

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
}>();

const visible = computed({
  get: () => props.open,
  set: (v: boolean) => emit('update:open', v),
});

const {
  phase,
  previewLoading,
  previewItems,
  excludedIds,
  readyPreviewItems,
  starting,
  retrying,
  batch,
  batchCounts,
  activeLogItem,
  loadBatchPreview,
  selectLogItem,
  toggleItemIncluded,
  confirmStartBatch,
  retryFailedItems,
} = useBatchPromote({
  open: toRef(props, 'open'),
  pipelineId: toRef(props, 'pipelineId'),
  toStageId: toRef(props, 'toStageId'),
  sourceTargetIds: toRef(props, 'sourceTargetIds'),
  userName: toRef(props, 'userName'),
  onCompleted: props.onCompleted,
});

const activeLogText = computed(() => {
  const item = activeLogItem.value;
  if (!item) return '';
  if (!item.liveEvents?.length) {
    return item.error ? `[错误] ${item.error}` : `[信息] ${item.message || '等待输出日志…'}`;
  }
  return item.liveEvents.map((ev) => getLogText(ev, item.projectName)).join('\n');
});

const itemStatusColor = (status: string) => {
  if (status === 'success') return 'success';
  if (status === 'failed' || status === 'stopped') return 'error';
  if (status === 'running') return 'processing';
  return 'default';
};

const itemStatusLabel = (status: string, stage?: string) => {
  if (status === 'success') return '成功';
  if (status === 'failed') return '失败';
  if (status === 'stopped') return '已停止';
  if (status === 'running') return stage === 'waiting-deploy-lock' ? '等待同目录锁' : '同步中';
  return '排队中';
};

/** 预检条目可视状态：ready 可同步 / excluded 已剔除 / blocked 高危拦截 / failed 预检失败 / skipped 无需或无法执行 */
type PreviewItemState = 'ready' | 'excluded' | 'blocked' | 'failed' | 'skipped';
const getPreviewItemState = (item: BatchPromotionPreviewItem): PreviewItemState => {
  if (!item.ok) return 'failed';
  if (item.preview?.cleanupPreview?.riskLevel === 'block') return 'blocked';
  if (!item.preview?.canExecute) return 'skipped';
  return excludedIds.value.has(item.sourceTargetId) ? 'excluded' : 'ready';
};
const PREVIEW_STATE_META: Record<PreviewItemState, { color: string; text: string }> = {
  ready: { color: 'success', text: '可同步' },
  excluded: { color: 'default', text: '已剔除' },
  blocked: { color: 'error', text: '高危拦截' },
  failed: { color: 'error', text: '预检失败' },
  skipped: { color: 'warning', text: '不可执行' },
};

/** 预检阶段统计 */
const previewStats = computed(() => {
  const items = previewItems.value;
  const states = items.map(getPreviewItemState);
  return {
    ready: states.filter((s) => s === 'ready').length,
    risk: states.filter((s) => s === 'blocked' || s === 'failed' || s === 'skipped').length,
    autoCreate: items.filter((i) => i.preview?.willAutoCreateTarget).length,
  };
});

/** 批次整体进度（各项百分比均值） */
const batchPercent = computed(() => {
  const items = batch.value?.items || [];
  if (!items.length) return 0;
  return Math.round(items.reduce((sum, i) => sum + Number(i.percent || 0), 0) / items.length);
});

const canConfirmBatch = computed(
  () => !previewLoading.value && readyPreviewItems.value.length > 0 && !props.readonlyReason
);

/** 「确认批量同步」按钮禁用原因：无权限 > 预检生成中 > 没有可同步项 */
const confirmDisabledReason = computed(() =>
  firstDisabledReason([
    { when: Boolean(props.readonlyReason), reason: NO_PERMISSION_REASON },
    { when: previewLoading.value, reason: '正在生成预检，请稍候' },
    { when: readyPreviewItems.value.length === 0, reason: '没有可同步的应用，请先处理预检中的拦截或失败项' },
  ])
);
</script>

<template>
  <a-drawer
    v-model:open="visible"
    width="min(820px, calc(100vw - 48px))"
    class="batch-promote-drawer"
    :mask-closable="batch?.status !== 'running'"
    :destroy-on-close="false"
  >
    <template #title>
      <div class="batch-header">
        <h3 class="batch-header__title">批量同步至 {{ toEnvLabel }}</h3>
        <p class="batch-header__sub" :title="pipelineName">{{ pipelineName || '发布编排' }}</p>
      </div>
    </template>

    <div class="batch-promote" :class="`is-${phase}`">
      <a-alert v-if="readonlyReason" type="info" show-icon class="batch-compact-alert" :message="readonlyReason">
        <template #icon><LockOutlined /></template>
      </a-alert>

      <template v-if="phase === 'preview'">
        <div class="batch-summary">
          <div class="batch-summary__stats">
            <div class="batch-stat">
              <span class="batch-stat__label">已勾选</span>
              <strong class="batch-stat__value">{{ sourceTargetIds.length }}</strong>
            </div>
            <div class="batch-stat is-success">
              <span class="batch-stat__label">可同步</span>
              <strong class="batch-stat__value">{{ previewLoading ? '-' : previewStats.ready }}</strong>
            </div>
            <div class="batch-stat" :class="{ 'is-danger': previewStats.risk > 0 }">
              <span class="batch-stat__label">风险 / 失败</span>
              <strong class="batch-stat__value">{{ previewLoading ? '-' : previewStats.risk }}</strong>
            </div>
            <div class="batch-stat is-purple">
              <span class="batch-stat__label">首次自动托管</span>
              <strong class="batch-stat__value">{{ previewLoading ? '-' : previewStats.autoCreate }}</strong>
            </div>
          </div>
          <YButton type="text" size="small" class="batch-summary__action" :loading="previewLoading" @click="loadBatchPreview">
            <template #icon><ReloadOutlined /></template>刷新预检
          </YButton>
        </div>

        <div v-if="previewLoading" class="batch-item-list">
          <div v-for="n in Math.min(Math.max(sourceTargetIds.length, 2), 4)" :key="n" class="batch-item-card is-skeleton">
            <a-skeleton active :title="{ width: '36%' }" :paragraph="{ rows: 2, width: ['72%', '54%'] }" />
          </div>
        </div>

        <a-empty
          v-else-if="!previewItems.length"
          class="batch-empty"
          :description="sourceTargetIds.length ? '预检未返回任何条目，请刷新重试' : '请先在矩阵中勾选需要同步的应用'"
        />

        <div v-else class="batch-item-list">
          <div
            v-for="item in previewItems"
            :key="item.sourceTargetId"
            class="batch-item-card"
            :class="`is-${getPreviewItemState(item)}`"
          >
            <a-checkbox
              class="batch-item-card__check"
              :checked="getPreviewItemState(item) === 'ready'"
              :disabled="['failed', 'blocked', 'skipped'].includes(getPreviewItemState(item))"
              @change="(e: any) => toggleItemIncluded(item.sourceTargetId, Boolean(e.target.checked))"
            />
            <div class="batch-item-card__main">
              <div class="batch-item-card__head">
                <strong class="batch-item-card__name" :title="item.projectName">{{ item.projectName }}</strong>
                <a-tag v-if="item.preview" color="geekblue" :bordered="false">
                  {{ getPromotionSyncModeLabel(item.preview.effectiveSyncMode) }}
                </a-tag>
                <a-tag v-if="item.preview?.willAutoCreateTarget" color="purple" :bordered="false">首次自动托管</a-tag>
              </div>
              <div v-if="item.preview?.sourceVersion?.commitSha" class="batch-item-card__commit">
                <code class="batch-sha">{{ item.preview.sourceVersion.commitSha.slice(0, 8) }}</code>
                <a-tooltip :title="item.preview.sourceVersion.commitMessage" placement="topLeft">
                  <span class="batch-item-card__msg">{{ item.preview.sourceVersion.commitMessage || '（无提交说明）' }}</span>
                </a-tooltip>
              </div>
              <a-tooltip v-if="item.preview" :title="item.preview.derivedDeployRoot" placement="topLeft">
                <div class="batch-item-card__path">{{ item.preview.derivedDeployRoot }}</div>
              </a-tooltip>
              <div v-if="!item.ok" class="batch-item-card__err">{{ item.error }}</div>
              <div v-else-if="getPreviewItemState(item) === 'blocked'" class="batch-item-card__err">
                高危路径已拦截：{{ item.preview?.cleanupPreview?.riskReason }}
              </div>
              <div v-else-if="getPreviewItemState(item) === 'skipped'" class="batch-item-card__warn">
                {{ item.preview?.warnings?.[0] || '当前不满足同步条件' }}
              </div>
            </div>
            <a-tag class="batch-item-card__state" :color="PREVIEW_STATE_META[getPreviewItemState(item)].color" :bordered="false">
              {{ PREVIEW_STATE_META[getPreviewItemState(item)].text }}
            </a-tag>
          </div>
        </div>
      </template>

      <template v-else-if="batch">
        <div class="batch-summary is-running">
          <div class="batch-summary__progress">
            <div class="batch-summary__line">
              <a-tag
                :bordered="false"
                :color="batch.status === 'completed' ? 'success' : batch.status === 'running' ? 'processing' : 'error'"
              >
                {{ batch.status === 'running' ? '同步执行中' : batch.status === 'completed' ? '全部成功' : '部分/全部失败' }}
              </a-tag>
              <span>
                共 <strong>{{ batchCounts.total }}</strong> 项 · 成功 <strong class="c-success">{{ batchCounts.success }}</strong>
                · 执行/排队 <strong>{{ batchCounts.running }}</strong> · 失败 <strong class="c-error">{{ batchCounts.failed }}</strong>
              </span>
            </div>
            <a-progress
              :percent="batchPercent"
              size="small"
              :status="batch.status === 'running' ? 'active' : batchCounts.failed > 0 ? 'exception' : 'success'"
              class="batch-summary__bar"
            />
          </div>
        </div>

        <div class="batch-item-list is-compact">
          <div
            v-for="item in batch.items"
            :key="item.sourceTargetId"
            class="batch-item-card is-clickable"
            :class="{
              'is-selected': activeLogItem?.sourceTargetId === item.sourceTargetId,
              'is-failed': item.status === 'failed' || item.status === 'stopped',
            }"
            role="button"
            tabindex="0"
            @click="selectLogItem(item.sourceTargetId)"
            @keydown.enter="selectLogItem(item.sourceTargetId)"
          >
            <span class="batch-item-card__icon">
              <CheckCircleFilled v-if="item.status === 'success'" class="c-success" />
              <CloseCircleFilled v-else-if="item.status === 'failed'" class="c-error" />
              <MinusCircleOutlined v-else-if="item.status === 'stopped'" class="c-warning" />
              <SyncOutlined v-else-if="item.status === 'running'" spin class="c-primary" />
              <ClockCircleOutlined v-else class="c-muted" />
            </span>
            <div class="batch-item-card__main">
              <div class="batch-item-card__head">
                <strong class="batch-item-card__name" :title="item.projectName">{{ item.projectName }}</strong>
                <code v-if="item.sourceCommitSha" class="batch-sha">{{ item.sourceCommitSha.slice(0, 8) }}</code>
              </div>
              <a-tooltip :title="`${item.derivedDeployRoot}${item.message ? ` · ${item.message}` : ''}`" placement="topLeft">
                <div class="batch-item-card__path">{{ item.message || item.derivedDeployRoot }}</div>
              </a-tooltip>
              <div v-if="item.error" class="batch-item-card__err">{{ item.error }}</div>
            </div>
            <div class="batch-item-card__side">
              <a-tag :color="itemStatusColor(item.status)" :bordered="false">{{ itemStatusLabel(item.status, item.stage) }}</a-tag>
              <a-progress
                :percent="item.percent"
                size="small"
                :show-info="false"
                :status="item.status === 'failed' ? 'exception' : item.status === 'success' ? 'success' : 'active'"
                class="batch-item-card__bar"
              />
            </div>
          </div>
        </div>

        <div v-if="activeLogItem" class="batch-log-panel">
          <div class="batch-log-panel__head">
            <span class="batch-log-panel__title">实时日志 · {{ activeLogItem.projectName }}</span>
            <span class="batch-log-panel__path" :title="activeLogItem.derivedDeployRoot">{{ activeLogItem.derivedDeployRoot }}</span>
          </div>
          <YMonaco
            :model-value="activeLogText"
            language="plaintext"
            height="100%"
            :auto-scroll="true"
            :show-border="false"
            :toolbar-options="{ copy: true, fullscreen: true, download: true }"
            :options="{ readOnly: true, minimap: { enabled: false }, fontSize: 12, wordWrap: 'on' }"
          />
        </div>
      </template>
    </div>

    <template #footer>
      <div class="batch-footer">
        <span class="batch-footer__hint">
          {{ phase === 'preview' ? '单项失败不会阻断其余应用，同门户主/微应用按目录锁自动排队' : '点击上方任意应用可切换查看对应日志' }}
        </span>
        <div class="batch-footer__actions">
          <YButton @click="visible = false">{{ batch?.status === 'running' ? '收起后台执行' : '关闭' }}</YButton>
          <DisabledTip v-if="phase === 'preview'" :reason="confirmDisabledReason">
            <YButton
              type="primary"
              :loading="starting"
              :disabled="!canConfirmBatch"
              @click="confirmStartBatch"
            >
              <template #icon><CloudSyncOutlined /></template>
              确认批量同步 ({{ readyPreviewItems.length }} 项)
            </YButton>
          </DisabledTip>
          <DisabledTip
            v-else-if="batch && batch.status !== 'running' && batchCounts.failed > 0"
            :reason="readonlyReason ? NO_PERMISSION_REASON : ''"
          >
            <YButton
              type="primary"
              :loading="retrying"
              :disabled="Boolean(readonlyReason)"
              @click="retryFailedItems"
            >
              <template #icon><ReloadOutlined /></template>
              一键重试失败项 ({{ batchCounts.failed }})
            </YButton>
          </DisabledTip>
        </div>
      </div>
    </template>
  </a-drawer>
</template>

<style scoped lang="less">
@import './style.less';
</style>
