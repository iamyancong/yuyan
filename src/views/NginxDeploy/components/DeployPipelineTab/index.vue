<script setup lang="ts">
import { computed } from 'vue';
import { DeleteOutlined, EditOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons-vue';
import { YButton } from '@yss-ui/components/lite';
import type { DeployServer, DeployTarget } from '@/api/deploy';
import type {
  DeployPipeline,
  DeployPipelineMatrix,
  DeployPipelineOverridePayload,
  DeployPipelinePayload,
  PipelineMatrixRow,
} from '@/api/deployPipeline';
import {
  YUYAN_SELECT_CLASS,
  YUYAN_SELECT_DROPDOWN_CLASS,
  createTwoLineSelectOption,
} from '@/utils/selectOptions';
import type { PipelineMatrixFilterPill } from '../../hooks/pipelineMatrixPolicy';
import PipelineStageFlow from './components/PipelineStageFlow.vue';
import PipelineMatrixTable from './components/PipelineMatrixTable.vue';
import PipelineConfigDrawer from './components/PipelineConfigDrawer.vue';

defineOptions({ name: 'DeployPipelineTab' });

const props = defineProps<{
  active?: boolean;
  loading: boolean;
  pipelines: DeployPipeline[];
  activePipeline: DeployPipeline | null;
  activePipelineId: number | null;
  matrix: DeployPipelineMatrix | null;
  matrixLoading: boolean;
  filteredRows: PipelineMatrixRow[];
  filterPill: PipelineMatrixFilterPill;
  keyword: string;
  selectedSourceTargetIds: number[];
  configDrawerOpen: boolean;
  configDrawerSaving: boolean;
  editingPipeline: DeployPipeline | null;
  servers: DeployServer[];
  allTargets: DeployTarget[];
  /** 只读账号（viewer）：写操作置灰 */
  readonly?: boolean;
  /** 中心服务不可用 */
  centralUnavailable?: boolean;
}>();

const emit = defineEmits<{
  (e: 'selectPipeline', pipelineId: number): void;
  (e: 'selectTransition', toStageId: number): void;
  (e: 'refresh'): void;
  (e: 'createPipeline'): void;
  (e: 'editPipeline'): void;
  (e: 'deletePipeline', pipelineId: number): void;
  (e: 'savePipeline', payload: DeployPipelinePayload): void;
  (e: 'update:configDrawerOpen', value: boolean): void;
  (e: 'update:filterPill', value: PipelineMatrixFilterPill): void;
  (e: 'update:keyword', value: string): void;
  (e: 'update:selectedSourceTargetIds', value: number[]): void;
  (e: 'promoteRow', row: PipelineMatrixRow): void;
  (e: 'openBatchPromote'): void;
  (e: 'saveOverride', pipelineId: number, payload: DeployPipelineOverridePayload, tip?: string): void;
  (e: 'deleteOverride', pipelineId: number, overrideId: number): void;
}>();

/** 编排链路双行下拉选项（主标题链路名，副标题环境流转路径） */
const pipelineOptions = computed(() =>
  props.pipelines.map((p) => {
    const flowText = p.stages.map((s) => s.envLabel).join(' → ');
    const description = [flowText, p.description].filter(Boolean).join(' · ');
    return createTwoLineSelectOption({
      value: p.id,
      title: p.name,
      description,
    });
  })
);
</script>

<template>
  <div class="deploy-pipeline-tab">
    <div class="pipeline-toolbar">
      <div class="pipeline-toolbar__left">
        <a-select
          v-if="pipelines.length > 0"
          :value="activePipelineId ?? undefined"
          :class="['pipeline-toolbar__select', YUYAN_SELECT_CLASS]"
          :popup-class-name="YUYAN_SELECT_DROPDOWN_CLASS"
          option-label-prop="title"
          option-filter-prop="searchKey"
          show-search
          :list-item-height="56"
          :list-height="280"
          placeholder="选择编排链路"
          :options="pipelineOptions"
          @change="(val: any) => emit('selectPipeline', Number(val))"
        />
        <span v-if="activePipeline?.description" class="pipeline-toolbar__desc">
          {{ activePipeline.description }}
        </span>
      </div>

      <div class="pipeline-toolbar__right">
        <YButton :loading="loading || matrixLoading" @click="emit('refresh')">
          <template #icon><ReloadOutlined /></template>
          刷新矩阵
        </YButton>
        <YButton v-if="activePipeline" @click="emit('editPipeline')">
          <template #icon><EditOutlined /></template>
          编辑链路
        </YButton>
        <a-popconfirm
          v-if="activePipeline"
          title="确认删除该发布编排链路？"
          description="已自动派生的下游微应用目标与线上站点均会保留并转为普通目标。"
          ok-text="删除"
          cancel-text="取消"
          @confirm="emit('deletePipeline', activePipeline.id)"
        >
          <YButton danger>
            <template #icon><DeleteOutlined /></template>
            删除
          </YButton>
        </a-popconfirm>
        <YButton type="primary" @click="emit('createPipeline')">
          <template #icon><PlusOutlined /></template>
          新建编排链路
        </YButton>
      </div>
    </div>

    <div v-if="!loading && pipelines.length === 0" class="pipeline-empty">
      <h3 class="pipeline-empty__title">尚未配置多环境发布编排</h3>
      <p class="pipeline-empty__desc">
        将 SIT 与 UAT 的门户主应用绑定为一条晋级链路后，门户下属微应用会自动按相对路径映射；发布完 SIT 即可直接复用同份构建产物一键同步到 UAT，无需再手工配置与重复构建。
      </p>
      <YButton type="primary" @click="emit('createPipeline')">
        <template #icon><PlusOutlined /></template>
        创建第一条 SIT → UAT 编排链路
      </YButton>
    </div>

    <template v-else-if="activePipeline">
      <PipelineStageFlow
        :pipeline="activePipeline"
        :active-transition="matrix?.activeTransition || null"
        @select-transition="(id) => emit('selectTransition', id)"
        @edit-pipeline="emit('editPipeline')"
      />

      <PipelineMatrixTable
        v-if="matrix"
        :matrix="matrix"
        :rows="filteredRows"
        :all-targets="allTargets"
        :loading="matrixLoading"
        :filter-pill="filterPill"
        :keyword="keyword"
        :selected-source-target-ids="selectedSourceTargetIds"
        :readonly="readonly"
        :central-unavailable="centralUnavailable"
        @update:filter-pill="(v) => emit('update:filterPill', v)"
        @update:keyword="(v) => emit('update:keyword', v)"
        @update:selected-source-target-ids="(v) => emit('update:selectedSourceTargetIds', v)"
        @promote-row="(row) => emit('promoteRow', row)"
        @open-batch-promote="emit('openBatchPromote')"
        @save-override="(payload, tip) => emit('saveOverride', activePipeline!.id, payload, tip)"
        @delete-override="(oid) => emit('deleteOverride', activePipeline!.id, oid)"
      />
    </template>

    <PipelineConfigDrawer
      :open="configDrawerOpen"
      :saving="configDrawerSaving"
      :pipeline="editingPipeline"
      :servers="servers"
      :targets="allTargets"
      @update:open="(v) => emit('update:configDrawerOpen', v)"
      @save="(payload) => emit('savePipeline', payload)"
    />
  </div>
</template>

<style scoped lang="less">
@import './style.less';
</style>
