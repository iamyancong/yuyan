<script setup lang="ts">
import { PlusOutlined, SettingOutlined } from '@ant-design/icons-vue';
import type { DeployPipeline, PipelineTransitionSummary } from '@/api/deployPipeline';
import { getPromotionSyncModeLabel } from '../../../hooks/pipelineMatrixPolicy';

defineOptions({ name: 'PipelineStageFlow' });

const props = defineProps<{
  pipeline: DeployPipeline;
  activeTransition: PipelineTransitionSummary | null;
}>();

const emit = defineEmits<{
  (e: 'selectTransition', toStageId: number): void;
  (e: 'editPipeline'): void;
}>();

/** 判断当前阶段是否属于正在查看的上下游流转边 */
const isStageInActiveTransition = (stageId: number) => {
  if (!props.activeTransition) return false;
  return props.activeTransition.fromStageId === stageId || props.activeTransition.toStageId === stageId;
};
</script>

<template>
  <div class="pipeline-flow">
    <div
      v-for="(stage, index) in pipeline.stages"
      :key="stage.id"
      class="pipeline-flow__segment"
    >
      <div
        v-if="index > 0"
        class="pipeline-connector"
        :title="`点击切换至 ${pipeline.stages[index - 1].envLabel} → ${stage.envLabel} 版本对比`"
        @click="emit('selectTransition', stage.id)"
      >
        <span
          class="pipeline-connector__badge"
          :class="{ 'is-active': activeTransition?.toStageId === stage.id }"
        >
          {{ getPromotionSyncModeLabel(stage.syncMode) }}
        </span>
        <div
          class="pipeline-connector__line"
          :class="{ 'is-active': activeTransition?.toStageId === stage.id }"
        />
      </div>

      <div
        class="pipeline-stage-card"
        :class="{ 'is-active': isStageInActiveTransition(stage.id) }"
        @click="index > 0 ? emit('selectTransition', stage.id) : emit('editPipeline')"
      >
        <div class="pipeline-stage-card__head">
          <span class="pipeline-stage-card__env">
            <span class="pipeline-stage-card__dot" />
            <span>{{ stage.envLabel }}</span>
            <a-tag :bordered="false" size="small">阶段 {{ index + 1 }}</a-tag>
          </span>
          <a-tooltip title="编辑编排链路">
            <a-button type="text" size="small" @click.stop="emit('editPipeline')">
              <template #icon><SettingOutlined /></template>
            </a-button>
          </a-tooltip>
        </div>

        <div class="pipeline-stage-card__meta">
          <div class="pipeline-stage-card__line" :title="`${stage.serverName} (${stage.serverHost})`">
            <span>服务器：</span>
            <strong>{{ stage.serverName || `#${stage.serverId}` }}</strong>
          </div>
          <div class="pipeline-stage-card__line">
            <span>{{ stage.scopeMode === 'anchor' ? '门户锚点：' : '纳管范围：' }}</span>
            <span>
              {{
                stage.scopeMode === 'anchor'
                  ? stage.anchorTargetName || `#${stage.anchorTargetId}`
                  : stage.scopeMode === 'root'
                    ? '目录空间前端'
                    : '整服全部前端'
              }}
            </span>
          </div>
          <div class="pipeline-stage-card__line" :title="stage.baseDeployRoot || stage.anchorDeployRoot">
            <code>{{ stage.baseDeployRoot || stage.anchorDeployRoot || '按同仓库自动匹配' }}</code>
          </div>
        </div>
      </div>
    </div>

    <div class="pipeline-flow__add">
      <button type="button" class="pipeline-add-stage-btn" @click="emit('editPipeline')">
        <PlusOutlined />
        <span>添加下游环境</span>
      </button>
    </div>
  </div>
</template>

<style scoped lang="less">
@import '../style.less';
</style>
