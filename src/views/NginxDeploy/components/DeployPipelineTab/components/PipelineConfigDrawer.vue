<script setup lang="ts">
import { computed, reactive, watch } from 'vue';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons-vue';
import message from 'ant-design-vue/es/message';
import { YButton } from '@yss-ui/components/lite';
import type { DeployServer, DeployTarget } from '@/api/deploy';
import type {
  DeployPipeline,
  DeployPipelinePayload,
  PipelineScopeMode,
  PromotionSyncMode,
} from '@/api/deployPipeline';
import {
  YUYAN_SELECT_CLASS,
  YUYAN_SELECT_DROPDOWN_CLASS,
  createPortalAnchorSelectOptions,
  createServerSelectOptions,
  createTwoLineSelectOption,
} from '@/utils/selectOptions';
import { inferLocalServerBaseRoot } from '@/views/DeployPipeline/hooks/pipelineCanvasPolicy';
import { STAGE_SCOPE_MODE_OPTIONS } from '@/views/DeployPipeline/constant';
import { PRESET_ENV_LABELS, SYNC_MODE_OPTIONS } from '../constant';

defineOptions({ name: 'PipelineConfigDrawer' });

interface StageDraft {
  id?: number | null;
  envLabel: string;
  scopeMode: PipelineScopeMode;
  baseDeployRoot: string;
  serverId?: number;
  anchorTargetId?: number | null;
  syncMode: PromotionSyncMode;
}

const props = defineProps<{
  open: boolean;
  saving: boolean;
  pipeline: DeployPipeline | null;
  servers: DeployServer[];
  targets: DeployTarget[];
}>();

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'save', payload: DeployPipelinePayload): void;
}>();

const visible = computed({
  get: () => props.open,
  set: (val: boolean) => emit('update:open', val),
});

const formState = reactive<{
  name: string;
  description: string;
  enabled: boolean;
  stages: StageDraft[];
}>({
  name: '',
  description: '',
  enabled: true,
  stages: [],
});

/** 所有前端部署目标（门户主应用优先排在前面） */
const frontendTargets = computed(() =>
  (props.targets || [])
    .filter((item) => (item.projectType || 'frontend') === 'frontend')
    .slice()
    .sort((a, b) => {
      const aMain = a.applicationKind === 'main' ? 0 : 1;
      const bMain = b.applicationKind === 'main' ? 0 : 1;
      return aMain - bMain || a.projectName.localeCompare(b.projectName);
    })
);

/** 服务器双行下拉选项 */
const serverSelectOptions = computed(() => createServerSelectOptions(props.servers));

/** 同步方式双行下拉选项 */
const syncModeSelectOptions = computed(() =>
  SYNC_MODE_OPTIONS.map((item) =>
    createTwoLineSelectOption({
      value: item.value,
      title: item.label,
      description: item.desc,
    })
  )
);

/** 根据所选服务器过滤可选门户锚点目标 */
const getAnchorOptionsForServer = (serverId?: number) => {
  if (!serverId) return [];
  const filtered = frontendTargets.value.filter((item) => item.serverId === serverId);
  return createPortalAnchorSelectOptions(filtered);
};

/** 查找目标用于目录映射实时示例 */
const findTarget = (targetId?: number | null) =>
  targetId ? frontendTargets.value.find((item) => item.id === targetId) || null : null;

/** 目录相对路径映射示例预览 */
const mappingPreviewText = computed(() => {
  if (formState.stages.length < 2) return '';
  const st0 = formState.stages[0];
  const st1 = formState.stages[1];
  const fromRoot = (
    st0?.scopeMode === 'anchor' ? findTarget(st0.anchorTargetId)?.deployRoot : st0?.baseDeployRoot
  )?.replace(/\/+$/, '');
  const toRoot = (
    st1?.scopeMode === 'anchor' ? findTarget(st1.anchorTargetId)?.deployRoot : st1?.baseDeployRoot
  )?.replace(/\/+$/, '');
  if (!fromRoot || !toRoot) return '';
  return `示例映射：${st0.envLabel} 微应用 ${fromRoot}/micro-a → 自动同步至 ${st1.envLabel} ${toRoot}/micro-a（免手工建目标）`;
});

const resetFormFromProps = () => {
  if (props.pipeline) {
    formState.name = props.pipeline.name;
    formState.description = props.pipeline.description || '';
    formState.enabled = props.pipeline.enabled !== false;
    formState.stages = props.pipeline.stages.map((st, idx) => ({
      id: st.id,
      envLabel: st.envLabel,
      scopeMode: st.scopeMode || (st.anchorTargetId ? 'anchor' : 'server'),
      baseDeployRoot: st.baseDeployRoot || '',
      serverId: st.serverId,
      anchorTargetId: st.anchorTargetId ?? null,
      syncMode: idx === 0 ? 'artifactSync' : st.syncMode || 'artifactSync',
    }));
    return;
  }
  formState.name = '';
  formState.description = '';
  formState.enabled = true;
  formState.stages = [
    { envLabel: 'SIT', scopeMode: 'server', baseDeployRoot: '', serverId: undefined, anchorTargetId: null, syncMode: 'artifactSync' },
    { envLabel: 'UAT', scopeMode: 'server', baseDeployRoot: '', serverId: undefined, anchorTargetId: null, syncMode: 'artifactSync' },
  ];
};

watch(
  () => [props.open, props.pipeline?.id],
  ([isOpen]) => {
    if (isOpen) resetFormFromProps();
  },
  { immediate: true }
);

const handleServerChange = (stage: StageDraft, serverId: number) => {
  stage.serverId = serverId;
  const candidates = frontendTargets.value.filter((item) => item.serverId === serverId);
  const preferredMain = candidates.find((item) => item.applicationKind === 'main') || candidates[0];
  const srv = props.servers.find((s) => Number(s.id) === Number(serverId));
  stage.baseDeployRoot = inferLocalServerBaseRoot(srv, props.targets).recommendedRoot;
  stage.anchorTargetId = stage.scopeMode === 'anchor' ? preferredMain?.id ?? null : null;
};

const addStage = () => {
  const used = new Set(formState.stages.map((s) => s.envLabel.toUpperCase()));
  const nextLabel = PRESET_ENV_LABELS.find((item) => !used.has(item)) || `ENV-${formState.stages.length + 1}`;
  formState.stages.push({
    envLabel: nextLabel,
    scopeMode: 'server',
    baseDeployRoot: '',
    serverId: undefined,
    anchorTargetId: null,
    syncMode: 'artifactSync',
  });
};

const removeStage = (index: number) => {
  if (formState.stages.length <= 2) {
    message.warning('编排链路至少需要保留 2 个环境阶段');
    return;
  }
  formState.stages.splice(index, 1);
};

const handleSubmit = () => {
  const name = formState.name.trim();
  if (!name) {
    message.warning('请输入编排链路名称');
    return;
  }
  if (formState.stages.length < 2) {
    message.warning('至少需要配置 2 个环境阶段');
    return;
  }
  for (let i = 0; i < formState.stages.length; i += 1) {
    const st = formState.stages[i];
    if (!st.envLabel.trim()) {
      message.warning(`请填写第 ${i + 1} 个阶段的环境名称`);
      return;
    }
    if (!st.serverId) {
      message.warning(`请为阶段「${st.envLabel}」选择部署服务器`);
      return;
    }
    if (st.scopeMode === 'anchor' && !st.anchorTargetId) {
      message.warning(`请为阶段「${st.envLabel}」选择门户主应用锚点`);
      return;
    }
    if (st.scopeMode === 'root' && !st.baseDeployRoot.trim()) {
      message.warning(`请为阶段「${st.envLabel}」填写基准部署目录`);
      return;
    }
  }
  emit('save', {
    name,
    description: formState.description.trim(),
    enabled: formState.enabled,
    stages: formState.stages.map((st, idx) => ({
      id: st.id || undefined,
      envLabel: st.envLabel.trim(),
      scopeMode: st.scopeMode,
      baseDeployRoot: st.baseDeployRoot.trim(),
      serverId: Number(st.serverId),
      anchorTargetId: st.anchorTargetId ? Number(st.anchorTargetId) : null,
      syncMode: idx === 0 ? 'artifactSync' : st.syncMode,
    })),
  });
};
</script>

<template>
  <a-drawer
    v-model:open="visible"
    :title="pipeline ? '编辑发布编排链路' : '新建发布编排链路'"
    :width="640"
    :destroy-on-close="false"
  >
    <a-form layout="vertical">
      <a-form-item label="编排链路名称" required>
        <a-input v-model:value="formState.name" placeholder="例如：核心门户 SIT → UAT 同步链路" />
      </a-form-item>
      <a-form-item label="备注说明">
        <a-input v-model:value="formState.description" placeholder="可选：说明适用项目范围或发版约定" />
      </a-form-item>

      <a-divider orientation="left">环境阶段与门户锚点（按晋级顺序排列）</a-divider>

      <div
        v-for="(stage, index) in formState.stages"
        :key="index"
        class="pipeline-config-stage-card"
      >
        <div class="pipeline-config-stage-head">
          <span>阶段 {{ index + 1 }}{{ index === 0 ? '（起始源环境）' : `（由 ${formState.stages[index - 1]?.envLabel || `阶段 ${index}`} 同步至此）` }}</span>
          <a-button
            v-if="formState.stages.length > 2"
            type="text"
            danger
            size="small"
            @click="removeStage(index)"
          >
            <template #icon><DeleteOutlined /></template>
            移除
          </a-button>
        </div>

        <a-row :gutter="12">
          <a-col :span="8">
            <a-form-item label="环境名称" required style="margin-bottom: 10px">
              <a-input v-model:value="stage.envLabel" placeholder="如 SIT / UAT" />
            </a-form-item>
          </a-col>
          <a-col :span="16">
            <a-form-item label="部署服务器" required style="margin-bottom: 10px">
              <a-select
                :value="stage.serverId"
                placeholder="请选择服务器"
                show-search
                option-filter-prop="searchKey"
                option-label-prop="title"
                :class="YUYAN_SELECT_CLASS"
                :popup-class-name="YUYAN_SELECT_DROPDOWN_CLASS"
                :list-item-height="56"
                :list-height="280"
                :options="serverSelectOptions"
                @change="(val: any) => handleServerChange(stage, Number(val))"
              />
            </a-form-item>
          </a-col>
        </a-row>

        <a-form-item label="应用纳管范围" style="margin-bottom: 10px">
          <a-segmented
            v-model:value="stage.scopeMode"
            block
            size="small"
            :options="STAGE_SCOPE_MODE_OPTIONS.map((opt) => ({ label: opt.label, value: opt.value }))"
          />
        </a-form-item>

        <a-form-item
          v-if="stage.scopeMode === 'anchor'"
          label="门户主应用锚点（自动按相对路径映射下属微应用）"
          required
          style="margin-bottom: 10px"
        >
          <a-select
            :value="stage.anchorTargetId ?? undefined"
            :disabled="!stage.serverId"
            placeholder="请先选择服务器，再选择门户主应用目标"
            show-search
            option-filter-prop="searchKey"
            option-label-prop="title"
            :class="YUYAN_SELECT_CLASS"
            :popup-class-name="YUYAN_SELECT_DROPDOWN_CLASS"
            :list-item-height="56"
            :list-height="280"
            :options="getAnchorOptionsForServer(stage.serverId)"
            @change="(val: any) => { stage.anchorTargetId = Number(val); }"
          />
        </a-form-item>

        <a-form-item
          v-else
          :label="`基准部署根目录（${stage.scopeMode === 'root' ? '必填' : '可选，用于相对路径自动推导与免配派生'}）`"
          :required="stage.scopeMode === 'root'"
          style="margin-bottom: 10px"
        >
          <a-input
            v-model:value="stage.baseDeployRoot"
            :disabled="!stage.serverId"
            placeholder="例如 /home/app/frontend/html 或 /opt/yuyan/html"
          />
        </a-form-item>

        <a-form-item v-if="index > 0" label="默认同步方式" style="margin-bottom: 0">
          <a-select
            v-model:value="stage.syncMode"
            option-label-prop="title"
            :class="YUYAN_SELECT_CLASS"
            :popup-class-name="YUYAN_SELECT_DROPDOWN_CLASS"
            :list-item-height="56"
            :list-height="280"
            :options="syncModeSelectOptions"
          />
        </a-form-item>
      </div>

      <a-button type="dashed" block @click="addStage">
        <template #icon><PlusOutlined /></template>
        添加下游环境阶段（如 PROD）
      </a-button>

      <div v-if="mappingPreviewText" class="pipeline-mapping-preview">
        {{ mappingPreviewText }}
      </div>
    </a-form>

    <template #footer>
      <div style="display: flex; justify-content: flex-end; gap: 8px">
        <YButton @click="visible = false">取消</YButton>
        <YButton type="primary" :loading="saving" @click="handleSubmit">保存编排</YButton>
      </div>
    </template>
  </a-drawer>
</template>

<style scoped lang="less">
@import '../style.less';
</style>
