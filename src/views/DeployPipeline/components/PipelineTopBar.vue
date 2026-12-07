<script setup lang="ts">
import { computed, h, nextTick, ref, watch } from 'vue';
import { Modal } from 'ant-design-vue';
import {
  CheckOutlined,
  CloseOutlined,
  CloudSyncOutlined,
  DeleteOutlined,
  DeploymentUnitOutlined,
  DownOutlined,
  EditOutlined,
  ExclamationCircleOutlined,
  FileAddOutlined,
  LockOutlined,
  MoreOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons-vue';
import { YButton } from '@yss-ui/components/lite';
import type { DeployPipeline } from '@/api/deployPipeline';
import type { PipelinePermissions } from '@/views/NginxDeploy/hooks/pipelinePermissionPolicy';
import { PIPELINE_TEMPLATES } from '../constant';
import DisabledTip from '@/components/DisabledTip/index.vue';
import { NO_PERMISSION_REASON } from '@/utils/rolePermission';
import type { PipelineMetaDraft, PipelineTemplateKey } from '../types';

defineOptions({ name: 'PipelineTopBar' });

const props = defineProps<{
  loading: boolean;
  saving: boolean;
  pipelines: DeployPipeline[];
  activePipeline: DeployPipeline | null;
  activePipelineId: number | null;
  editable: boolean;
  isCreatingNew: boolean;
  isDirty: boolean;
  meta: PipelineMetaDraft;
  pendingCount: number;
  toEnvLabel: string;
  /** 当前画布节点环境名称序列（用于文档标题副标实时概览） */
  stageLabels?: string[];
  /** 当前账号的编排权限（缺省视为可写） */
  permissions?: PipelinePermissions;
}>();

const canEdit = computed(() => props.permissions?.canEdit ?? true);
const canDeletePipeline = computed(() => props.permissions?.canDeletePipeline ?? true);
const canPromote = computed(() => props.permissions?.canPromote ?? true);
const isReadonly = computed(() => Boolean(props.permissions?.readonly));
/** 写操作无权限时的统一 tooltip（置灰不隐藏） */
const editDeniedReason = computed(() => (canEdit.value ? '' : NO_PERMISSION_REASON));
const promoteDeniedReason = computed(() => (canPromote.value ? '' : NO_PERMISSION_REASON));

const emit = defineEmits<{
  (e: 'selectPipeline', pipelineId: number): void;
  (e: 'updateName', name: string): void;
  (e: 'refresh'): void;
  (e: 'enterEdit'): void;
  (e: 'cancelEdit'): void;
  (e: 'saveDraft'): void;
  (e: 'deletePipeline'): void;
  (e: 'createFromTemplate', key: PipelineTemplateKey): void;
  (e: 'createBlank'): void;
  (e: 'openAutoGenerate'): void;
  (e: 'quickSyncAll'): void;
}>();

const isEditingTitle = ref(false);
const titleBeforeEdit = ref('');
const titleInputRef = ref<HTMLInputElement | null>(null);

/** 退出编排态时自动退出标题编辑态 */
watch(
  () => props.editable,
  (editable) => {
    if (!editable) {
      isEditingTitle.value = false;
    }
  }
);

/** 进入无边框文档标题的行内自适应编辑态 */
const startEditTitle = async () => {
  if (!props.editable) return;
  titleBeforeEdit.value = props.meta.name || '';
  isEditingTitle.value = true;
  await nextTick();
  titleInputRef.value?.focus();
  titleInputRef.value?.select();
};

/** 确认标题修改 */
const commitTitleEdit = () => {
  isEditingTitle.value = false;
};

/** 按 Escape 撤销本次行内标题修改 */
const cancelTitleEdit = () => {
  emit('updateName', titleBeforeEdit.value);
  isEditingTitle.value = false;
};

/** 处理行内标题输入 */
const handleTitleInput = (event: Event) => {
  const target = event.target as HTMLInputElement | null;
  emit('updateName', target?.value ?? '');
};

/** 当前编排文档副标概览（实时反映画布阶段流转） */
const docSubtitle = computed(() => {
  const labels = (props.stageLabels || []).map((item) => item.trim()).filter(Boolean);
  if (labels.length > 0) {
    return `${labels.join(' → ')} · ${labels.length} 个环境阶段`;
  }
  return '从左侧资产库拖入节点或点击快速添加开始编排';
});

/** 运维态：当前链路阶段链（SIT › UAT 小标签） */
const activeStageLabels = computed(() =>
  (props.activePipeline?.stages || []).map((stage) => stage.envLabel?.trim()).filter(Boolean) as string[]
);
const activeFlowText = computed(() => activeStageLabels.value.join(' → '));

/* ---------------- 链路切换器（标题即切换器，长名称不再被下拉框截断） ---------------- */
const switcherOpen = ref(false);
const switcherKeyword = ref('');
const switcherSearchRef = ref<{ focus: () => void } | null>(null);

/** 打开切换器时清空关键字并聚焦搜索框 */
watch(switcherOpen, async (open) => {
  if (!open) return;
  switcherKeyword.value = '';
  await nextTick();
  switcherSearchRef.value?.focus();
});

/** 按名称 / 环境链 / 描述模糊过滤链路 */
const filteredPipelines = computed(() => {
  const keyword = switcherKeyword.value.trim().toLowerCase();
  return props.pipelines
    .map((p) => ({
      id: p.id,
      name: p.name,
      flow: p.stages.map((s) => s.envLabel).join(' → '),
      description: p.description || '',
    }))
    .filter((item) => !keyword || `${item.name} ${item.flow} ${item.description}`.toLowerCase().includes(keyword));
});

/** 选中某条链路 */
const handleSwitchPipeline = (pipelineId: number) => {
  switcherOpen.value = false;
  if (pipelineId !== props.activePipelineId) emit('selectPipeline', pipelineId);
};

/* ---------------- 危险操作：二次确认删除 ---------------- */
/** 「更多」菜单中的删除：弹出二次确认，明确告知影响范围 */
const confirmDeletePipeline = () => {
  if (!props.activePipeline || !canDeletePipeline.value) return;
  Modal.confirm({
    title: '删除发布编排链路',
    icon: h(ExclamationCircleOutlined),
    content: h('div', { class: 'pipeline-delete-confirm' }, [
      h('p', { class: 'pipeline-delete-confirm__name' }, props.activePipeline.name),
      h(
        'p',
        { class: 'pipeline-delete-confirm__hint' },
        '删除后链路编排与画布布局不可恢复；已自动派生的下游微应用目标与线上站点均会保留并转为普通目标。'
      ),
    ]),
    okText: '确认删除',
    // 删除整条链路不可恢复：主危险 = 实心红底；放弃修改类确认才用浅红的次危险（okType: 'danger'）
    okType: 'primary',
    okButtonProps: { danger: true },
    cancelText: '取消',
    onOk: () => emit('deletePipeline'),
  });
};
</script>

<template>
  <header class="pipeline-topbar" :class="{ 'is-editing': editable }">
    <div class="pipeline-topbar__left">
      <a-tooltip title="发布编排 · Visual Pipeline" placement="bottomLeft">
        <span class="pipeline-topbar__orb">
          <DeploymentUnitOutlined />
        </span>
      </a-tooltip>

      <!-- 编排态：无边框文档标题 + 点击即原地自适应编辑 -->
      <div v-if="editable" class="pipeline-doc-header">
        <div class="pipeline-doc-header__title-row">
          <div v-if="isEditingTitle" class="pipeline-doc-title-editor">
            <span class="pipeline-doc-title-sizer" aria-hidden="true">
              {{ meta.name || '输入编排链路名称（如 核心门户 SIT → UAT）' }}
            </span>
            <input
              ref="titleInputRef"
              :value="meta.name"
              type="text"
              class="pipeline-doc-title-input"
              placeholder="输入编排链路名称（如 核心门户 SIT → UAT）"
              maxlength="120"
              @input="handleTitleInput"
              @blur="commitTitleEdit"
              @keydown.enter.prevent="commitTitleEdit"
              @keydown.esc.prevent="cancelTitleEdit"
            />
          </div>

          <button
            v-else
            type="button"
            class="pipeline-doc-title-trigger"
            :class="{ 'is-empty': !meta.name.trim() }"
            :title="meta.name.trim() ? `${meta.name}（点击重命名）` : '点击输入编排链路名称'"
            @click="startEditTitle"
          >
            <span class="pipeline-doc-title-text">
              {{ meta.name.trim() || '未命名编排链路' }}
            </span>
            <EditOutlined class="pipeline-doc-title-icon" />
          </button>

          <span class="pipeline-mode-pill is-editing">
            <span>{{ isCreatingNew ? '新建草稿' : '编排中' }}</span>
          </span>

          <span v-if="isDirty" class="pipeline-dirty-indicator" title="当前画布存在未保存更改">
            <i class="dirty-dot" />
            <span>未保存</span>
          </span>
        </div>

        <div class="pipeline-doc-header__sub" :title="docSubtitle">
          {{ docSubtitle }}
        </div>
      </div>

      <!-- 运维态：标题即链路切换器 + 阶段链标签 + 描述副标 -->
      <div v-else class="pipeline-heading">
        <div class="pipeline-heading__title-row">
          <a-popover
            v-if="pipelines.length > 0"
            v-model:open="switcherOpen"
            trigger="click"
            placement="bottomLeft"
            :arrow="false"
            :align="{ offset: [0, 6] }"
            overlay-class-name="pipeline-switcher-popover"
          >
            <button
              type="button"
              class="pipeline-heading__switcher"
              :title="activePipeline ? `${activePipeline.name}（点击切换链路）` : '选择发布编排链路'"
            >
              <span class="pipeline-heading__title" :class="{ 'is-empty': !activePipeline }">
                {{ activePipeline?.name || '选择发布编排链路' }}
              </span>
              <DownOutlined class="pipeline-heading__chevron" :class="{ 'is-open': switcherOpen }" />
            </button>
            <template #content>
              <div class="pipeline-switcher">
                <a-input
                  ref="switcherSearchRef"
                  v-model:value="switcherKeyword"
                  allow-clear
                  size="small"
                  placeholder="搜索链路名称 / 环境 / 描述"
                  class="pipeline-switcher__search"
                >
                  <template #prefix><SearchOutlined /></template>
                </a-input>
                <div class="pipeline-switcher__list">
                  <button
                    v-for="item in filteredPipelines"
                    :key="item.id"
                    type="button"
                    class="pipeline-switcher__item"
                    :class="{ 'is-active': item.id === activePipelineId }"
                    :title="[item.name, item.description].filter(Boolean).join('\n')"
                    @click="handleSwitchPipeline(item.id)"
                  >
                    <span class="pipeline-switcher__item-name">{{ item.name }}</span>
                    <span class="pipeline-switcher__item-meta">
                      <span class="flow">{{ item.flow || '未配置阶段' }}</span>
                      <span v-if="item.description" class="desc">· {{ item.description }}</span>
                    </span>
                    <CheckOutlined v-if="item.id === activePipelineId" class="pipeline-switcher__item-check" />
                  </button>
                  <div v-if="filteredPipelines.length === 0" class="pipeline-switcher__empty">无匹配的编排链路</div>
                </div>
              </div>
            </template>
          </a-popover>
          <span v-else class="pipeline-heading__title is-empty">暂无发布编排链路</span>

          <a-tooltip v-if="activeStageLabels.length > 0" :title="`${activeFlowText} · ${activeStageLabels.length} 个环境阶段`">
            <span class="pipeline-heading__chain">
              <template v-for="(label, index) in activeStageLabels" :key="`${label}-${index}`">
                <span v-if="index > 0" class="chain-sep">›</span>
                <span class="chain-chip" :class="{ 'is-source': index === 0, 'is-terminal': index === activeStageLabels.length - 1 }">
                  {{ label }}
                </span>
              </template>
            </span>
          </a-tooltip>

          <a-tag v-if="isReadonly" class="pipeline-topbar__readonly" :bordered="false" :title="permissions?.readonlyReason">
            <LockOutlined />只读
          </a-tag>
        </div>

        <a-tooltip
          v-if="activePipeline?.description"
          :title="activePipeline.description"
          placement="bottomLeft"
          :mouse-enter-delay="0.3"
          overlay-class-name="pipeline-desc-tooltip"
        >
          <div class="pipeline-heading__desc">{{ activePipeline.description }}</div>
        </a-tooltip>
        <div v-else class="pipeline-heading__desc is-muted">
          {{ activePipeline ? '发布编排 · 暂无链路描述' : '发布编排 · 选择或新建一条链路开始' }}
        </div>
      </div>
    </div>

    <div class="pipeline-topbar__right">
      <template v-if="editable">
        <YButton :disabled="saving" @click="emit('cancelEdit')">
          <template #icon><CloseOutlined /></template>
          取消
        </YButton>
        <YButton type="primary" :loading="saving" @click="emit('saveDraft')">
          <template #icon><CheckOutlined /></template>
          保存编排
        </YButton>
      </template>

      <template v-else>
        <!-- 唯一主操作 -->
        <DisabledTip v-if="activePipeline && pendingCount > 0" :reason="promoteDeniedReason" placement="bottom">
          <YButton
            type="primary"
            class="pipeline-topbar__sync-btn"
            :disabled="!canPromote"
            @click="emit('quickSyncAll')"
          >
            <template #icon><CloudSyncOutlined /></template>
            一键同步至 {{ toEnvLabel }}
            <span class="sync-count">{{ pendingCount }}</span>
          </YButton>
        </DisabledTip>

        <!-- 常用工具：图标按钮组 -->
        <div class="pipeline-topbar__icon-group" role="group" aria-label="画布工具">
          <a-tooltip title="刷新数据">
            <YButton class="icon-btn" :loading="loading" aria-label="刷新数据" @click="emit('refresh')">
              <template #icon><ReloadOutlined /></template>
            </YButton>
          </a-tooltip>
          <DisabledTip v-if="activePipeline && !canEdit" :reason="editDeniedReason" placement="bottom">
            <YButton class="icon-btn" aria-label="编辑画布" disabled>
              <template #icon><EditOutlined /></template>
            </YButton>
          </DisabledTip>
          <a-tooltip v-else-if="activePipeline" title="编辑画布">
            <YButton class="icon-btn" aria-label="编辑画布" @click="emit('enterEdit')">
              <template #icon><EditOutlined /></template>
            </YButton>
          </a-tooltip>
        </div>

        <!-- 创建类操作合并 -->
        <DisabledTip v-if="!canEdit" :reason="editDeniedReason" placement="bottom">
          <YButton class="pipeline-topbar__create-btn" disabled>
            <template #icon><PlusOutlined /></template>
            新建
            <DownOutlined class="btn-caret" />
          </YButton>
        </DisabledTip>
        <a-dropdown v-else trigger="click" placement="bottomRight" overlay-class-name="pipeline-create-dropdown">
          <YButton class="pipeline-topbar__create-btn">
            <template #icon><PlusOutlined /></template>
            新建
            <DownOutlined class="btn-caret" />
          </YButton>
          <template #overlay>
            <a-menu>
              <a-menu-item key="auto-generate" @click="emit('openAutoGenerate')">
                <div class="create-item is-recommended">
                  <ThunderboltOutlined class="create-item__icon" />
                  <div>
                    <div class="create-item__title">一键智能生成<span class="create-item__badge">推荐</span></div>
                    <div class="create-item__desc">选定服务器与目录规则，自动合并整服前端与微应用</div>
                  </div>
                </div>
              </a-menu-item>
              <a-menu-divider />
              <a-menu-item-group title="从模板创建">
                <a-menu-item v-for="tpl in PIPELINE_TEMPLATES" :key="tpl.key" @click="emit('createFromTemplate', tpl.key)">
                  <div class="create-item">
                    <DeploymentUnitOutlined class="create-item__icon" />
                    <div>
                      <div class="create-item__title">{{ tpl.title }}</div>
                      <div class="create-item__desc">{{ tpl.subtitle }}</div>
                    </div>
                  </div>
                </a-menu-item>
              </a-menu-item-group>
              <a-menu-divider />
              <a-menu-item key="blank" @click="emit('createBlank')">
                <div class="create-item">
                  <FileAddOutlined class="create-item__icon" />
                  <div>
                    <div class="create-item__title">空白画布</div>
                    <div class="create-item__desc">从左侧资产库拖入节点并自定义连线</div>
                  </div>
                </div>
              </a-menu-item>
            </a-menu>
          </template>
        </a-dropdown>

        <!-- 危险 / 低频操作收进「更多」 -->
        <DisabledTip v-if="activePipeline && !canEdit" :reason="editDeniedReason" placement="bottomRight">
          <YButton class="icon-btn pipeline-topbar__more-btn" aria-label="更多操作" disabled>
            <template #icon><MoreOutlined /></template>
          </YButton>
        </DisabledTip>
        <a-dropdown v-else-if="activePipeline" trigger="click" placement="bottomRight">
          <YButton class="icon-btn pipeline-topbar__more-btn" aria-label="更多操作">
            <template #icon><MoreOutlined /></template>
          </YButton>
          <template #overlay>
            <a-menu>
              <a-menu-item key="delete" danger :disabled="!canDeletePipeline" @click="confirmDeletePipeline">
                <a-tooltip :title="canDeletePipeline ? undefined : permissions?.deleteReason" placement="left">
                  <span class="more-item">
                    <DeleteOutlined />
                    <span>删除此链路…</span>
                  </span>
                </a-tooltip>
              </a-menu-item>
            </a-menu>
          </template>
        </a-dropdown>
      </template>
    </div>
  </header>
</template>
