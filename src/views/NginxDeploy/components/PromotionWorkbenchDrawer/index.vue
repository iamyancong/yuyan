<script setup lang="ts">
import { computed } from 'vue';
import {
  ArrowRightOutlined,
  BranchesOutlined,
  ExportOutlined,
  FolderOpenOutlined,
  LockOutlined,
  ReloadOutlined,
  RocketOutlined,
  SafetyCertificateOutlined,
  StopOutlined,
  SyncOutlined,
} from '@ant-design/icons-vue';
import { YButton } from '@yss-ui/components/lite';
import { YMonaco } from 'virtual:yss-heavy-components';
import { openExternal } from '@/utils/open';
import type { DeployProgressEvent, DeployRecord } from '@/api/deploy';
import type { PromotionPreviewResult, PromotionSyncMode } from '@/api/deployPipeline';
import { getLogText } from '../PublishConfirmModal/constant';
import PipelineStageStepper, { type StepperStageItem } from '../PublishConfirmModal/components/PipelineStageStepper.vue';
import { getPromotionSyncModeLabel } from '../../hooks/pipelineMatrixPolicy';
import { formatDeployDateTime } from '../../constant';
import DisabledTip from '@/components/DisabledTip/index.vue';
import { NO_PERMISSION_REASON } from '@/utils/rolePermission';
import { firstDisabledReason } from '@/utils/disabledReason';

defineOptions({ name: 'PromotionWorkbenchDrawer' });

const props = defineProps<{
  open: boolean;
  previewLoading: boolean;
  previewError: string;
  preview: PromotionPreviewResult | null;
  selectedMode: PromotionSyncMode;
  forceInstallDependencies: boolean;
  cleanReplaceConfirmed: boolean;
  started: boolean;
  running: boolean;
  stopped: boolean;
  stopping: boolean;
  resultRecord: DeployRecord | null;
  progress: {
    percent: number;
    title: string;
    detail: string;
    stage: string;
    logs: DeployProgressEvent[];
    error: string;
  };
  /** 只读账号原因：非空时禁止执行同步，仅允许查看预检 */
  readonlyReason?: string;
}>();

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'update:selectedMode', value: PromotionSyncMode): void;
  (e: 'update:forceInstallDependencies', value: boolean): void;
  (e: 'update:cleanReplaceConfirmed', value: boolean): void;
  (e: 'reloadPreview'): void;
  (e: 'start'): void;
  (e: 'stop'): void;
  (e: 'viewRecords'): void;
}>();

const visible = computed({
  get: () => props.open,
  set: (v: boolean) => emit('update:open', v),
});

const stepperStages = computed<StepperStageItem[]>(() => {
  if (!props.preview) return [];
  const srcSha = props.preview.sourceVersion?.commitSha?.slice(0, 8) || '';
  const isDone = Boolean(props.started && !props.running && !props.stopped && !props.progress.error);
  return [
    {
      id: props.preview.fromStage.id,
      envLabel: props.preview.fromStage.envLabel,
      status: 'finish',
      subtext: srcSha ? `已发布 ${srcSha}` : '已发布',
    },
    {
      id: props.preview.toStage.id,
      envLabel: props.preview.toStage.envLabel,
      status: isDone ? 'finish' : 'process',
      spinning: Boolean(props.running),
      subtext: isDone ? '已同步' : props.running ? '同步中' : '待确认',
    },
  ];
});

const logText = computed(() =>
  props.progress.logs
    .map((item) => getLogText(item, props.preview?.sourceTarget.projectName))
    .join('\n')
);

const isSuccess = computed(() => Boolean(props.started && !props.running && !props.stopped && !props.progress.error));
const visitUrl = computed(() => String(props.preview?.downstreamTarget?.visitUrl || '').trim());
const hasVisitUrl = computed(() => /^https?:\/\//i.test(visitUrl.value));
const isBlockedRisk = computed(() => props.preview?.cleanupPreview?.riskLevel === 'block');
const canConfirmStart = computed(() =>
  Boolean(props.preview?.canExecute && !props.previewLoading && !isBlockedRisk.value && !props.running && !props.readonlyReason)
);

/** 「确认同步」按钮禁用原因（悬停提示）：无权限 > 高危拦截 > 预检未通过 > 预检生成中 */
const confirmDisabledReason = computed(() =>
  firstDisabledReason([
    { when: Boolean(props.readonlyReason), reason: NO_PERMISSION_REASON },
    { when: isBlockedRisk.value, reason: '高危路径已拦截，不能同步' },
    { when: Boolean(props.preview) && !props.preview?.canExecute, reason: '预检未通过，请先处理上方提示' },
    { when: props.previewLoading, reason: '正在生成预检，请稍候' },
  ])
);

/** 同步方式选项卡（带一句话说明，避免只看名称无法区分） */
const SYNC_MODE_OPTIONS: Array<{ value: PromotionSyncMode; desc: string }> = [
  { value: 'artifactSync', desc: '直接推送上游已发布的构建产物，秒级完成，两环境字节级一致' },
  { value: 'rebuildCommit', desc: '在下游按同一 Commit 重新拉代码构建，适合环境变量/构建参数有差异' },
];

const shortSha = (sha?: string | null) => String(sha || '').slice(0, 8);
const formatVersionMeta = (v?: { operator?: string; finishedAt?: string } | null) =>
  [v?.operator, v?.finishedAt ? formatDeployDateTime(v.finishedAt) : ''].filter(Boolean).join(' · ');

/** 目标托管状态文案与色彩 */
const managedState = computed(() => {
  const p = props.preview;
  if (!p) return { text: '', color: 'default' };
  if (p.willAutoCreateTarget) return { text: '首次同步 · 自动派生托管目标', color: 'purple' };
  if (p.downstreamTarget?.managedByPipelineId) return { text: '编排托管目标', color: 'geekblue' };
  return { text: '复用已有目标', color: 'default' };
});

/** 两环境是否已是同一版本 */
const isSameVersion = computed(() => {
  const a = props.preview?.sourceVersion?.commitSha;
  const b = props.preview?.downstreamVersion?.commitSha;
  return Boolean(a && b && a === b);
});

/** 下游目录安全检查摘要 */
const cleanupSummary = computed(() => {
  const c = props.preview?.cleanupPreview;
  if (!c) return null;
  if (c.directoryExists === false) return { color: 'blue', tag: '首次新建目录', desc: '下游目录尚不存在，将直接创建，不会清理任何文件' };
  if (c.riskLevel === 'block') return { color: 'red', tag: '高危路径已拦截', desc: c.riskReason || '目标路径命中高危规则，已禁止同步' };
  const desc = `本次将替换 ${c.willReplaceOrClean.length} 项，保护 ${c.protected.length} 项${c.isSharedRoot ? '（共享根目录，仅替换本应用产物）' : ''}`;
  return { color: c.riskLevel === 'warn' ? 'orange' : 'green', tag: c.riskLevel === 'warn' ? '需留意' : '安全', desc };
});
</script>

<template>
  <a-drawer
    v-model:open="visible"
    width="min(760px, calc(100vw - 48px))"
    class="promotion-workbench-drawer"
    :mask-closable="!running"
    :destroy-on-close="false"
  >
    <template #title>
      <div class="promotion-header">
        <div class="promotion-header__main">
          <h3 class="promotion-header__title" :title="preview?.sourceTarget.projectName || ''">
            <template v-if="preview">
              同步 <span class="promotion-header__project">{{ preview.sourceTarget.projectName }}</span> 至 {{ preview.toStage.envLabel }}
            </template>
            <template v-else>环境同步确认</template>
          </h3>
          <p class="promotion-header__sub">
            <template v-if="preview">
              <span>{{ preview.fromStage.envLabel }} · {{ preview.fromStage.serverName }}</span>
              <ArrowRightOutlined class="promotion-header__arrow" />
              <span>{{ preview.toStage.envLabel }} · {{ preview.toStage.serverName }}</span>
            </template>
            <template v-else>正在拉取编排预检信息</template>
          </p>
        </div>
        <a-tag
          v-if="started"
          class="promotion-header__status"
          :bordered="false"
          :color="running ? 'processing' : isSuccess ? 'success' : stopped ? 'warning' : 'error'"
        >
          {{ running ? `${progress.percent}% 同步中` : isSuccess ? '同步成功' : stopped ? '已停止' : '同步失败' }}
        </a-tag>
      </div>
    </template>

    <div class="promotion-workbench">
      <PipelineStageStepper
        v-if="preview"
        class="promotion-workbench__stepper"
        :pipeline-name="preview.pipelineName"
        :stages="stepperStages"
      />

      <a-alert
        v-if="readonlyReason"
        type="info"
        show-icon
        class="promotion-compact-alert"
        :message="readonlyReason"
      >
        <template #icon><LockOutlined /></template>
      </a-alert>

      <div v-if="previewLoading" class="promotion-section promotion-section--loading">
        <div class="promotion-loading-tip"><SyncOutlined spin />正在加载同步预检与下游目录清理预览…</div>
        <a-skeleton active :title="false" :paragraph="{ rows: 4 }" />
      </div>

      <a-alert
        v-else-if="previewError"
        type="error"
        show-icon
        message="同步预检加载失败"
        :description="previewError"
      >
        <template #action>
          <YButton size="small" @click="emit('reloadPreview')">重试</YButton>
        </template>
      </a-alert>

      <template v-else-if="preview">
        <!-- 版本对照：左上游 / 右下游 -->
        <section class="promotion-section">
          <div class="promotion-section__head">
            <span class="promotion-section__title">版本对照</span>
            <a-tag v-if="isSameVersion" color="green" :bordered="false">两环境已是同一版本</a-tag>
          </div>
          <div class="promotion-compare">
            <div class="promotion-version is-source">
              <div class="promotion-version__env">
                <span class="env-dot" />{{ preview.fromStage.envLabel }}<em>上游 · 已发布</em>
              </div>
              <template v-if="preview.sourceVersion?.commitSha">
                <div class="promotion-version__line">
                  <code class="promotion-sha">{{ shortSha(preview.sourceVersion.commitSha) }}</code>
                  <span class="promotion-branch"><BranchesOutlined />{{ preview.sourceVersion.branch || '-' }}</span>
                </div>
                <a-tooltip :title="preview.sourceVersion.commitMessage" placement="topLeft">
                  <p class="promotion-version__msg">{{ preview.sourceVersion.commitMessage || '（无提交说明）' }}</p>
                </a-tooltip>
                <div class="promotion-version__meta">{{ formatVersionMeta(preview.sourceVersion) }}</div>
              </template>
              <div v-else class="promotion-version__empty">上游尚未发布，无法同步</div>
            </div>

            <div class="promotion-compare__arrow"><ArrowRightOutlined /></div>

            <div class="promotion-version is-target">
              <div class="promotion-version__env">
                <span class="env-dot" />{{ preview.toStage.envLabel }}<em>{{ started ? '下游 · 同步前版本' : '下游 · 当前线上' }}</em>
              </div>
              <template v-if="preview.downstreamVersion?.commitSha">
                <div class="promotion-version__line">
                  <code class="promotion-sha">{{ shortSha(preview.downstreamVersion.commitSha) }}</code>
                  <span class="promotion-branch"><BranchesOutlined />{{ preview.downstreamVersion.branch || '-' }}</span>
                </div>
                <a-tooltip :title="preview.downstreamVersion.commitMessage" placement="topLeft">
                  <p class="promotion-version__msg">{{ preview.downstreamVersion.commitMessage || '（无提交说明）' }}</p>
                </a-tooltip>
                <div class="promotion-version__meta">{{ formatVersionMeta(preview.downstreamVersion) }}</div>
              </template>
              <div v-else class="promotion-version__empty">
                {{ preview.willAutoCreateTarget ? '尚未部署，本次将首次创建' : '暂无成功发布记录' }}
              </div>
            </div>
          </div>

          <dl class="promotion-kv">
            <div class="promotion-kv__row">
              <dt><FolderOpenOutlined />下游部署路径</dt>
              <dd>
                <a-typography-text
                  class="promotion-path"
                  :content="preview.derivedDeployRoot"
                  :ellipsis="{ tooltip: preview.derivedDeployRoot }"
                  :copyable="{ tooltips: ['复制路径', '已复制'] }"
                />
              </dd>
            </div>
            <div class="promotion-kv__row">
              <dt><SafetyCertificateOutlined />目标托管</dt>
              <dd><a-tag :color="managedState.color" :bordered="false">{{ managedState.text }}</a-tag></dd>
            </div>
          </dl>
        </section>

        <!-- 同步方式 -->
        <section v-if="!started" class="promotion-section">
          <div class="promotion-section__head">
            <span class="promotion-section__title">同步方式</span>
            <YButton type="text" size="small" class="promotion-section__action" @click="emit('reloadPreview')">
              <template #icon><ReloadOutlined /></template>刷新预检
            </YButton>
          </div>
          <div class="promotion-mode-options" role="radiogroup">
            <button
              v-for="opt in SYNC_MODE_OPTIONS"
              :key="opt.value"
              type="button"
              role="radio"
              :aria-checked="selectedMode === opt.value"
              class="promotion-mode-option"
              :class="{ 'is-active': selectedMode === opt.value }"
              @click="emit('update:selectedMode', opt.value)"
            >
              <span class="promotion-mode-option__radio" />
              <span class="promotion-mode-option__body">
                <strong>{{ getPromotionSyncModeLabel(opt.value) }}</strong>
                <span>{{ opt.desc }}</span>
              </span>
            </button>
          </div>
        </section>

        <a-alert
          v-for="(warn, idx) in preview.warnings"
          :key="idx"
          type="info"
          show-icon
          class="promotion-compact-alert"
          :message="warn"
        />

        <!-- 下游目录安全检查 -->
        <a-alert
          v-if="preview.cleanupPreviewError"
          type="warning"
          show-icon
          class="promotion-compact-alert"
          message="下游目录清理预览探测失败，仍可同步或重试探测"
          :description="preview.cleanupPreviewError"
        >
          <template #action>
            <YButton size="small" @click="emit('reloadPreview')">重试探测</YButton>
          </template>
        </a-alert>

        <section v-else-if="!started && cleanupSummary" class="promotion-section promotion-cleanup" :class="`is-${cleanupSummary.color}`">
          <div class="promotion-section__head">
            <span class="promotion-section__title">下游目录安全检查</span>
            <a-tag :color="cleanupSummary.color" :bordered="false">{{ cleanupSummary.tag }}</a-tag>
          </div>
          <p class="promotion-cleanup__desc">{{ cleanupSummary.desc }}</p>
          <a-checkbox
            v-if="preview.cleanupPreview?.isSharedRoot && !preview.cleanupPreview.matchesConfirmed && preview.sourceTarget.uploadStrategy === 'cleanReplace'"
            :checked="cleanReplaceConfirmed"
            @change="(e: any) => emit('update:cleanReplaceConfirmed', e.target.checked)"
          >
            我已核对共享根目录清理范围并确认同步替换
          </a-checkbox>
        </section>

        <div v-if="started" class="promotion-log-box">
          <div class="promotion-log-box__head">
            <span class="promotion-log-box__title">{{ progress.title || '同步执行日志' }}</span>
            <a-progress
              :percent="progress.percent"
              size="small"
              :status="progress.error ? 'exception' : isSuccess ? 'success' : running ? 'active' : 'normal'"
              class="promotion-log-box__progress"
            />
          </div>
          <YMonaco
            :model-value="logText"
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
      <div class="promotion-footer">
        <div class="promotion-footer__left">
          <a-checkbox
            v-if="!running && selectedMode === 'rebuildCommit'"
            :checked="forceInstallDependencies"
            @change="(e: any) => emit('update:forceInstallDependencies', e.target.checked)"
          >
            重新安装依赖
          </a-checkbox>
          <span v-else-if="!started && preview" class="promotion-footer__hint">
            {{ getPromotionSyncModeLabel(selectedMode) }} · {{ preview.fromStage.envLabel }} → {{ preview.toStage.envLabel }}
          </span>
        </div>
        <div class="promotion-footer__actions">
          <YButton @click="visible = false">{{ running ? '收起' : '关闭' }}</YButton>
          <YButton v-if="running" danger :loading="stopping" @click="emit('stop')">
            <template #icon><StopOutlined /></template>停止同步
          </YButton>
          <template v-else-if="isSuccess">
            <YButton @click="emit('viewRecords')">查看发布历史</YButton>
            <DisabledTip :reason="readonlyReason ? NO_PERMISSION_REASON : ''">
              <YButton :disabled="Boolean(readonlyReason)" @click="emit('start')">
                <template #icon><SyncOutlined /></template>再次同步
              </YButton>
            </DisabledTip>
            <YButton v-if="hasVisitUrl" type="primary" @click="openExternal(visitUrl)">
              <template #icon><ExportOutlined /></template>打开站点
            </YButton>
          </template>
          <DisabledTip v-else :reason="confirmDisabledReason">
            <YButton
              type="primary"
              :disabled="!canConfirmStart"
              @click="emit('start')"
            >
              <template #icon><RocketOutlined /></template>
              {{ started ? '重试同步' : `确认同步到 ${preview?.toStage.envLabel || '下游'}` }}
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
