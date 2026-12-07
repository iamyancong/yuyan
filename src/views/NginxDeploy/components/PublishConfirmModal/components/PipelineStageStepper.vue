<script setup lang="ts">
import { AimOutlined, CheckCircleFilled, ClockCircleOutlined, LoadingOutlined } from '@ant-design/icons-vue';

defineOptions({ name: 'PipelineStageStepper' });

/** 阶段管线条单项 */
export interface StepperStageItem {
  id: number;
  envLabel: string;
  serverName?: string;
  status: 'finish' | 'process' | 'wait';
  /** 仅在真正执行中时转圈；待确认/当前阶段使用静态定位图标，避免误以为正在发布 */
  spinning?: boolean;
  subtext?: string;
}

defineProps<{
  pipelineName: string;
  stages: StepperStageItem[];
}>();
</script>

<template>
  <div class="pipeline-stage-stepper">
    <span class="pipeline-stage-stepper__label">{{ pipelineName }}</span>
    <div class="pipeline-stage-stepper__track">
      <template v-for="(stage, index) in stages" :key="stage.id">
        <span
          v-if="index > 0"
          class="pipeline-stage-stepper__arrow"
          :class="{ 'is-active': stage.status === 'process' || stage.status === 'finish' }"
        >
          →
        </span>
        <div class="pipeline-stage-stepper__node" :class="`is-${stage.status}`" :title="stage.serverName || undefined">
          <CheckCircleFilled v-if="stage.status === 'finish'" class="node-icon" />
          <LoadingOutlined v-else-if="stage.status === 'process' && stage.spinning" class="node-icon" />
          <AimOutlined v-else-if="stage.status === 'process'" class="node-icon" />
          <ClockCircleOutlined v-else class="node-icon" />
          <span class="node-env">{{ stage.envLabel }}</span>
          <span v-if="stage.subtext" class="node-sub">{{ stage.subtext }}</span>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped lang="less">
.pipeline-stage-stepper {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 12px;
  margin-bottom: 12px;
  min-width: 0;
  border-radius: 10px;
  border: 1px solid var(--primary-color-light);
  background: var(--primary-color-lighter);
  flex-wrap: wrap;
}

.pipeline-stage-stepper__label {
  font-size: 12px;
  font-weight: 600;
  color: var(--primary-color-text);
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pipeline-stage-stepper__track {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.pipeline-stage-stepper__arrow {
  font-size: 12px;
  color: var(--text-color-secondary);

  &.is-active {
    color: var(--primary-color-text);
    font-weight: 600;
  }
}

.pipeline-stage-stepper__node {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 12px;
  line-height: 20px;
  white-space: nowrap;
  border: 1px solid var(--border-color);
  background: var(--bg-color-container);
  color: var(--text-color-secondary);

  &.is-finish {
    border-color: color-mix(in srgb, var(--success-color, #52c41a) 40%, transparent);
    color: var(--green-text);
    background: color-mix(in srgb, var(--success-color, #52c41a) 8%, var(--bg-color-container));
  }

  &.is-process {
    border-color: var(--primary-color);
    background: var(--bg-color-container);
    box-shadow: 0 0 0 2px var(--primary-color-light);
    color: var(--primary-color-text);
    font-weight: 600;
  }

  .node-icon {
    font-size: 12px;
  }

  .node-sub {
    font-size: 11px;
    /* 不再降透明度：opacity 会把对比度压到 AA 以下，用字号/字重区分层级 */
    font-weight: 500;
  }
}
</style>
