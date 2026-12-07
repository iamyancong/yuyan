<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { YTable } from '@yss-ui/components/lite';
import { useTableHeight } from '@yss-ui/hooks';
import type { YTableActionConfig, YTableColumn } from '@yss-ui/components/lite';
import type { DeployTarget } from '@/api/deploy';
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
import { useDeployTabTableLayout } from '../../hooks/useDeployTabTableLayout';
import { filterTargetsByManagedVisibility } from '../../hooks/pipelineMatrixPolicy';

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
  (e: 'search'): void;
  (e: 'reset'): void;
  (e: 'openProgress', target: DeployTarget): void;
  (e: 'bindInstance', target: DeployTarget): void;
}>();

const tableAreaRef = ref<HTMLElement>();
const activeRef = computed(() => props.active !== false);
const { tableHeight: rawTableHeight, recalculateHeight } = useTableHeight(tableAreaRef, {
  minHeight: 240,
  defaultHeight: 420,
});

/** 限制表格最小高度，避免 hook 内部 availableHeight <= minHeight 时 fallback 到 0 的 Bug */
const tableHeight = computed(() => {
  return rawTableHeight.value > 240 ? rawTableHeight.value : 240;
});

useDeployTabTableLayout({
  active: activeRef,
  recalculateHeight,
});

/** 等待视图更新后重新计算表格高度（仅在当前 Tab 激活时执行，避免后台强制回流） */
const recalculateAfterRender = async () => {
  if (!activeRef.value) return;
  await nextTick();
  recalculateHeight();
};

watch([() => props.loading, () => props.targets.length], recalculateAfterRender, { flush: 'post' });

/**
 * 传递最新的筛选表单数据。
 * @param val 筛选表单最新值
 */
const handleFilterFormUpdate = (val: TargetFilterForm) => {
  emit('update:filterForm', val);
};

const { projectType } = useNginxDeployContext();

/** 是否展开编排自动派生的托管目标（默认折叠不刷屏） */
const showManagedTargets = ref(false);
const managedFilterResult = computed(() =>
  filterTargetsByManagedVisibility(props.targets || [], showManagedTargets.value)
);
const displayTargets = computed(() => managedFilterResult.value.visibleTargets);
const hiddenManagedCount = computed(() => managedFilterResult.value.hiddenManagedCount);

const activeColumns = computed(() => {
  const commonExcludedFields = ['nginxInstanceName', 'listenPort', 'nginxServerName'];
  if (projectType.value === 'backend') {
    const excludedFields = [...commonExcludedFields, 'siteSummary', 'nginxConfPath', 'uploadStrategy', 'preserveSubDirs', 'projectType'];
    return targetColumns.filter((col) => !excludedFields.includes(col.field || ''));
  } else if (projectType.value === 'frontend') {
    const excludedFields = [...commonExcludedFields, 'projectType'];
    return targetColumns.filter((col) => !excludedFields.includes(col.field || ''));
  }
  return targetColumns.filter((col) => !commonExcludedFields.includes(col.field || ''));
});
/**
 * 行操作列：不再使用 YTable 内置 action-config（三个紫色文字链接逐行重复、固定列还会压住路径列），
 * 改为「主操作按钮 + 图标按钮 + 更多菜单」，权限/可见性仍由 actionConfig.buttons 的 hideFn/disabledFn 决定。
 */
const ACTION_COLUMN_WIDTH = 168;
const rowActionButtons = computed<RowActionButton[]>(() =>
  (props.actionConfig.buttons || []).map((btn: any) => ({
    ...btn,
    ...(TARGET_ROW_ACTION_PRESENTATION[btn.key] || { variant: 'menu' }),
  }))
);
/**
 * YTable 的 autoFlexColumn 会把「最后一个数据列」改成自适应，并且会连带吃掉我们自定义操作列的固定宽度。
 * 这里手动把操作列之前的最后一列设为自适应，并关闭 autoFlexColumn，保证操作列宽度固定。
 */
const tableColumns = computed<YTableColumn[]>(() => {
  const dataColumns = activeColumns.value.map((col) => ({ ...col }));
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
      @update:show-managed-targets="(val: boolean) => { showManagedTargets = val; }"
      @search="emit('search')"
      @reset="emit('reset')"
    />
    <div ref="tableAreaRef" class="nginx-deploy-table-area">
      <!-- 不强制虚拟滚动。显式 min-height 关掉 YTable 在仅有 max-height 时的反复 recalculate，否则切 Tab 会卡住数秒。 -->
      <YTable
        :data="displayTargets"
        :columns="tableColumns"
        :auto-flex-column="false"
        :loading="loading"
        :max-height="tableHeight"
        :min-height="240"
        :cell-config="{ height: 58 }"
        :header-height="42"
        :row-config="{ keyField: 'id', useKey: true }"
        :pageable="false"
        size="small"
        id="nginx-deploy-targets"
      >
        <template #projectName="{ row }">
          <NginxProjectNameCell :record="row" show-access-status />
        </template>
        <template #serverName="{ row }">
          <DeployServerCell :server-name="row.serverName" :server-host="row.serverHost" />
        </template>
        <template #siteSummary="{ row }">
          <DeployTargetSiteSummaryCell :target="row" @bind-instance="(target) => emit('bindInstance', target)" />
        </template>
        <template #defaultBranch="{ row }">
          <a-tooltip :title="row.defaultBranch || '-'">
            <a-tag class="branch-tag">{{ row.defaultBranch || '-' }}</a-tag>
          </a-tooltip>
        </template>
        <template #rowActions="{ row }">
          <RowActionBar :key="row.id" :buttons="rowActionButtons" :scope="{ row }" />
        </template>
        <template #runtimeStatus="{ row }">
          <DeployTargetRuntimeCell :record="row" @click="emit('openProgress', row)" />
        </template>
      </YTable>
    </div>
  </div>
</template>

<style scoped lang="less">
@import './style.less';
</style>
