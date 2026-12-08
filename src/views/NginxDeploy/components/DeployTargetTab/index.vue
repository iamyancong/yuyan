<script setup lang="ts">
import { computed, ref } from 'vue';
import { YTable } from '@yss-ui/components/lite';
import type { YTableActionConfig, YTableColumn } from '@yss-ui/components/lite';
import type { DeployTarget } from '@/api/deploy';
import { vFastTip } from '@/utils/fastTooltip';
import type { TargetFilterForm } from '../../types';
import { targetColumns } from '../../constant';
import NginxProjectNameCell from '../NginxProjectNameCell/index.vue';
import DeployTargetRuntimeCell from '../DeployTargetRuntimeCell/index.vue';
import DeployServerCell from '../DeployServerCell/index.vue';
import DeployTargetSiteSummaryCell from '../DeployTargetSiteSummaryCell/index.vue';
import RowActionBar from '../RowActionBar/index.vue';
import { TARGET_ROW_ACTION_PRESENTATION } from '../RowActionBar/presentation';
import type { RowActionButton } from '../RowActionBar/rowActionLayout';
import DeployTargetFilterBar from './components/DeployTargetFilterBar.vue';
import { useNginxDeployContext } from '../../hooks/useNginxDeployContext';
import { filterTargetsByManagedVisibility } from '../../hooks/pipelineMatrixPolicy';
import {
  TARGET_TABLE_CELL_CONFIG,
  TARGET_TABLE_HEADER_HEIGHT,
  TARGET_TABLE_MIN_HEIGHT,
  TARGET_TABLE_VIRTUAL_X_CONFIG,
  TARGET_TABLE_VIRTUAL_Y_CONFIG,
} from './targetTablePolicy';
import { useDeployTargetTab } from './hooks/useDeployTargetTab';

defineOptions({ name: 'DeployTargetTab' });

/** 下拉选项 */
interface SelectOption {
  label: any;
  value: string | number;
  title?: string;
  searchKey?: string;
}

/** 部署目标 Tab 属性 */
interface DeployTargetTabProps {
  active?: boolean;
  loading: boolean;
  targets: DeployTarget[];
  filterForm: TargetFilterForm;
  branchOptions: SelectOption[];
  serverOptions: SelectOption[];
  /** Nginx 实例筛选项（#47） */
  instanceOptions?: SelectOption[];
  actionConfig: YTableActionConfig;
}

const props = defineProps<DeployTargetTabProps>();
const emit = defineEmits<{
  (e: 'update:filterForm', value: TargetFilterForm): void;
  (e: 'search', forceRefresh?: boolean): void;
  (e: 'reset'): void;
  (e: 'openProgress', target: DeployTarget): void;
  (e: 'bindInstance', target: DeployTarget): void;
}>();

const activeRef = computed(() => props.active !== false);
const loadingRef = computed(() => props.loading);
const { projectType } = useNginxDeployContext();

/** 是否展开编排自动派生的托管目标（默认折叠不刷屏） */
const showManagedTargets = ref(false);
const managedFilterResult = computed(() =>
  filterTargetsByManagedVisibility(props.targets || [], showManagedTargets.value)
);
const displayTargets = computed(() => managedFilterResult.value.visibleTargets);
const hiddenManagedCount = computed(() => managedFilterResult.value.hiddenManagedCount);

const { tableAreaRef, tableHeight, getRowMeta } = useDeployTargetTab({
  active: activeRef,
  loading: loadingRef,
  displayTargets,
});

/** 传递最新的筛选表单数据。 */
const handleFilterFormUpdate = (val: TargetFilterForm) => emit('update:filterForm', val);
const handleUpdateManagedVisibility = (val: boolean) => { showManagedTargets.value = val; };
const handleSearch = (forceRefresh?: boolean) => emit('search', forceRefresh);
const handleBindInstance = (target: DeployTarget) => emit('bindInstance', target);
const handleOpenProgress = (target: DeployTarget) => emit('openProgress', target);

/** 为「查看进度」及其加载图标、同一行的图标按钮和单元格内边距预留空间。 */
const ACTION_COLUMN_WIDTH = 200;
const rowActionButtons = computed<RowActionButton[]>(() =>
  (props.actionConfig.buttons || []).map((btn: any) => ({
    ...btn,
    ...(TARGET_ROW_ACTION_PRESENTATION[btn.key] || { variant: 'menu' }),
  }))
);

const tableColumns = computed<YTableColumn[]>(() => {
  const commonExcludedFields = ['nginxInstanceName', 'listenPort', 'nginxServerName'];
  const excludedFields = projectType.value === 'backend'
    ? [...commonExcludedFields, 'siteSummary', 'nginxConfPath', 'uploadStrategy', 'preserveSubDirs', 'projectType']
    : projectType.value === 'frontend'
      ? [...commonExcludedFields, 'projectType']
      : commonExcludedFields;
  const dataColumns = targetColumns
    .filter((col) => !excludedFields.includes(col.field || ''))
    .map((col) => ({ ...col }));
  const last = dataColumns[dataColumns.length - 1];
  if (last) {
    delete last.width;
    last.minWidth = last.minWidth || 120;
  }
  return [
    ...dataColumns,
    {
      field: 'rowActions',
      title: '操作',
      width: ACTION_COLUMN_WIDTH,
      fixed: 'right',
      align: 'center',
      showOverflow: false,
      slots: { default: 'rowActions' },
    },
  ];
});

const ROW_CONFIG = { keyField: 'id', useKey: true } as const;
</script>

<template>
  <div class="nginx-deploy-tab-pane">
    <DeployTargetFilterBar
      :loading="loading"
      :filter-form="filterForm"
      :branch-options="branchOptions"
      :server-options="serverOptions"
      :instance-options="projectType === 'backend' ? [] : instanceOptions || []"
      :show-instance-filter="projectType !== 'backend'"
      :show-managed-targets="showManagedTargets"
      :hidden-managed-count="hiddenManagedCount"
      @update:filter-form="handleFilterFormUpdate"
      @update:show-managed-targets="handleUpdateManagedVisibility"
      @search="handleSearch"
      @reset="emit('reset')"
    />
    <div ref="tableAreaRef" class="nginx-deploy-table-area">
      <YTable
        :data="displayTargets"
        :columns="tableColumns"
        :auto-flex-column="false"
        :loading="loading"
        :max-height="tableHeight"
        :min-height="TARGET_TABLE_MIN_HEIGHT"
        :cell-config="TARGET_TABLE_CELL_CONFIG"
        :header-height="TARGET_TABLE_HEADER_HEIGHT"
        :row-config="ROW_CONFIG"
        :virtual-x-config="TARGET_TABLE_VIRTUAL_X_CONFIG"
        :virtual-y-config="TARGET_TABLE_VIRTUAL_Y_CONFIG"
        :pageable="false"
        size="small"
        id="nginx-deploy-targets"
      >
        <template #projectName="{ row }">
          <NginxProjectNameCell :record="row" :site-meta="getRowMeta(row).siteMeta" show-access-status />
        </template>
        <template #serverName="{ row }">
          <DeployServerCell :server-name="row.serverName" :server-host="row.serverHost" />
        </template>
        <template #siteSummary="{ row }">
          <DeployTargetSiteSummaryCell
            :target="row"
            :site-meta="getRowMeta(row).siteMeta"
            :route-tip="getRowMeta(row).routeTip"
            :instance-pill-tip="getRowMeta(row).instancePillTip"
            @bind-instance="handleBindInstance"
          />
        </template>
        <template #defaultBranch="{ row }">
          <a-tag v-fast-tip="getRowMeta(row).branchTip" class="branch-tag">{{ getRowMeta(row).branchTip }}</a-tag>
        </template>
        <template #rowActions="{ row }">
          <RowActionBar :buttons="rowActionButtons" :scope="getRowMeta(row).actionScope" />
        </template>
        <template #runtimeStatus="{ row }">
          <DeployTargetRuntimeCell :record="row" @click="handleOpenProgress(row)" />
        </template>
      </YTable>
    </div>
  </div>
</template>

<style scoped lang="less">
@import './style.less';
</style>
