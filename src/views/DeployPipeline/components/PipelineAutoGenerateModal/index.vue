<script setup lang="ts">
import { computed } from 'vue';
import {
  ArrowRightOutlined,
  CheckCircleOutlined,
  CloudServerOutlined,
  DeleteOutlined,
  PlusOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons-vue';
import { YButton } from '@yss-ui/components/lite';
import type { DeployServer, DeployTarget } from '@/api/deploy';
import type { DeployPipeline, PipelineMatrixRow } from '@/api/deployPipeline';
import {
  YUYAN_SELECT_CLASS,
  YUYAN_SELECT_DROPDOWN_CLASS,
  createServerSelectOptions,
} from '@/utils/selectOptions';
import { EDGE_SYNC_MODE_CARDS } from '../../constant';
import { usePipelineAutoGenerate } from './hooks/usePipelineAutoGenerate';

defineOptions({ name: 'PipelineAutoGenerateModal' });

const props = defineProps<{
  open: boolean;
  servers: DeployServer[];
  allTargets: DeployTarget[];
  userName: string;
}>();

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'generated', pipeline: DeployPipeline, mode: 'created' | 'updated'): void;
}>();

const serverOptions = computed(() => createServerSelectOptions(props.servers));

const state = usePipelineAutoGenerate({
  open: () => props.open,
  servers: () => props.servers,
  allTargets: () => props.allTargets,
  userName: () => props.userName,
  onSuccess: (pipeline, mode) => emit('generated', pipeline, mode),
  onClose: () => emit('update:open', false),
});

const getRowKindLabel = (row: PipelineMatrixRow) => {
  if (row.sourceTarget.applicationKind === 'main' || row.role === 'anchor') return { text: '主应用', color: 'blue' };
  if (row.sourceTarget.applicationKind === 'micro' || row.role === 'micro') return { text: '微应用', color: 'cyan' };
  return { text: '独立', color: 'default' };
};

const getRowMappingTag = (row: PipelineMatrixRow) => {
  if (row.downstreamStatus === 'excluded') return { text: '已排除', color: 'default' };
  if (row.downstreamStatus === 'matched') return { text: '已命中现有目标', color: 'success' };
  if (row.downstreamStatus === 'autoCreate') return { text: '首次同步自动创建', color: 'purple' };
  if (row.downstreamStatus === 'ambiguous') return { text: '存在多目标 · 生成后可绑定', color: 'warning' };
  return { text: '目录外 · 可填下游目录', color: 'orange' };
};

const getRowCustomRoot = (toStageOrder: number, sourceTargetId: number) =>
  state.customRootMap.value[`${toStageOrder}:${sourceTargetId}`] ?? '';

const isRowIncluded = (toStageOrder: number, sourceTargetId: number) =>
  !state.excludedMap.value[`${toStageOrder}:${sourceTargetId}`];
</script>

<template>
  <a-modal
    :open="open"
    :width="920"
    :mask-closable="false"
    class="auto-gen-pipeline-modal"
    @update:open="(v: boolean) => emit('update:open', v)"
  >
    <template #title>
      <div class="auto-gen-head">
        <span class="auto-gen-head__icon"><ThunderboltOutlined /></span>
        <div>
          <div class="auto-gen-head__title">一键智能生成多环境发布编排</div>
          <div class="auto-gen-head__sub">
            只需选定上下游服务器与目录映射规则，自动合并整服前端与微应用，无需逐个项目手工建编排
          </div>
        </div>
      </div>
    </template>

    <div class="auto-gen-body">
      <!-- 1. 智能发现推荐卡片 -->
      <section v-if="state.suggestions.value.length > 0" class="auto-gen-section">
        <div class="auto-gen-section__head">
          <strong>智能发现的环境链路推荐</strong>
          <span>点击推荐卡片一键套用服务器与目录规则</span>
        </div>
        <div class="auto-gen-suggest-grid">
          <button
            v-for="item in state.suggestions.value"
            :key="item.key"
            type="button"
            class="auto-gen-suggest-card"
            :class="{ 'is-active': state.activeSuggestionKey.value === item.key }"
            @click="state.applySuggestion(item)"
          >
            <div class="suggest-card__top">
              <strong :title="item.name">{{ item.name }}</strong>
              <a-tag v-if="item.existingPipelineId" color="warning" :bordered="false" style="margin: 0; font-size: 10px">
                已有同类编排
              </a-tag>
              <a-tag v-else-if="item.matchedByRule" color="processing" :bordered="false" style="margin: 0; font-size: 10px">
                规则精准命中
              </a-tag>
            </div>
            <div class="suggest-card__rule"><code>{{ item.ruleText }}</code></div>
            <div class="suggest-card__stats">
              <span>合并 <b>{{ item.summary.total }}</b> 个应用</span>
              <span>已命中 {{ item.summary.matched }}</span>
              <span>自动建 {{ item.summary.autoCreate }}</span>
            </div>
          </button>
        </div>
      </section>

      <!-- 2. 编排基础与阶段目录规则 -->
      <section class="auto-gen-section">
        <div class="auto-gen-basic-row">
          <div class="auto-gen-field is-grow">
            <label>编排链路名称</label>
            <a-input v-model:value="state.form.name" placeholder="例如：国寿星河 → 国寿UAT(60)（SIT → UAT）" />
          </div>
          <div class="auto-gen-field">
            <label>纳管范围规则</label>
            <a-radio-group
              :value="state.form.scopeMode"
              button-style="solid"
              size="middle"
              @change="(e: any) => state.handleScopeModeChange(e.target.value)"
            >
              <a-radio-button value="server">整服全部前端（推荐）</a-radio-button>
              <a-radio-button value="root">仅指定基准目录</a-radio-button>
            </a-radio-group>
          </div>
          <div class="auto-gen-field">
            <label>默认同步方式</label>
            <a-select
              :value="state.form.syncMode"
              style="width: 170px"
              :options="EDGE_SYNC_MODE_CARDS.map((c) => ({ value: c.value, label: c.shortLabel }))"
              @change="(v: any) => state.handleSyncModeChange(v)"
            />
          </div>
        </div>

        <div class="auto-gen-stages-row">
          <template v-for="(stage, index) in state.form.stages" :key="stage.uid">
            <div class="auto-gen-stage-card">
              <div class="stage-card__head">
                <span class="stage-card__step">
                  <CloudServerOutlined />
                  <span>阶段 {{ index + 1 }}</span>
                </span>
                <a-input
                  v-model:value="stage.envLabel"
                  size="small"
                  style="width: 82px"
                  placeholder="SIT/UAT"
                />
                <button
                  v-if="state.form.stages.length > 2"
                  type="button"
                  class="stage-card__del"
                  title="移除该阶段"
                  @click="state.removeStage(index)"
                >
                  <DeleteOutlined />
                </button>
              </div>

              <div class="stage-card__field">
                <label>部署服务器</label>
                <a-select
                  :value="stage.serverId"
                  size="small"
                  style="width: 100%"
                  placeholder="请选择服务器"
                  show-search
                  option-filter-prop="searchKey"
                  option-label-prop="title"
                  :class="YUYAN_SELECT_CLASS"
                  :popup-class-name="YUYAN_SELECT_DROPDOWN_CLASS"
                  :list-item-height="56"
                  :list-height="260"
                  :options="serverOptions"
                  @change="(val: any) => state.handleStageServerChange(index, Number(val))"
                />
              </div>

              <div class="stage-card__field">
                <label>
                  <span>基准部署根目录</span>
                  <em>（子路径按相对目录自动推导）</em>
                </label>
                <a-input
                  :value="stage.baseDeployRoot"
                  size="small"
                  placeholder="如 /home/app/frontend/html"
                  @update:value="(v: string) => state.handleStageBaseRootChange(index, v)"
                />
                <div v-if="state.getBaseRootCandidates(stage.serverId).length > 0" class="root-chips">
                  <button
                    v-for="cand in state.getBaseRootCandidates(stage.serverId).slice(0, 3)"
                    :key="cand.path"
                    type="button"
                    class="root-chip"
                    :class="{ 'is-active': stage.baseDeployRoot === cand.path }"
                    :title="`${cand.reason}（覆盖 ${cand.appCount} 个前端应用）`"
                    @click="state.handleStageBaseRootChange(index, cand.path)"
                  >
                    {{ cand.path }}
                  </button>
                </div>
              </div>
            </div>

            <div v-if="index < state.form.stages.length - 1" class="auto-gen-stage-arrow">
              <ArrowRightOutlined />
            </div>
          </template>

          <button
            v-if="state.form.stages.length < 4"
            type="button"
            class="auto-gen-add-stage"
            title="追加下游环境阶段（如 PRE / PROD）"
            @click="state.addStage()"
          >
            <PlusOutlined />
            <span>追加阶段</span>
          </button>
        </div>
      </section>

      <!-- 已存在同类链路提醒 -->
      <a-alert
        v-if="state.preview.value?.existingPipeline"
        type="warning"
        show-icon
        style="margin-bottom: 12px"
        :message="`已存在相同服务器流转的编排「${state.preview.value.existingPipeline.name}」`"
        description="建议点击下方「升级覆盖已有编排」直接把原链路升级为整服合并模式，避免下拉列表中出现重复链路。"
      />

      <a-alert
        v-if="state.previewError.value"
        type="error"
        show-icon
        style="margin-bottom: 12px"
        :message="state.previewError.value"
      />

      <!-- 3. 实时合并与应用路径规则预览表 -->
      <section class="auto-gen-section is-preview">
        <div class="auto-gen-section__head">
          <div class="preview-title-left">
            <strong>合并应用与路径映射实时预览</strong>
            <div v-if="state.preview.value && state.preview.value.transitions.length > 1" class="preview-edge-tabs">
              <button
                v-for="(tr, idx) in state.preview.value.transitions"
                :key="`${tr.fromStageOrder}-${tr.toStageOrder}`"
                type="button"
                class="preview-edge-tab"
                :class="{ 'is-active': state.activeTransitionIndex.value === idx }"
                @click="state.activeTransitionIndex.value = idx"
              >
                {{ tr.fromEnvLabel }} → {{ tr.toEnvLabel }}
              </button>
            </div>
          </div>

          <div v-if="state.activeTransition.value" class="preview-summary-pills">
            <span>共 <b>{{ state.activeTransition.value.summary.total }}</b> 个前端</span>
            <span class="is-ok">已命中 <b>{{ state.activeTransition.value.summary.matched }}</b></span>
            <span class="is-auto">首次自动建 <b>{{ state.activeTransition.value.summary.autoCreate }}</b></span>
            <span v-if="state.activeTransition.value.summary.excluded > 0">
              已排除 {{ state.activeTransition.value.summary.excluded }}
            </span>
          </div>
        </div>

        <a-spin :spinning="state.loadingSuggestions.value || state.previewLoading.value">
          <div v-if="state.activeTransition.value && state.activeTransition.value.rows.length > 0" class="auto-gen-preview-table">
            <div
              v-for="row in state.activeTransition.value.rows"
              :key="row.key"
              class="preview-row"
              :class="{ 'is-excluded': row.downstreamStatus === 'excluded' }"
            >
              <a-checkbox
                :checked="isRowIncluded(state.activeTransition.value.toStageOrder, row.sourceTarget.id)"
                @change="(e: any) => state.toggleRowIncluded(state.activeTransition.value!.toStageOrder, row.sourceTarget.id, e.target.checked)"
              />
              <div class="preview-row__app">
                <div class="app-line">
                  <a-tag :color="getRowKindLabel(row).color" :bordered="false" style="margin: 0; font-size: 10px">
                    {{ getRowKindLabel(row).text }}
                  </a-tag>
                  <strong>{{ row.sourceTarget.projectName }}</strong>
                  <span v-if="row.sourceTarget.remark" class="app-remark">{{ row.sourceTarget.remark }}</span>
                  <span v-if="row.sourceTarget.listenPort" class="app-port">:{{ row.sourceTarget.listenPort }}</span>
                </div>
                <code class="app-path">{{ row.sourceTarget.deployRoot }}</code>
              </div>

              <div class="preview-row__arrow"><ArrowRightOutlined /></div>

              <div class="preview-row__target">
                <div class="target-top">
                  <a-tag :color="getRowMappingTag(row).color" :bordered="false" style="margin: 0; font-size: 11px">
                    {{ getRowMappingTag(row).text }}
                  </a-tag>
                  <code v-if="row.derivedDeployRoot" class="target-path">{{ row.derivedDeployRoot }}</code>
                </div>
                <div v-if="row.downstreamStatus === 'invalidPath' && isRowIncluded(state.activeTransition.value.toStageOrder, row.sourceTarget.id)" class="target-custom-input">
                  <a-input
                    :value="getRowCustomRoot(state.activeTransition.value.toStageOrder, row.sourceTarget.id)"
                    size="small"
                    placeholder="可选：直接填下游目录（如 /opt/yuyan/single/mobile）即可自动派生"
                    @update:value="(v: string) => state.setRowCustomDeployRoot(state.activeTransition.value!.toStageOrder, row.sourceTarget.id, v)"
                  />
                </div>
                <div v-else-if="row.reason && row.downstreamStatus !== 'autoCreate'" class="target-reason">
                  {{ row.reason }}
                </div>
              </div>
            </div>
          </div>
          <div v-else class="auto-gen-preview-empty">
            请选择至少两台服务器（如 SIT 与 UAT），系统将实时列出自动合并的全部前端应用与映射路径
          </div>
        </a-spin>
      </section>
    </div>

    <template #footer>
      <div class="auto-gen-footer">
        <span class="auto-gen-footer__tip">
          <CheckCircleOutlined style="color: var(--primary-color-text)" />
          <span>生成后仍可随时在画布微调，或在底部列表单独/批量勾选任意微应用同步</span>
        </span>
        <div class="auto-gen-footer__btns">
          <YButton :disabled="state.submitting.value" @click="emit('update:open', false)">取消</YButton>
          <YButton
            v-if="state.preview.value?.existingPipeline"
            :loading="state.submitting.value"
            @click="state.handleSubmit(null)"
          >
            另建新编排
          </YButton>
          <YButton
            v-if="state.preview.value?.existingPipeline"
            type="primary"
            :loading="state.submitting.value"
            @click="state.handleSubmit(state.preview.value.existingPipeline.id)"
          >
            升级覆盖已有编排
          </YButton>
          <YButton
            v-else
            type="primary"
            :loading="state.submitting.value"
            @click="state.handleSubmit(null)"
          >
            <template #icon><ThunderboltOutlined /></template>
            一键生成并打开编排
          </YButton>
        </div>
      </div>
    </template>
  </a-modal>
</template>

<style scoped lang="less">
@import './style.less';
</style>
