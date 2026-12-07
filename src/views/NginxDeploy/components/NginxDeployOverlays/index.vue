<script setup lang="ts">
import { computed, ref, unref, watch } from 'vue';
import { defineResilientAsyncComponent } from '@/utils/resilientAsyncComponent';
import { YButton } from '@yss-ui/components/lite';
import { openExternal } from '@/utils/open';
import message from 'ant-design-vue/es/message';
import type { DeployServer, DeployTargetPayload } from '@/api/deploy';
import type { FormilyRef } from '../../types';
import type { SshFailureAction, SshFailureInfo } from '../../sshFailureGuide';
import SshFailureGuideCard from '../SshFailureGuideCard/index.vue';

defineOptions({ name: 'NginxDeployOverlays' });

/** 部署中心弹窗容器属性 */
interface NginxDeployOverlaysProps {
  /** 是否在隐藏态静默预热部署目标编辑弹窗（消除 App WKWebView 刷新后首次点击卡顿） */
  prewarmTargetModal?: boolean;
  lifecycleState?: Record<string, any>;
  serverState: Record<string, any>;
  targetState: Record<string, any>;
  recordState: Record<string, any>;
  progressState: Record<string, any>;
  openApiState: Record<string, any>;
  pipelineState?: Record<string, any>;
  promotionState?: Record<string, any>;
}

const props = defineProps<NginxDeployOverlaysProps>();

/** 各业务弹层完全按需异步加载，阻断首开大包与 Monaco 等重型依赖 */
const ProgressPanel = defineResilientAsyncComponent(() => import('../ProgressPanel/index.vue'));
const PublishConfirmModal = defineResilientAsyncComponent(() => import('../PublishConfirmModal/index.vue'));
const RollbackConfirmModal = defineResilientAsyncComponent(() => import('../RollbackConfirmModal/index.vue'));
const NginxConfigDrawer = defineResilientAsyncComponent(() => import('../NginxConfigDrawer/index.vue'));
const RecordLogDrawer = defineResilientAsyncComponent(() => import('../RecordLogDrawer/index.vue'));
const DeployTargetConfigModal = defineResilientAsyncComponent(() => import('../DeployTargetConfigModal/index.vue'));
const ServerDeployOverlays = defineResilientAsyncComponent(() => import('../ServerDeployOverlays/index.vue'));
const BackendDeployOverlays = defineResilientAsyncComponent(() => import('../BackendDeployOverlays/index.vue'));
const BackendServiceProgressModal = defineResilientAsyncComponent(() => import('../BackendServiceProgressModal/index.vue'));
const NginxConflictDiffModal = defineResilientAsyncComponent(() => import('../NginxConflictDiffModal/index.vue'));
const CentralBackupDrawer = defineResilientAsyncComponent(() => import('../CentralBackupDrawer/index.vue'));
const PromotionWorkbenchDrawer = defineResilientAsyncComponent(() => import('../PromotionWorkbenchDrawer/index.vue'));
const BatchPromoteDrawer = defineResilientAsyncComponent(() => import('../DeployPipelineTab/components/BatchPromoteDrawer/index.vue'));

/** 首次激活保活状态，未激活前零下载零挂载，关闭后保持保活避免重新渲染 */
const serverOverlaysEverOpened = ref(false);
const targetModalEverOpened = ref(false);
const publishConfirmEverOpened = ref(false);
const rollbackConfirmEverOpened = ref(false);
const rollbackProgressEverOpened = ref(false);
const nginxConfigEverOpened = ref(false);
const recordLogEverOpened = ref(false);
const backendOverlaysEverOpened = ref(false);
const conflictDiffModalEverOpened = ref(false);
const centralBackupEverOpened = ref(false);
const promotionWorkbenchEverOpened = ref(false);
const batchPromoteEverOpened = ref(false);

/** 当前进度对应的服务器 ID：优先使用失败详情，其次发布目标或回滚记录。 */
const resolveProgressServerId = (failure: SshFailureInfo | null) => {
  const targetId = props.progressState?.activePublishTarget?.value?.id || props.progressState?.activeRecord?.value?.targetId;
  const target = props.targetState?.targets?.value?.find((item: any) => item.id === targetId);
  return Number(failure?.serverId || props.progressState?.activePublishTarget?.value?.serverId || target?.serverId || 0);
};

/**
 * 处理 SSH 失败引导按钮：修改类动作打开编辑服务器并聚焦字段，重试沿用上次参数。
 * @param action 引导动作
 */
const handleSshAction = async (action: SshFailureAction) => {
  const failure = (props.progressState?.progressState?.sshFailure || null) as SshFailureInfo | null;
  if (action.key === 'retry') {
    await props.progressState.retryLastOperation();
    return;
  }
  const serverId = resolveProgressServerId(failure);
  if (!serverId) {
    message.warning('找不到对应服务器，请到「服务器管理」中处理');
    return;
  }
  let server = props.serverState.servers.value.find((item: DeployServer) => item.id === serverId);
  if (!server) {
    await props.serverState.refreshServerList().catch(() => undefined);
    server = props.serverState.servers.value.find((item: DeployServer) => item.id === serverId);
  }
  if (!server) {
    message.warning('找不到对应服务器，请到「服务器管理」中处理');
    return;
  }
  await props.serverState.openEditServer(server, { focusField: action.focusField, failure });
};

watch(
  () =>
    Boolean(
      unref(props.serverState?.serverModalOpen) ||
        unref(props.serverState?.runtimeDrawerOpen) ||
        unref(props.serverState?.fsDrawerOpen)
    ),
  (val) => {
    if (val && !serverOverlaysEverOpened.value) serverOverlaysEverOpened.value = true;
  },
  { immediate: true }
);

watch(
  () => Boolean(unref(props.targetState?.targetModalOpen)),
  (val) => {
    if (val && !targetModalEverOpened.value) targetModalEverOpened.value = true;
  },
  { immediate: true }
);

watch(
  () => Boolean(unref(props.targetState?.conflictModalOpen)),
  (val) => {
    if (val && !conflictDiffModalEverOpened.value) conflictDiffModalEverOpened.value = true;
  },
  { immediate: true }
);

watch(
  () => Boolean(unref(props.serverState?.centralBackupDrawerOpen)),
  (val) => {
    if (val && !centralBackupEverOpened.value) centralBackupEverOpened.value = true;
  },
  { immediate: true }
);

watch(
  () => Boolean(unref(props.promotionState?.open)),
  (val) => {
    if (val && !promotionWorkbenchEverOpened.value) promotionWorkbenchEverOpened.value = true;
  },
  { immediate: true }
);

watch(
  () => Boolean(unref(props.pipelineState?.batchDrawerOpen)),
  (val) => {
    if (val && !batchPromoteEverOpened.value) batchPromoteEverOpened.value = true;
  },
  { immediate: true }
);

watch(
  () => Boolean(unref(props.progressState?.publishConfirmOpen)),
  (val) => {
    if (val && !publishConfirmEverOpened.value) publishConfirmEverOpened.value = true;
  },
  { immediate: true }
);

watch(
  () => Boolean(unref(props.progressState?.rollbackConfirmOpen)),
  (val) => {
    if (val && !rollbackConfirmEverOpened.value) rollbackConfirmEverOpened.value = true;
  },
  { immediate: true }
);

watch(
  () => Boolean(unref(props.progressState?.rollbackProgressOpen)),
  (val) => {
    if (val && !rollbackProgressEverOpened.value) rollbackProgressEverOpened.value = true;
  },
  { immediate: true }
);

watch(
  () => Boolean(unref(props.targetState?.nginxTargetId)),
  (val) => {
    if (val && !nginxConfigEverOpened.value) nginxConfigEverOpened.value = true;
  },
  { immediate: true }
);

watch(
  () => Boolean(unref(props.recordState?.recordLogOpen)),
  (val) => {
    if (val && !recordLogEverOpened.value) recordLogEverOpened.value = true;
  },
  { immediate: true }
);

watch(
  () =>
    Boolean(
      unref(props.openApiState?.drawerOpen) ||
        unref(props.targetState?.serviceLogOpen) ||
        unref(props.targetState?.javaManagerOpen) ||
        unref(props.targetState?.environmentManagerOpen)
    ),
  (val) => {
    if (val && !backendOverlaysEverOpened.value) backendOverlaysEverOpened.value = true;
  },
  { immediate: true }
);

/** 当前回滚/操作的目标访问地址 */
const currentRollbackTargetVisitUrl = computed(() => {
  const targetId =
    props.progressState?.activePublishTarget?.value?.id ||
    props.progressState?.activeRecord?.value?.targetId ||
    props.progressState?.pendingRollbackRecord?.value?.targetId;
  if (!targetId) return '';
  const found = props.targetState?.targets?.value?.find((t: any) => t.id === targetId);
  return found?.visitUrl || '';
});

/** 打开回滚后的站点 */
const openRollbackSite = async () => {
  if (currentRollbackTargetVisitUrl.value) {
    await openExternal(currentRollbackTargetVisitUrl.value);
  }
};

/** 跳转查看发布记录 */
const handleViewRecord = (target: any) => {
  props.progressState.publishConfirmOpen.value = false;
  if (props.recordState && target?.projectName) {
    props.recordState.recordProjectFilter.value = target.projectName;
    void props.recordState.handleRecordProjectChange?.(target.projectName);
  }
  if (props.lifecycleState) {
    props.lifecycleState.handleTabChange?.('records');
  }
};

const activeNginxTarget = computed(() => {
  const targetId = Number(props.targetState.nginxTargetId.value || 0);
  return props.targetState.targets.value.find((target: any) => target.id === targetId) || null;
});

/** 当前是否为后端服务启停操作 */
const isBackendServiceProgress = computed(() => ['start', 'stop', 'restart'].includes(props.progressState.progressMode.value));

/**
 * 同步部署目标 Formily 实例。
 * @param instance 表单实例
 */
const setTargetFormRef = (instance: FormilyRef | null) => {
  props.targetState.targetFormRef.value = instance;
};

/**
 * 增量更新部署目标表单值（统一委托给 targetState.updateTargetForm，确保受弹窗打开态、初始化锁与回流抑制门禁保护）。
 * @param values 表单值
 */
const updateTargetForm = (values: Partial<DeployTargetPayload>) => {
  if (typeof props.targetState.updateTargetForm === 'function') {
    props.targetState.updateTargetForm(values);
    return;
  }
  const target = props.targetState.targetForm as Record<string, any>;
  for (const [key, value] of Object.entries(values || {})) {
    if (target[key] !== value) {
      target[key] = value;
    }
  }
};
</script>

<template>
  <ServerDeployOverlays
    v-if="serverOverlaysEverOpened"
    :server-state="serverState"
  />

  <DeployTargetConfigModal
    v-if="targetModalEverOpened || prewarmTargetModal"
    v-model:open="targetState.targetModalOpen.value"
    :force-render="Boolean(prewarmTargetModal)"
    :saving="targetState.targetSaving.value"
    :loading="targetState.targetFormLoading.value"
    :form="targetState.targetForm"
    :schema="targetState.targetSchema"
    :target-id="targetState.activeTargetId.value"
    @update:form="updateTargetForm"
    @form-ref-change="setTargetFormRef"
    @inspect="targetState.inspectActiveBackendTarget"
    @manage-java="targetState.openJavaManager"
    @manage-environment="targetState.openEnvironmentManager"
    @save="targetState.saveTarget"
  />

  <PublishConfirmModal
    v-if="publishConfirmEverOpened"
    v-model:open="progressState.publishConfirmOpen.value"
    :central-unavailable="lifecycleState?.centralUnavailable.value"
    :result-unconfirmed="progressState.resultUnconfirmed.value"
    :can-verify-result="progressState.canVerifyResult.value"
    :verifying-result="progressState.verifyingResult.value"
    @verify-result="progressState.verifyResult"
    :target="progressState.activePublishTarget.value"
    :percent="progressState.progressState.percent"
    :title="progressState.progressState.title"
    :detail="progressState.progressState.detail"
    :logs="progressState.progressState.logs"
    :running="progressState.progressState.running"
    :started="progressState.publishStarted.value"
    :stopped="progressState.progressState.stopped"
    :stoppable="progressState.publishStoppable.value"
    :stopping="progressState.publishStopping.value"
    :operator="progressState.progressState.operator"
    :started-at="progressState.progressState.startedAt"
    :current-user-name="progressState.userName?.value"
    :user-role="progressState.userRole?.value"
    :progress-loading="progressState.progressLoading?.value"
    :progress-error="progressState.progressLoadError?.value"
    @reload-progress="progressState.reloadTargetProgress?.()"
    @start="progressState.startPublishFromConfirm"
    @republish="progressState.republishFromConfirm"
    @stop="progressState.stopCurrentPublish"
    @view-record="handleViewRecord"
    @promote-downstream="(ctx: any) => {
      if (!promotionState) return;
      const sourceTargetId = progressState.activePublishTarget.value?.id;
      if (!sourceTargetId) return;
      progressState.publishConfirmOpen.value = false;
      void promotionState.openPromotionConfirm({
        pipelineId: ctx.pipelineId,
        sourceTargetId,
        toStageId: ctx.toStage.id,
      });
    }"
    :ssh-failure="progressState.progressState.sshFailure"
    @ssh-action="handleSshAction"
  />

  <PromotionWorkbenchDrawer
    v-if="promotionWorkbenchEverOpened && promotionState"
    :open="promotionState.open.value"
    :preview-loading="promotionState.previewLoading.value"
    :preview-error="promotionState.previewError.value"
    :preview="promotionState.preview.value"
    :selected-mode="promotionState.selectedMode.value"
    :force-install-dependencies="promotionState.forceInstallDependencies.value"
    :clean-replace-confirmed="promotionState.cleanReplaceConfirmed.value"
    :started="promotionState.started.value"
    :running="promotionState.running.value"
    :stopped="promotionState.stopped.value"
    :stopping="promotionState.stopping.value"
    :result-record="promotionState.resultRecord.value"
    :progress="promotionState.progress"
    :readonly-reason="promotionState.permissions?.value?.readonlyReason || ''"
    @update:open="(v: boolean) => { promotionState!.open.value = v; }"
    @update:selected-mode="(v: any) => { promotionState!.selectedMode.value = v; }"
    @update:force-install-dependencies="(v: boolean) => { promotionState!.forceInstallDependencies.value = v; }"
    @update:clean-replace-confirmed="(v: boolean) => { promotionState!.cleanReplaceConfirmed.value = v; }"
    @reload-preview="promotionState.reloadPreview"
    @start="promotionState.startPromotion"
    @stop="promotionState.stopCurrentPromotion"
    @view-records="() => {
      if (promotionState) promotionState.open.value = false;
      lifecycleState?.handleTabChange?.('records');
    }"
  />

  <BatchPromoteDrawer
    v-if="batchPromoteEverOpened && pipelineState"
    :open="pipelineState.batchDrawerOpen.value"
    :pipeline-id="pipelineState.activePipelineId.value"
    :pipeline-name="pipelineState.activePipeline.value?.name || ''"
    :to-stage-id="pipelineState.matrix.value?.activeTransition?.toStageId || null"
    :to-env-label="pipelineState.matrix.value?.activeTransition?.toEnvLabel || '下游'"
    :source-target-ids="pipelineState.selectedSourceTargetIds.value"
    :user-name="progressState.userName?.value || ''"
    :readonly-reason="promotionState?.permissions?.value?.readonlyReason || ''"
    :on-completed="async () => {
      await lifecycleState?.refreshActiveTab?.({ force: true, silent: true });
    }"
    @update:open="(v: boolean) => { pipelineState!.batchDrawerOpen.value = v; }"
  />

  <RollbackConfirmModal
    v-if="rollbackConfirmEverOpened"
    v-model:open="progressState.rollbackConfirmOpen.value"
    :record="progressState.pendingRollbackRecord.value"
    :records="recordState?.records?.value || []"
    :action="progressState.pendingRollbackAction.value"
    :loading="progressState.progressState.running"
    @confirm="progressState.confirmRollback"
  />

  <template v-if="rollbackProgressEverOpened">
    <BackendServiceProgressModal
      v-if="isBackendServiceProgress"
      v-model:open="progressState.rollbackProgressOpen.value"
      :action="progressState.progressMode.value"
      :result-unconfirmed="progressState.resultUnconfirmed.value"
      :can-verify-result="progressState.canVerifyResult.value"
      :verifying-result="progressState.verifyingResult.value"
      @verify-result="progressState.verifyResult"
      :target="progressState.activePublishTarget.value"
      :percent="progressState.progressState.percent"
      :title="progressState.progressState.title"
      :detail="progressState.progressState.detail"
      :logs="progressState.progressState.logs"
      :running="progressState.progressState.running"
    >
      <template v-if="!progressState.progressState.running && progressState.progressState.sshFailure" #guide>
        <SshFailureGuideCard :failure="progressState.progressState.sshFailure" @action="handleSshAction" />
      </template>
    </BackendServiceProgressModal>

    <a-modal
      v-else
      v-model:open="progressState.rollbackProgressOpen.value"
      :title="progressState.rollbackProgressTitle.value"
      width="860px"
      :bodyStyle="{ maxHeight: 'calc(100vh - 200px)', overflowY: 'auto', padding: '24px' }"
      style="top: 40px"
      :closable="!progressState.progressState.running"
      :maskClosable="!progressState.progressState.running"
    >
      <SshFailureGuideCard
        v-if="!progressState.progressState.running && progressState.progressState.sshFailure"
        style="margin-bottom: 16px"
        :failure="progressState.progressState.sshFailure"
        @action="handleSshAction"
      />
      <ProgressPanel
        :result-unconfirmed="progressState.resultUnconfirmed.value"
        :percent="progressState.progressState.percent"
        :title="progressState.progressState.title"
        :detail="progressState.progressState.detail"
        :logs="progressState.progressState.logs"
        :running="progressState.progressState.running"
      />
      <template #footer>
        <div style="display: flex; justify-content: flex-end; gap: 8px">
          <YButton
            v-if="!progressState.resultUnconfirmed.value && progressState.progressState.percent === 100 && currentRollbackTargetVisitUrl"
            type="primary"
            @click="openRollbackSite"
          >
            打开站点
          </YButton>
          <YButton v-if="progressState.resultUnconfirmed.value && progressState.canVerifyResult.value" :loading="progressState.verifyingResult.value" @click="progressState.verifyResult">核实任务结果</YButton>
          <YButton
            :disabled="progressState.progressState.running"
            @click="progressState.rollbackProgressOpen.value = false"
          >
            关闭
          </YButton>
        </div>
      </template>
    </a-modal>
  </template>

  <NginxConfigDrawer
    v-if="nginxConfigEverOpened"
    v-model:targetId="targetState.nginxTargetId.value"
    :target="activeNginxTarget"
    :readonly="Boolean(unref(targetState.nginxConfigReadonly))"
    @save="targetState.handleSaveNginxConf"
  />

  <RecordLogDrawer
    v-if="recordLogEverOpened"
    v-model:open="recordState.recordLogOpen.value"
    :record="recordState.activeRecord.value"
    :loading="recordState.recordLogLoading.value"
  />

  <BackendDeployOverlays
    v-if="backendOverlaysEverOpened"
    :server-state="serverState"
    :target-state="targetState"
    :open-api-state="openApiState"
  />

  <NginxConflictDiffModal
    v-if="conflictDiffModalEverOpened"
    v-model:open="targetState.conflictModalOpen.value"
    :target="targetState.conflictTarget.value"
    :conflict-data="targetState.conflictData.value"
    :loading="targetState.conflictLoading.value"
    @confirm="targetState.handleConfirmConflictOverwrite"
  />

  <CentralBackupDrawer
    v-if="centralBackupEverOpened"
    v-model:open="serverState.centralBackupDrawerOpen.value"
    :servers="serverState.servers.value"
    :user-role="progressState.userRole?.value"
    :is-system-admin="Boolean(progressState.isSystemAdmin?.value)"
  />
</template>
