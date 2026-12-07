<script setup lang="ts">
import { defineAsyncComponent, ref } from 'vue';
import { YssFormily } from '@yss-ui/components/lite';
import type { NginxInstancePayload } from '@/api/deploy';
import type { NginxRuntimeDrawerEmits, NginxRuntimeDrawerProps } from './constant';
import RuntimeConfigPanel from './RuntimeConfigPanel.vue';
import RuntimeContextBar from './RuntimeContextBar.vue';
import RuntimeFooterBar from './RuntimeFooterBar.vue';
import RuntimeInstanceNavigator from './RuntimeInstanceNavigator.vue';
import RuntimePathPreview from './RuntimePathPreview.vue';
import ExistingNginxDiscovery from './components/ExistingNginxDiscovery/index.vue';
import NginxRuntimeEmptyState from './components/NginxRuntimeEmptyState/index.vue';
import { useNginxRuntimeDrawerView } from './hooks/useNginxRuntimeDrawerView';

/** 仅在有初始化/操作进度时才异步拉取包含 Monaco 的进度面板，阻断首开 bundle 污染 */
const RuntimeProgressPanel = defineAsyncComponent(() => import('./RuntimeProgressPanel.vue'));
/** 归档站点选择弹窗按需异步加载 */
const ArchiveSiteSelectionModal = defineAsyncComponent(() => import('./components/ArchiveSiteSelectionModal/index.vue'));
/** 存储与备份治理抽屉按需异步加载 */
const StorageGovernanceDrawer = defineAsyncComponent(() => import('../StorageGovernanceDrawer/index.vue'));

defineOptions({ name: 'NginxRuntimeDrawer' });

const props = defineProps<NginxRuntimeDrawerProps>();
const emit = defineEmits<NginxRuntimeDrawerEmits>();

const {
  activeInstance,
  activeInstanceTypeLabel,
  canDownloadArchive,
  canManagedOperate,
  canOperate,
  computedInstanceFormSchema,
  formModel,
  hasManagedInstance,
  hasProgress,
  hasServer,
  initialized,
  instanceFormTitle,
  instanceFormModel,
  instanceFormVisible,
  instanceOptions,
  isManagedInstance,
  monacoReadonlyOptions,
  pathPreviewTip,
  pathRows,
  progressLogContent,
  serverOptions,
  statusColor,
  statusLabel,
  title,
  versionLabel,
  versionTooltip,
  upgradePending,
  visible,
} = useNginxRuntimeDrawerView(props, emit);

/** Nginx 实例 Formily 提交能力。 */
interface NginxInstanceFormRef {
  submit: () => Promise<Partial<NginxInstancePayload>>;
}

/** Nginx 实例编辑表单引用。 */
const instanceFormRef = ref<NginxInstanceFormRef | null>(null);
/** 存储治理抽屉打开态。 */
const storageGovernanceOpen = ref(false);

/** 校验实例表单并提交给业务 Hook。 */
const submitInstanceForm = async () => {
  if (!instanceFormRef.value) return;
  try {
    const values = await instanceFormRef.value.submit();
    const payload = { ...props.instanceForm, ...values } as NginxInstancePayload;
    emit('update:instanceForm', payload);
    emit('saveInstance', payload);
  } catch {
    /** Formily 会在字段旁展示校验反馈。 */
  }
};

/** 将智能发现结果回填到当前实例表单，用户仍可继续手动修改。 */
const applyDiscoveredNginx = (values: Partial<NginxInstancePayload>) => {
  instanceFormModel.value = { ...props.instanceForm, ...values };
};

/** 同步扫描 sudo 选择到实例表单，触发按新条件重新扫描。 */
const updateDiscoverySudo = (value: boolean) => {
  instanceFormModel.value = { ...props.instanceForm, useSudo: value };
};

/** 关闭新增表单并打开扫描识别出的已有实例。 */
const openConnectedNginx = (instanceId: number) => {
  instanceFormVisible.value = false;
  emit('selectInstance', instanceId);
};
</script>

<template>
  <a-drawer
    v-model:open="visible"
    :bodyStyle="{ padding: '0' }"
    :title="title"
    width="min(1180px, 94vw)"
    class="nginx-runtime-drawer"
    root-class-name="nginx-runtime-drawer-root"
    :destroy-on-close="false"
  >
    <a-spin :spinning="loading">
      <div class="nginx-runtime-shell">
        <RuntimeContextBar
          :server="server"
          :active-instance-id="activeInstanceId"
          :active-instance="activeInstance"
          :has-server="hasServer"
          :server-options="serverOptions"
          :instance-options="instanceOptions"
          :active-instance-type-label="activeInstanceTypeLabel"
          :status-label="statusLabel"
          :status-color="statusColor"
          :version-label="versionLabel"
          :version-tooltip="versionTooltip"
          :upgrade-pending="upgradePending"
          @change-server="(value) => emit('changeServer', value)"
          @select-instance="(value) => emit('selectInstance', value)"
        />

        <NginxRuntimeEmptyState
          v-if="!hasServer || instances.length === 0"
          :has-server="hasServer"
          :server="server"
          @create-managed="emit('createInstance', 'managed')"
          @create-external="emit('createInstance', 'external')"
        />

        <div v-else class="nginx-runtime-body">
          <div class="nginx-runtime-body__left">
            <RuntimeInstanceNavigator
              :instances="instances"
              :active-instance-id="activeInstanceId"
              :has-managed-instance="hasManagedInstance"
              @select-instance="(value) => emit('selectInstance', value)"
              @create-instance="(value) => emit('createInstance', value)"
              @edit-instance="emit('editInstance')"
              @delete-instance="emit('deleteInstance')"
            />
          </div>

          <div class="nginx-runtime-body__right">
            <RuntimeConfigPanel
              v-if="isManagedInstance"
              v-model:modelValue="formModel"
              :initialized="initialized"
              :initializing="initializing"
            />
            <RuntimePathPreview
              :is-managed-instance="isManagedInstance"
              :title="isManagedInstance ? '路径预览' : '实例路径与命令'"
              :tip="pathPreviewTip"
              :rows="pathRows"
              :can-download-archive="canDownloadArchive"
              :archive-downloading="archiveDownloading"
              @download-archive="(value) => emit('downloadArchive', value)"
            />
          </div>
        </div>

        <RuntimeProgressPanel
          v-if="hasProgress"
          :progress="progress"
          :content="progressLogContent"
          :monaco-options="monacoReadonlyOptions"
        />
      </div>
    </a-spin>

    <template #footer>
      <RuntimeFooterBar
        :initialized="initialized"
        :initializing="initializing"
        :can-operate="canOperate"
        :can-managed-operate="canManagedOperate"
        :active-instance="activeInstance"
        :action-loading="actionLoading"
        :refresh-script-loading="props.refreshScriptLoading"
        :upgrade-pending="upgradePending"
        @refresh="emit('refresh')"
        @action="(value) => emit('action', value)"
        @refresh-script="emit('refresh-script')"
        @open-storage-governance="storageGovernanceOpen = true"
        @close="visible = false"
        @init="emit('init')"
      />
    </template>
  </a-drawer>

  <a-modal
    v-model:open="instanceFormVisible"
    :title="instanceFormTitle"
    width="min(980px, 96vw)"
    :confirmLoading="instanceSaving"
    :maskClosable="!instanceSaving"
    :closable="!instanceSaving"
    :destroy-on-close="true"
    :bodyStyle="{ maxHeight: 'calc(100vh - 220px)', overflowY: 'auto', padding: '14px 18px 2px' }"
    @ok="submitInstanceForm"
  >
    <YssFormily
      v-if="instanceFormVisible"
      ref="instanceFormRef"
      v-model:modelValue="instanceFormModel"
      :schema="computedInstanceFormSchema"
    >
      <template #nginxDiscovery>
        <ExistingNginxDiscovery
          v-if="instanceFormModel.instanceType === 'external' && instanceFormEditingId === null"
          :server-id="server?.id || 0"
          :server="server"
          :open="instanceFormVisible"
          :use-sudo="Boolean(instanceFormModel.useSudo)"
          @select="applyDiscoveredNginx"
          @update-use-sudo="updateDiscoverySudo"
          @open-connected="openConnectedNginx"
          @edit-server="(value) => emit('editServer', value)"
        />
      </template>
    </YssFormily>
  </a-modal>

  <ArchiveSiteSelectionModal
    :open="archiveSelectionOpen"
    :loading="archiveSelectionLoading"
    :downloading="archiveDownloading"
    :type="archiveSelectionType"
    :config-path="archiveConfigPath"
    :sites="archiveSites"
    :is-managed-instance="isManagedInstance"
    @update:open="(value) => emit('update:archiveSelectionOpen', value)"
    @refresh="emit('refreshArchiveSites')"
    @confirm="(value) => emit('confirmArchiveDownload', value)"
  />

  <StorageGovernanceDrawer
    v-if="storageGovernanceOpen"
    v-model:open="storageGovernanceOpen"
    :instance="activeInstance"
    :server-name="server?.name || server?.host || ''"
  />
</template>

<style scoped lang="less">
@import './style.less';
</style>

<style lang="less">
/* 全局样式覆盖，确保没有继承当前组件 scoped data-v 属性的第三方组件（如 YButton）在暗色模式下能正确渲染 */
html[data-theme='dark'] .nginx-runtime-drawer-root {
  // 1. 默认按钮样式优化（半透明毛玻璃质感，白色/近白色文字）
  .ant-btn:not(.ant-btn-primary):not(.ant-btn-dangerous):not(.ant-btn-text):not(.ant-btn-link) {
    background: rgba(255, 255, 255, 0.08) !important;
    border-color: rgba(255, 255, 255, 0.16) !important;
    color: rgba(255, 255, 255, 0.85) !important;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15) !important;

    &, span, .anticon {
      color: rgba(255, 255, 255, 0.85) !important;
    }

    &:hover:not([disabled]):not(.ant-btn-disabled) {
      background: rgba(255, 255, 255, 0.15) !important;
      border-color: var(--primary-color) !important;
      color: var(--primary-color-text) !important;

      &, span, .anticon {
        color: var(--primary-color-text) !important;
      }
    }

    &:active:not([disabled]):not(.ant-btn-disabled) {
      background: rgba(255, 255, 255, 0.03) !important;
    }
  }

  // 2. 禁用状态按钮优化（提升暗色模式背景下的清晰度与质感）
  .ant-btn[disabled],
  .ant-btn.ant-btn-disabled {
    background: rgba(255, 255, 255, 0.04) !important;
    border-color: rgba(255, 255, 255, 0.08) !important;
    color: rgba(255, 255, 255, 0.3) !important;
    box-shadow: none !important;

    &, span, .anticon {
      color: rgba(255, 255, 255, 0.3) !important;
    }
  }
}
</style>
