<script setup lang="ts">
import { computed } from 'vue';
import { ExclamationCircleFilled } from '@ant-design/icons-vue';
import { useYssVxeUI } from '@/composables/useYssVxeUI';
import PipelineTopBar from './components/PipelineTopBar.vue';
import PipelineCanvasStage from './components/PipelineCanvasStage/index.vue';
import PipelineMatrixDock from './components/PipelineMatrixDock.vue';
import PipelineOverlays from './components/PipelineOverlays.vue';
import PipelineAutoGenerateModal from './components/PipelineAutoGenerateModal/index.vue';
import { useDeployPipelineWorkspace } from './hooks/useDeployPipelineWorkspace';
import type { ServerPortalAsset, ServerScopeAsset } from './types';

defineOptions({ name: 'DeployPipeline' });

useYssVxeUI();

const ws = useDeployPipelineWorkspace();

/** 按链路拓扑序号及画布横向位置排序的阶段名称序列（供顶部文档标题副标实时展示） */
const orderedStageLabels = computed(() =>
  ws.nodes.value
    .slice()
    .sort((a, b) => {
      const aOrder = Number(a.data.stageOrder);
      const bOrder = Number(b.data.stageOrder);
      const aLinked = aOrder >= 0;
      const bLinked = bOrder >= 0;
      if (aLinked && bLinked && aOrder !== bOrder) return aOrder - bOrder;
      if (aLinked !== bLinked) return aLinked ? -1 : 1;
      return (a.position?.x || 0) - (b.position?.x || 0);
    })
    .map((node) => node.data.envLabel)
);
</script>

<template>
  <div class="deploy-pipeline-workspace">
    <PipelineTopBar
      :loading="ws.loading.value || ws.matrixLoading.value"
      :saving="ws.saving.value"
      :pipelines="ws.pipelines.value"
      :active-pipeline="ws.activePipeline.value"
      :active-pipeline-id="ws.activePipelineId.value"
      :editable="ws.editable.value"
      :is-creating-new="ws.isCreatingNew.value"
      :is-dirty="ws.isDirty.value"
      :meta="ws.meta"
      :pending-count="ws.pendingCount.value"
      :to-env-label="ws.matrix.value?.activeTransition?.toEnvLabel || '下游'"
      :stage-labels="orderedStageLabels"
      :permissions="ws.permissions.value"
      @select-pipeline="ws.selectPipeline"
      @update-name="(name: string) => ws.handleUpdateMeta({ name })"
      @refresh="() => ws.refreshAll({ fitView: false })"
      @enter-edit="ws.enterEditMode"
      @cancel-edit="ws.cancelEditMode"
      @save-draft="ws.handleSaveDraft"
      @delete-pipeline="ws.handleDeleteActivePipeline"
      @create-from-template="ws.startCreateFromTemplate"
      @create-blank="ws.startCreateBlank"
      @open-auto-generate="ws.openAutoGenerateModal"
      @quick-sync-all="() => ws.handleQuickPromoteAllPending()"
    />

    <!-- 紧凑单行玻璃警示条（不侵占画布高度，支持一键恢复会话或重新登录） -->
    <div v-if="ws.loadError.value" class="pipeline-inline-error">
      <div class="pipeline-inline-error__main">
        <ExclamationCircleFilled class="error-icon" />
        <span class="error-text">数据同步异常：{{ ws.loadError.value }}</span>
      </div>
      <div class="pipeline-inline-error__actions">
        <a-button v-if="ws.isAuthError.value" type="link" size="small" @click="ws.openLoginModal()">
          重新登录
        </a-button>
        <a-button size="small" :loading="ws.loading.value" @click="ws.retryWithAuthRecovery()">
          重试恢复
        </a-button>
      </div>
    </div>

    <div class="pipeline-workspace-panes">
      <main class="pipeline-workspace-canvas-wrap">
        <PipelineCanvasStage
          v-model:nodes="ws.nodes.value"
          v-model:edges="ws.edges.value"
          v-model:inspector-open="ws.inspectorOpen.value"
          v-model:asset-dock-open="ws.assetDockOpen.value"
          :assets-loading="ws.assetsLoading.value"
          :editable="ws.editable.value"
          :is-empty-workspace="ws.isEmptyWorkspace.value"
          :selection="ws.selection.value"
          :meta="ws.meta"
          :matrix="ws.matrix.value"
          :servers="ws.servers.value"
          :all-targets="ws.allTargets.value"
          :portal-assets="ws.portalAssets.value"
          :server-scope-assets="ws.serverScopeAssets.value"
          :fit-view-trigger="ws.fitViewTrigger.value"
          :readonly="ws.permissions.value.readonly"
          @select-node="ws.handleSelectNode"
          @select-edge="ws.handleSelectEdge"
          @select-pane="ws.handleSelectPane"
          @connect="ws.handleConnect"
          @node-drag-stop="ws.handleNodeDragStop"
          @drop-asset="ws.addNodeToCanvas"
          @quick-add-blank="() => ws.addNodeToCanvas({ kind: 'blank' })"
          @quick-add-server="(asset: ServerScopeAsset) => ws.addNodeToCanvas({ kind: 'server', asset })"
          @quick-add-asset="(asset: ServerPortalAsset) => ws.addNodeToCanvas({ kind: 'asset', asset })"
          @append-after-node="ws.handleAppendAfterNode"
          @refresh-assets="ws.refreshAssetsOnly"
          @update-meta="ws.handleUpdateMeta"
          @update-node="ws.handleUpdateNode"
          @remove-node="ws.handleRemoveNode"
          @update-edge-mode="ws.handleUpdateEdgeMode"
          @toggle-edge-mode="ws.handleToggleEdgeMode"
          @toggle-edge-auto-sync="ws.handleToggleEdgeAutoSync"
          @remove-edge="ws.handleRemoveEdge"
          @delete-selected="ws.handleDeleteSelected"
          @quick-promote-edge="(edgeId: string) => ws.handleQuickPromoteAllPending(edgeId)"
          @auto-layout="ws.handleAutoLayout"
          @enter-edit="ws.enterEditMode"
          @create-from-template="ws.startCreateFromTemplate"
          @create-blank="ws.startCreateBlank"
          @open-auto-generate="ws.openAutoGenerateModal"
        />
      </main>

      <PipelineMatrixDock
        v-if="!ws.editable.value && ws.matrix.value"
        :matrix="ws.matrix.value"
        :rows="ws.filteredMatrixRows.value"
        :all-targets="ws.allTargets.value"
        :loading="ws.matrixLoading.value"
        :filter-pill="ws.filterPill.value"
        :keyword="ws.keyword.value"
        :selected-source-target-ids="ws.selectedSourceTargetIds.value"
        :readonly="ws.permissions.value.readonly"
        :central-unavailable="Boolean(ws.loadError.value) && !ws.isAuthError.value"
        :batch-auto-sync-loading="ws.batchAutoSyncLoading.value"
        @update:filter-pill="(v) => { ws.filterPill.value = v; }"
        @update:keyword="(v) => { ws.keyword.value = v; }"
        @update:selected-source-target-ids="(v) => { ws.selectedSourceTargetIds.value = v; }"
        @promote-row="ws.handlePromoteRow"
        @open-batch-promote="ws.handleOpenBatchPromote"
        @batch-set-auto-sync="ws.handleBatchSetAutoSync"
        @save-override="ws.handleSaveOverride"
        @delete-override="ws.handleDeleteOverride"
        @go-deploy-center="ws.handleGoDeployRecords"
      />
    </div>

    <PipelineOverlays
      :promotion-ever-opened="ws.promotionDrawerEverOpened.value"
      :promotion-state="ws.promotionState"
      :batch-ever-opened="ws.batchDrawerEverOpened.value"
      :batch-open="ws.batchDrawerOpen.value"
      :active-pipeline-id="ws.activePipelineId.value"
      :active-pipeline="ws.activePipeline.value"
      :matrix="ws.matrix.value"
      :selected-source-target-ids="ws.selectedSourceTargetIds.value"
      :user-name="ws.userName.value"
      :on-refresh="() => ws.refreshAll({ silent: true })"
      @update:batch-open="(v: boolean) => { ws.batchDrawerOpen.value = v; }"
      @go-deploy-records="ws.handleGoDeployRecords"
    />

    <PipelineAutoGenerateModal
      v-model:open="ws.autoGenModalOpen.value"
      :servers="ws.servers.value"
      :all-targets="ws.allTargets.value"
      :user-name="ws.userName.value"
      @generated="(pipeline) => ws.handleAutoGeneratedPipeline(pipeline)"
    />
  </div>
</template>

<style lang="less">
@import './style.less';
</style>
