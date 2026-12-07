<script setup lang="ts">
import { defineResilientAsyncComponent } from '@/utils/resilientAsyncComponent';
import type { DeployPipeline, DeployPipelineMatrix } from '@/api/deployPipeline';

defineOptions({ name: 'PipelineOverlays' });

const PromotionWorkbenchDrawer = defineResilientAsyncComponent(
  () => import('@/views/NginxDeploy/components/PromotionWorkbenchDrawer/index.vue')
);
const BatchPromoteDrawer = defineResilientAsyncComponent(
  () => import('@/views/NginxDeploy/components/DeployPipelineTab/components/BatchPromoteDrawer/index.vue')
);

defineProps<{
  promotionEverOpened: boolean;
  promotionState: Record<string, any>;
  batchEverOpened: boolean;
  batchOpen: boolean;
  activePipelineId: number | null;
  activePipeline: DeployPipeline | null;
  matrix: DeployPipelineMatrix | null;
  selectedSourceTargetIds: number[];
  userName: string;
  onRefresh: () => Promise<void>;
}>();

const emit = defineEmits<{
  (e: 'update:batchOpen', value: boolean): void;
  (e: 'goDeployRecords'): void;
}>();
</script>

<template>
  <PromotionWorkbenchDrawer
    v-if="promotionEverOpened"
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
    @update:open="(v: boolean) => { promotionState.open.value = v; }"
    @update:selected-mode="(v: any) => { promotionState.selectedMode.value = v; }"
    @update:force-install-dependencies="(v: boolean) => { promotionState.forceInstallDependencies.value = v; }"
    @update:clean-replace-confirmed="(v: boolean) => { promotionState.cleanReplaceConfirmed.value = v; }"
    @reload-preview="promotionState.reloadPreview"
    @start="promotionState.startPromotion"
    @stop="promotionState.stopCurrentPromotion"
    @view-records="emit('goDeployRecords')"
  />

  <BatchPromoteDrawer
    v-if="batchEverOpened"
    :open="batchOpen"
    :pipeline-id="activePipelineId"
    :pipeline-name="activePipeline?.name || ''"
    :to-stage-id="matrix?.activeTransition?.toStageId || null"
    :to-env-label="matrix?.activeTransition?.toEnvLabel || '下游'"
    :source-target-ids="selectedSourceTargetIds"
    :user-name="userName"
    :readonly-reason="promotionState.permissions?.value?.readonlyReason || ''"
    :on-completed="onRefresh"
    @update:open="(v: boolean) => emit('update:batchOpen', v)"
  />
</template>
