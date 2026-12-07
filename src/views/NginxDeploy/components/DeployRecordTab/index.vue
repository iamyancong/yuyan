<script setup lang="ts">
import { computed, toRef } from 'vue';
import { YTable } from '@yss-ui/components/lite';
import type { YTableActionConfig, YTableColumn } from '@yss-ui/components/lite';
import type { DeployRecord } from '@/api/deploy';
import { describeRecordFailureReason, getDeployRecordStatusColor, getDeployRecordStatusLabel, recordColumns } from '../../constant';
import type { RecordProjectOption, RecordServerOption } from '../../types';
import { TABLE_CELL_CONFIG, TABLE_HEADER_HEIGHT, TABLE_MIN_HEIGHT, TABLE_VIRTUAL_X_CONFIG, TABLE_VIRTUAL_Y_CONFIG } from './constant';
import { useDeployRecordTab } from './hooks/useDeployRecordTab';
import DeployRecordFilterBar from './components/DeployRecordFilterBar.vue';
import NginxProjectNameCell from '../NginxProjectNameCell/index.vue';
import DeployServerCell from '../DeployServerCell/index.vue';
import DeployCommitMessageCell from '../DeployCommitMessageCell/index.vue';
import MiddleEllipsisText from '@/components/MiddleEllipsisText.vue';
import RowActionBar from '../RowActionBar/index.vue';
import type { RowActionButton } from '../RowActionBar/rowActionLayout';

defineOptions({ name: 'DeployRecordTab' });

/** 下拉选项 */
interface SelectOption {
  label: string;
  value: string;
}

/** 发布历史分页状态 */
interface RecordPagination {
  current: number;
  pageSize: number;
  total: number;
  remote: boolean;
  responsive: boolean;
  showLessItems: boolean;
  showSizeChanger: boolean;
  showQuickJumper: boolean;
  showTotal: (total: number, range: [number, number]) => string;
}

/** 发布历史 Tab 属性 */
interface DeployRecordTabProps {
  active: boolean;
  loading: boolean;
  records: DeployRecord[];
  actionConfig: YTableActionConfig;
  serverFilter?: number;
  projectFilter?: string;
  branchFilter?: string;
  operatorFilter?: string;
  serverOptions: RecordServerOption[];
  projectOptions: RecordProjectOption[];
  branchOptions: SelectOption[];
  pagination: RecordPagination;
}

const props = defineProps<DeployRecordTabProps>();

/** 行操作列：RowActionBar 链接形态；无权限（回滚/同步下游）置灰并提示，不再隐藏 */
const ACTION_COLUMN_WIDTH = 160;
const rowActionButtons = computed<RowActionButton[]>(() =>
  (props.actionConfig.buttons || []).map((btn: any) => ({ ...btn, variant: 'link' as const }))
);
const tableColumns = computed<YTableColumn[]>(() => {
  const dataColumns = recordColumns.map((col) => ({ ...col }));
  const last = dataColumns[dataColumns.length - 1];
  if (last) {
    last.minWidth = last.minWidth || last.width || 120;
    delete last.width;
  }
  return [
    ...dataColumns,
    {
      field: 'rowActions',
      title: '操作',
      width: ACTION_COLUMN_WIDTH,
      minWidth: ACTION_COLUMN_WIDTH,
      fixed: 'right',
      align: 'center',
      showOverflow: false,
      slots: { default: 'rowActions' },
    },
  ];
});

const emit = defineEmits<{
  (e: 'serverChange', value?: number): void;
  (e: 'projectChange', value?: string): void;
  (e: 'branchChange', value?: string): void;
  (e: 'operatorChange', value?: string): void;
  (e: 'pageChange', value: { current: number; pageSize: number }): void;
  (e: 'refresh'): void;
}>();

const { tableAreaRef, tableHeight, getCommitUrl } = useDeployRecordTab({
  active: toRef(props, 'active'),
  loading: toRef(props, 'loading'),
  records: toRef(props, 'records'),
  pageSize: toRef(props.pagination, 'pageSize'),
});
</script>

<template>
  <div class="nginx-deploy-tab-pane">
    <DeployRecordFilterBar
      :loading="loading"
      :server-filter="serverFilter"
      :project-filter="projectFilter"
      :branch-filter="branchFilter"
      :operator-filter="operatorFilter"
      :server-options="serverOptions"
      :project-options="projectOptions"
      :branch-options="branchOptions"
      @server-change="(val?: number) => emit('serverChange', val)"
      @project-change="(val?: string) => emit('projectChange', val)"
      @branch-change="(val?: string) => emit('branchChange', val)"
      @operator-change="(val?: string) => emit('operatorChange', val)"
      @refresh="emit('refresh')"
    />
    <div ref="tableAreaRef" class="nginx-deploy-table-area">
      <YTable
        :data="records"
        :columns="tableColumns"
        :loading="loading"
        :max-height="tableHeight"
        :min-height="TABLE_MIN_HEIGHT"
        :cell-config="TABLE_CELL_CONFIG"
        :header-height="TABLE_HEADER_HEIGHT"
        :virtual-x-config="TABLE_VIRTUAL_X_CONFIG"
        :virtual-y-config="TABLE_VIRTUAL_Y_CONFIG"
        :row-config="{ keyField: 'id', useKey: true }"
        :pageable="true"
        :auto-flex-column="false"
        :pagination="pagination"
        size="small"
        id="nginx-deploy-records-v2"
        @page-change="(pageInfo: { current: number; pageSize: number }) => emit('pageChange', pageInfo)"
      >
        <template #projectName="{ row }">
          <NginxProjectNameCell :record="row" />
        </template>
        <template #serverName="{ row }">
          <DeployServerCell :server-name="row.serverName" :server-host="row.serverHost" />
        </template>
        <template #commitMessage="{ row }">
          <DeployCommitMessageCell :record="row" :commit-url="getCommitUrl(row)" />
        </template>
        <template #status="{ row }">
          <a-tooltip
            v-if="row.status === 'failed'"
            placement="topLeft"
            :overlay-style="{ maxWidth: '520px', whiteSpace: 'pre-line' }"
          >
            <template #title>
              {{ describeRecordFailureReason(row)?.tooltip || row.message || '执行失败，详情请查看操作日志' }}
            </template>
            <a-tag :color="getDeployRecordStatusColor(row.status)" class="record-status-tag-failed">
              {{ getDeployRecordStatusLabel(row.status) }}
            </a-tag>
          </a-tooltip>
          <a-tag v-else :color="getDeployRecordStatusColor(row.status)">
            {{ getDeployRecordStatusLabel(row.status) }}
          </a-tag>
        </template>
        <template #rowActions="{ row }">
          <RowActionBar :buttons="rowActionButtons" :scope="{ row }" :max-links="3" />
        </template>
        <template #releasePath="{ row }">
          <MiddleEllipsisText :text="row.releasePath" />
        </template>
      </YTable>
    </div>
  </div>
</template>

<style scoped lang="less">
@import './style.less';
</style>
