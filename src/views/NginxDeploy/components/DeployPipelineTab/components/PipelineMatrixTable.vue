<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import {
  CheckCircleOutlined,
  CloudSyncOutlined,
  DownOutlined,
  EyeInvisibleOutlined,
  LinkOutlined,
  PlusOutlined,
  SearchOutlined,
  StopOutlined,
  SwapOutlined,
  SyncOutlined,
  UndoOutlined,
} from '@ant-design/icons-vue';
import message from 'ant-design-vue/es/message';
import {
  YButton,
  YTable,
  type YTableColumn,
  type YTableSelectionChangePayload,
} from '@yss-ui/components/lite';
import { useTableHeight } from '@yss-ui/hooks';
import type { DeployTarget } from '@/api/deploy';
import type {
  AutoSyncOverrideValue,
  DeployPipelineMatrix,
  DeployPipelineOverridePayload,
  PipelineMatrixRow,
  PipelineRowDiffStatus,
  PromotionSyncMode,
} from '@/api/deployPipeline';
import {
  AUTO_SYNC_OVERRIDE_OPTIONS,
  areSelectedKeysEqual,
  describeRowAutoSync,
  formatAutoSyncLastRunMeta,
  getAutoSyncOverrideLabel,
  normalizeAutoSyncOverride,
  resolveBatchAutoSyncReason,
} from '@/views/DeployPipeline/hooks/pipelineAutoSyncPolicy';
import {
  countPendingPromotionApps,
  getPromotionSyncModeLabel,
  isPipelineRowBatchSelectable,
  PIPELINE_DIFF_STATUS_META,
  type PipelineMatrixFilterPill,
} from '../../../hooks/pipelineMatrixPolicy';
import { formatDeployDateTime } from '../../../constant';
import {
  YUYAN_SELECT_CLASS,
  YUYAN_SELECT_DROPDOWN_CLASS,
  createTwoLineSelectOption,
} from '@/utils/selectOptions';
import { buildPipelineMatrixColumns } from '../constant';
import DisabledTip from '@/components/DisabledTip/index.vue';
import RowActionBar from '../../RowActionBar/index.vue';
import type { RowActionButton } from '../../RowActionBar/rowActionLayout';
import { resolveBatchPromoteReason, resolveMatrixWriteReason } from '../../../hooks/deployActionReasons';

defineOptions({ name: 'PipelineMatrixTable' });

const props = defineProps<{
  matrix: DeployPipelineMatrix;
  rows: PipelineMatrixRow[];
  allTargets?: DeployTarget[];
  loading: boolean;
  filterPill: PipelineMatrixFilterPill;
  keyword: string;
  selectedSourceTargetIds: number[];
  /** 是否自适应父容器剩余高度（用于底部可拖拽停靠坞等固定高度布局） */
  fitContainer?: boolean;
  /** 只读账号：绑定/切换/排除/恢复/批量同步等写操作置灰（不隐藏），悬停提示无权限；单行同步仅打开预检 */
  readonly?: boolean;
  /** 中心服务不可用：写操作置灰并说明原因 */
  centralUnavailable?: boolean;
  /** 批量设置自动同步请求进行中（防止重复提交） */
  batchAutoSyncLoading?: boolean;
}>();

interface YTableExposedInstance {
  getTableInstance?: () => {
    getCheckboxRecords?: () => PipelineMatrixRow[];
    clearCheckboxRow?: () => void | Promise<void>;
    setCheckboxRow?: (rows: PipelineMatrixRow[], checked: boolean) => void | Promise<void>;
  } | null;
  clearSelection?: () => void;
  setSelection?: (rowsOrKeys: unknown[]) => void;
}

const tableWrapRef = ref<HTMLElement>();
const yTableRef = ref<YTableExposedInstance | null>(null);
const { isReady: isTableHeightReady, tableHeight } = useTableHeight(
  computed(() => (props.fitContainer ? tableWrapRef.value : undefined)),
  { minHeight: 0 }
);

const emit = defineEmits<{
  'update:filterPill': [value: PipelineMatrixFilterPill];
  'update:keyword': [value: string];
  'update:selectedSourceTargetIds': [value: number[]];
  promoteRow: [row: PipelineMatrixRow];
  openBatchPromote: [];
  batchSetAutoSync: [value: AutoSyncOverrideValue];
  saveOverride: [payload: DeployPipelineOverridePayload, tip?: string];
  deleteOverride: [overrideId: number];
}>();

const fromEnvLabel = computed(() => props.matrix.activeTransition.fromEnvLabel);
const toEnvLabel = computed(() => props.matrix.activeTransition.toEnvLabel);
const toStageId = computed(() => props.matrix.activeTransition.toStageId);
const MATRIX_ACTION_COLUMN_WIDTH = 196;
const columns = computed<YTableColumn[]>(() => [
  // 关闭 autoFlexColumn，避免 YTable 把自定义操作列的固定宽度吃掉。
  // 「对齐状态」保持固定宽度，不能改成弹性列，否则窄屏下会被右侧固定操作列盖住。
  ...buildPipelineMatrixColumns(fromEnvLabel.value, toEnvLabel.value),
  {
    field: 'rowActions',
    title: '操作',
    width: MATRIX_ACTION_COLUMN_WIDTH,
    minWidth: MATRIX_ACTION_COLUMN_WIDTH,
    fixed: 'right',
    align: 'center',
    showOverflow: false,
    slots: { default: 'rowActions' },
  },
]);

/** 写规则类操作的禁用原因（viewer / 中心不可用），空串表示可用 */
const writeReason = computed(() =>
  resolveMatrixWriteReason({ readonly: props.readonly, centralUnavailable: props.centralUnavailable })
);
/** 「批量同步到 X」禁用原因：无权限 > 中心不可用 > 未勾选 */
const batchReason = computed(() =>
  resolveBatchPromoteReason({
    readonly: props.readonly,
    centralUnavailable: props.centralUnavailable,
    selectedCount: props.selectedSourceTargetIds.length,
  })
);
/** 「批量设置」禁用原因：无权限 > 中心不可用 > 未勾选 */
const batchAutoSyncReason = computed(() =>
  resolveBatchAutoSyncReason({
    readonly: props.readonly,
    centralUnavailable: props.centralUnavailable,
    selectedCount: props.selectedSourceTargetIds.length,
  })
);

const handleBatchAutoSyncMenuClick = ({ key }: { key: string | number }) => {
  if (batchAutoSyncReason.value || props.batchAutoSyncLoading) return;
  const value = normalizeAutoSyncOverride(String(key));
  emit('batchSetAutoSync', value);
};

const pendingCount = computed(() => countPendingPromotionApps(props.matrix.summary));
const pills = computed<Array<{ key: PipelineMatrixFilterPill; label: string; count: number }>>(() => {
  const list: Array<{ key: PipelineMatrixFilterPill; label: string; count: number }> = [
    { key: 'all', label: '全部', count: props.matrix.summary.total },
    { key: 'pending', label: '待同步', count: pendingCount.value },
    { key: 'aligned', label: '已对齐', count: props.matrix.summary.aligned },
    { key: 'notDeployed', label: `${toEnvLabel.value} 未部署`, count: props.matrix.summary.notDeployed },
    { key: 'ambiguous', label: '待绑定', count: props.matrix.summary.ambiguous },
  ];
  if (Number(props.matrix.summary.excluded || 0) > 0) {
    list.push({ key: 'excluded', label: '已排除', count: props.matrix.summary.excluded });
  }
  return list;
});

/** 同上游服务器上尚未纳入本链路矩阵的其他前端应用（供「纳管应用」弹窗一键添加） */
const linkableSourceTargets = computed(() => {
  const fromStage = props.matrix.pipeline.stages.find(
    (st) => Number(st.id) === Number(props.matrix.activeTransition.fromStageId)
  );
  if (!fromStage || !props.allTargets?.length) return [];
  const existingIds = new Set((props.matrix.rows || []).map((r) => Number(r.sourceTarget.id)));
  return props.allTargets.filter(
    (t) =>
      (t.projectType || 'frontend') === 'frontend' &&
      Number(t.serverId) === Number(fromStage.serverId) &&
      !existingIds.has(Number(t.id))
  );
});

/** 手动绑定下游目标 / 指定下游部署路径弹窗状态 */
const bindModalOpen = ref(false);
const bindingRow = ref<PipelineMatrixRow | null>(null);
const bindMode = ref<'existing' | 'customPath'>('existing');
const selectedCandidateId = ref<number | undefined>(undefined);
const customDeployRootInput = ref('');

/** 纳管同服务器独立前端应用弹窗状态 */
const linkAppModalOpen = ref(false);
const selectedLinkSourceId = ref<number | undefined>(undefined);
const linkCustomDeployRoot = ref('');

const openBindModal = (row: PipelineMatrixRow) => {
  bindingRow.value = row;
  const hasExistingCandidates = Boolean(row.downstreamTarget?.id || row.candidates?.length);
  bindMode.value = row.override?.customDeployRoot
    ? 'customPath'
    : row.downstreamStatus === 'invalidPath' && !hasExistingCandidates
      ? 'customPath'
      : 'existing';
  selectedCandidateId.value = row.downstreamTarget?.id || row.candidates?.[0]?.id;
  customDeployRootInput.value = row.override?.customDeployRoot || row.derivedDeployRoot || '';
  bindModalOpen.value = true;
};

const confirmBindTarget = () => {
  if (!bindingRow.value) return;
  if (bindMode.value === 'customPath') {
    const cleanRoot = customDeployRootInput.value.trim();
    if (!cleanRoot || !cleanRoot.startsWith('/') || cleanRoot === '/') {
      message.warning('请输入有效的下游绝对部署目录（例如 /opt/yuyan/html/micro-a）');
      return;
    }
    emit(
      'saveOverride',
      {
        sourceTargetId: bindingRow.value.sourceTarget.id,
        toStageId: toStageId.value,
        targetId: null,
        syncMode: bindingRow.value.override?.syncMode || '',
        autoSync: bindingRow.value.override?.autoSync ?? '',
        excluded: false,
        customRelativePath: '',
        customDeployRoot: cleanRoot,
      },
      '已设置下游目标目录，首次同步将自动派生托管目标'
    );
    bindModalOpen.value = false;
    return;
  }
  if (!selectedCandidateId.value) {
    message.warning('请选择要绑定的下游部署目标');
    return;
  }
  emit(
    'saveOverride',
    {
      sourceTargetId: bindingRow.value.sourceTarget.id,
      toStageId: toStageId.value,
      targetId: selectedCandidateId.value,
      syncMode: bindingRow.value.override?.syncMode || '',
      autoSync: bindingRow.value.override?.autoSync ?? '',
      excluded: false,
      customDeployRoot: '',
    },
    '已绑定下游目标'
  );
  bindModalOpen.value = false;
};

const openLinkAppModal = () => {
  selectedLinkSourceId.value = linkableSourceTargets.value[0]?.id;
  linkCustomDeployRoot.value = '';
  linkAppModalOpen.value = true;
};

const confirmLinkSourceApp = () => {
  if (!selectedLinkSourceId.value) {
    message.warning('请选择要纳入本编排链路的前端应用');
    return;
  }
  const cleanRoot = linkCustomDeployRoot.value.trim();
  if (cleanRoot && (!cleanRoot.startsWith('/') || cleanRoot === '/')) {
    message.warning('自定义下游目录必须是以 / 开头的有效路径');
    return;
  }
  emit(
    'saveOverride',
    {
      sourceTargetId: selectedLinkSourceId.value,
      toStageId: toStageId.value,
      targetId: null,
      syncMode: '',
      autoSync: '',
      excluded: false,
      customDeployRoot: cleanRoot,
    },
    '已将该前端应用纳入当前发布编排'
  );
  linkAppModalOpen.value = false;
};

/** 展示真实应用类型标签（避免把选错锚点的微应用强行标成主应用） */
const resolveAppKindTag = (row: PipelineMatrixRow) => {
  if (row.sourceTarget.applicationKind === 'main') return { label: '主应用', color: 'blue' };
  if (row.sourceTarget.applicationKind === 'micro') return { label: '微应用', color: 'cyan' };
  if (row.role === 'anchor') return { label: '主应用', color: 'blue' };
  if (row.role === 'micro') return { label: '微应用', color: 'cyan' };
  return { label: '独立', color: 'default' };
};

const toggleRowSyncMode = (row: PipelineMatrixRow) => {
  const nextMode: PromotionSyncMode = row.syncMode === 'artifactSync' ? 'rebuildCommit' : 'artifactSync';
  emit(
    'saveOverride',
    {
      sourceTargetId: row.sourceTarget.id,
      toStageId: toStageId.value,
      targetId: row.override?.targetId ?? null,
      syncMode: nextMode,
      autoSync: row.override?.autoSync ?? '',
      excluded: false,
      customRelativePath: row.override?.customRelativePath || '',
      customDeployRoot: row.override?.customDeployRoot || '',
    },
    `已将该应用切换为「${getPromotionSyncModeLabel(nextMode)}」`
  );
};

const setRowAutoSync = (row: PipelineMatrixRow, nextAutoSync: AutoSyncOverrideValue) => {
  emit(
    'saveOverride',
    {
      sourceTargetId: row.sourceTarget.id,
      toStageId: toStageId.value,
      targetId: row.override?.targetId ?? null,
      syncMode: row.override?.syncMode || '',
      autoSync: nextAutoSync,
      excluded: row.diffStatus === 'excluded',
      customRelativePath: row.override?.customRelativePath || '',
      customDeployRoot: row.override?.customDeployRoot || '',
    },
    `已将该应用自动同步设为「${getAutoSyncOverrideLabel(nextAutoSync)}」`
  );
};

const resolveRowAutoSyncDisplay = (row: PipelineMatrixRow) =>
  describeRowAutoSync({
    syncMode: row.syncMode,
    rowAutoSync: row.autoSync,
    stageAutoSync: props.matrix.activeTransition.autoSync,
    overrideAutoSync: row.override?.autoSync,
  });

const resolveRowAutoSyncLastRun = (row: PipelineMatrixRow) =>
  formatAutoSyncLastRunMeta(row.autoSyncLastRun);

const toggleRowExcluded = (row: PipelineMatrixRow) => {
  const nextExcluded = row.diffStatus !== 'excluded';
  emit(
    'saveOverride',
    {
      sourceTargetId: row.sourceTarget.id,
      toStageId: toStageId.value,
      targetId: row.override?.targetId ?? null,
      syncMode: row.override?.syncMode || '',
      autoSync: row.override?.autoSync ?? '',
      excluded: nextExcluded,
      customRelativePath: row.override?.customRelativePath || '',
      customDeployRoot: row.override?.customDeployRoot || '',
    },
    nextExcluded ? '已从本链路排除该应用' : '已恢复该应用参与同步'
  );
};

/** 受控选区回写防护：防止程序同步勾选状态时触发 selection-change 形成回环 */
let isSyncingTableSelection = false;

/** 将外部受控的 selectedSourceTargetIds 精确同步回 YTable / vxe-table 勾选态 */
const syncSelectionToTable = async () => {
  await nextTick();
  const yTable = yTableRef.value;
  if (!yTable) return;
  const selectedSet = new Set(props.selectedSourceTargetIds || []);
  const targetRows = (props.rows || []).filter(
    (row) => selectedSet.has(row.sourceTarget.id) && isPipelineRowBatchSelectable(row)
  );
  const targetIds = targetRows.map((row) => row.sourceTarget.id);
  const xTable = yTable.getTableInstance?.();

  isSyncingTableSelection = true;
  try {
    if (xTable && typeof xTable.clearCheckboxRow === 'function' && typeof xTable.setCheckboxRow === 'function') {
      const currentRecords =
        typeof xTable.getCheckboxRecords === 'function' ? xTable.getCheckboxRecords() || [] : [];
      const currentIds = currentRecords
        .map((r) => r?.sourceTarget?.id)
        .filter((id): id is number => typeof id === 'number');
      if (!areSelectedKeysEqual(currentIds, targetIds)) {
        await xTable.clearCheckboxRow();
        if (targetRows.length > 0) {
          await xTable.setCheckboxRow(targetRows, true);
        }
      }
    } else if (targetRows.length === 0) {
      yTable.clearSelection?.();
    } else {
      yTable.setSelection?.(targetRows);
    }
  } finally {
    await nextTick();
    isSyncingTableSelection = false;
  }
};

watch(
  [() => props.selectedSourceTargetIds, () => props.rows, () => yTableRef.value],
  () => {
    void syncSelectionToTable();
  },
  { deep: true, immediate: true, flush: 'post' }
);

const handleSelectionChange = (payload: YTableSelectionChangePayload<PipelineMatrixRow>) => {
  if (isSyncingTableSelection) return;
  const ids = (payload?.selectedRows || [])
    .filter((row) => isPipelineRowBatchSelectable(row))
    .map((row) => row.sourceTarget.id);
  if (areSelectedKeysEqual(ids, props.selectedSourceTargetIds)) return;
  emit('update:selectedSourceTargetIds', ids);
};

const getDiffStatusMeta = (status: PipelineRowDiffStatus) =>
  PIPELINE_DIFF_STATUS_META[status] || { label: String(status), color: 'default', shortDesc: '' };

/**
 * 行操作：与部署中心同一套 RowActionBar——「同步 X」是主操作小按钮，「切换同步方式 / 绑定」是图标 + tooltip，其余进更多。
 * 写规则类操作对 viewer 置灰（不隐藏），悬停提示「当前角色无权限」；
 * 「同步 X」只打开预检（后端 preview/batch-preview 对全角色开放），所以 viewer 仍可点，真正同步在抽屉里再拦截。
 */
const matrixRowActions = computed<RowActionButton[]>(() => [
  {
    key: 'promote',
    text: `同步 ${toEnvLabel.value}`,
    variant: 'primary',
    hideFn: ({ row }: { row: PipelineMatrixRow }) => !row.canPromote,
    clickFn: ({ row }: { row: PipelineMatrixRow }) => emit('promoteRow', row),
  },
  {
    key: 'bind',
    text: '绑定 / 设路径',
    variant: 'icon',
    icon: LinkOutlined,
    hideFn: ({ row }: { row: PipelineMatrixRow }) =>
      row.diffStatus === 'excluded' ||
      (row.diffStatus !== 'ambiguous' &&
        row.downstreamStatus !== 'invalidPath' &&
        !row.candidates?.length &&
        !row.override?.customDeployRoot),
    disabledReasonFn: () => writeReason.value,
    clickFn: ({ row }: { row: PipelineMatrixRow }) => openBindModal(row),
  },
  {
    key: 'toggleMode',
    text: '切换同步方式',
    variant: 'icon',
    icon: SwapOutlined,
    hideFn: ({ row }: { row: PipelineMatrixRow }) => row.diffStatus === 'excluded',
    disabledReasonFn: () => writeReason.value,
    clickFn: ({ row }: { row: PipelineMatrixRow }) => toggleRowSyncMode(row),
  },
  {
    key: 'autoSyncInherit',
    text: '自动同步：跟随流转边',
    variant: 'menu',
    icon: SyncOutlined,
    hideFn: ({ row }: { row: PipelineMatrixRow }) => row.diffStatus === 'excluded',
    disabledReasonFn: ({ row }: { row: PipelineMatrixRow }) =>
      writeReason.value || (normalizeAutoSyncOverride(row.override?.autoSync) === '' ? '当前已是该设置' : ''),
    clickFn: ({ row }: { row: PipelineMatrixRow }) => setRowAutoSync(row, ''),
  },
  {
    key: 'autoSyncOn',
    text: '自动同步：强制开启',
    variant: 'menu',
    icon: CheckCircleOutlined,
    hideFn: ({ row }: { row: PipelineMatrixRow }) => row.diffStatus === 'excluded',
    disabledReasonFn: ({ row }: { row: PipelineMatrixRow }) =>
      writeReason.value || (normalizeAutoSyncOverride(row.override?.autoSync) === 'on' ? '当前已是该设置' : ''),
    clickFn: ({ row }: { row: PipelineMatrixRow }) => setRowAutoSync(row, 'on'),
  },
  {
    key: 'autoSyncOff',
    text: '自动同步：强制关闭',
    variant: 'menu',
    icon: StopOutlined,
    hideFn: ({ row }: { row: PipelineMatrixRow }) => row.diffStatus === 'excluded',
    disabledReasonFn: ({ row }: { row: PipelineMatrixRow }) =>
      writeReason.value || (normalizeAutoSyncOverride(row.override?.autoSync) === 'off' ? '当前已是该设置' : ''),
    clickFn: ({ row }: { row: PipelineMatrixRow }) => setRowAutoSync(row, 'off'),
  },
  {
    key: 'exclude',
    text: '排除应用',
    variant: 'menu',
    icon: EyeInvisibleOutlined,
    hideFn: ({ row }: { row: PipelineMatrixRow }) =>
      row.diffStatus === 'excluded' || (row.role === 'anchor' && props.matrix.activeTransition.fromScopeMode === 'anchor'),
    disabledReasonFn: () => writeReason.value,
    clickFn: ({ row }: { row: PipelineMatrixRow }) => toggleRowExcluded(row),
  },
  {
    key: 'restore',
    text: '恢复同步',
    variant: 'menu',
    icon: UndoOutlined,
    hideFn: ({ row }: { row: PipelineMatrixRow }) => row.diffStatus !== 'excluded',
    disabledReasonFn: () => writeReason.value,
    clickFn: ({ row }: { row: PipelineMatrixRow }) => toggleRowExcluded(row),
  },
  {
    key: 'resetOverride',
    text: '恢复默认规则',
    variant: 'menu',
    icon: UndoOutlined,
    hideFn: ({ row }: { row: PipelineMatrixRow }) => !row.override?.id,
    disabledReasonFn: () => writeReason.value,
    clickFn: ({ row }: { row: PipelineMatrixRow }) => {
      if (row.override?.id) emit('deleteOverride', row.override.id);
    },
  },
]);
</script>

<template>
  <div class="pipeline-matrix-bar">
    <div class="pipeline-matrix-pills">
      <button
        v-for="pill in pills"
        :key="pill.key"
        type="button"
        class="pipeline-pill"
        :class="{ 'is-active': filterPill === pill.key }"
        @click="emit('update:filterPill', pill.key)"
      >
        <span>{{ pill.label }}</span>
        <span>({{ pill.count }})</span>
      </button>
    </div>

    <div class="pipeline-matrix-actions">
      <a-input
        :value="keyword"
        class="pipeline-matrix-search"
        placeholder="搜索项目、备注、路径或 Commit"
        allow-clear
        @update:value="(val: string) => emit('update:keyword', val)"
      >
        <template #prefix><SearchOutlined /></template>
      </a-input>
      <DisabledTip
        v-if="linkableSourceTargets.length > 0"
        :reason="writeReason"
        placement="bottom"
      >
        <YButton
          :title="writeReason ? undefined : '将同一上游服务器上未纳入本链路的其他前端应用挂接进来'"
          :disabled="Boolean(writeReason)"
          @click="openLinkAppModal"
        >
          <template #icon><PlusOutlined /></template>
          纳管应用 ({{ linkableSourceTargets.length }})
        </YButton>
      </DisabledTip>
      <DisabledTip :reason="batchAutoSyncReason" placement="bottom">
        <a-dropdown
          :trigger="['click']"
          placement="bottomRight"
          :disabled="Boolean(batchAutoSyncReason) || Boolean(batchAutoSyncLoading)"
          overlay-class-name="pipeline-batch-auto-sync-overlay"
        >
          <YButton
            :disabled="Boolean(batchAutoSyncReason) || Boolean(batchAutoSyncLoading)"
            :loading="Boolean(batchAutoSyncLoading)"
          >
            <template #icon><SyncOutlined /></template>
            批量设置{{ selectedSourceTargetIds.length ? ` (${selectedSourceTargetIds.length})` : '' }}
            <DownOutlined style="font-size: 10px; margin-left: 4px" />
          </YButton>
          <template #overlay>
            <a-menu class="pipeline-batch-auto-sync-menu" @click="handleBatchAutoSyncMenuClick">
              <a-menu-item
                v-for="opt in AUTO_SYNC_OVERRIDE_OPTIONS"
                :key="opt.value || 'inherit'"
                :disabled="Boolean(batchAutoSyncLoading)"
              >
                <div class="pipeline-batch-auto-sync-item">
                  <div class="pipeline-batch-auto-sync-item__title">{{ opt.title }}</div>
                  <div class="pipeline-batch-auto-sync-item__desc">{{ opt.description }}</div>
                </div>
              </a-menu-item>
            </a-menu>
          </template>
        </a-dropdown>
      </DisabledTip>
      <DisabledTip :reason="batchReason" placement="bottom">
        <YButton type="primary" :disabled="Boolean(batchReason)" @click="emit('openBatchPromote')">
          <template #icon><CloudSyncOutlined /></template>
          批量同步到 {{ toEnvLabel }}{{ selectedSourceTargetIds.length ? ` (${selectedSourceTargetIds.length})` : '' }}
        </YButton>
      </DisabledTip>
    </div>
  </div>

  <div ref="tableWrapRef" class="pipeline-matrix-table-wrap" :class="{ 'is-fit-container': fitContainer }">
    <YTable
      v-if="!fitContainer || isTableHeightReady"
      ref="yTableRef"
      :data="rows"
      :columns="columns"
      :loading="loading"
      :row-config="{ keyField: 'key', useKey: true }"
      :height="fitContainer ? tableHeight : undefined"
      :max-height="fitContainer ? undefined : 460"
      :min-height="fitContainer ? 0 : 220"
      :cell-config="{ height: 64 }"
      :checkbox-config="{
        checkMethod: ({ row }: any) => isPipelineRowBatchSelectable(row),
      }"
      :auto-flex-column="false"
      @selection-change="handleSelectionChange"
    >
      <template #rowActions="{ row }">
        <RowActionBar :buttons="matrixRowActions" :scope="{ row }" :max-icons="2" :label-of="({ row: item }) => item?.sourceTarget?.projectName" />
      </template>

      <template #app="{ row }">
        <div class="pipeline-app-cell">
          <div class="pipeline-app-cell__title">
            <a-tag :color="resolveAppKindTag(row).color" :bordered="false" class="pipeline-app-cell__tag">
              {{ resolveAppKindTag(row).label }}
            </a-tag>
            <span class="pipeline-app-cell__name" :title="row.sourceTarget.projectName">
              {{ row.sourceTarget.projectName }}
            </span>
            <span v-if="row.sourceTarget.remark" class="pipeline-app-cell__remark" :title="row.sourceTarget.remark">
              {{ row.sourceTarget.remark }}
            </span>
            <span v-if="row.sourceTarget.listenPort" class="pipeline-app-cell__port">
              :{{ row.sourceTarget.listenPort }}
            </span>
          </div>
          <div class="pipeline-app-cell__path" :title="row.derivedDeployRoot || row.sourceTarget.deployRoot">
            {{ row.relativePath ? `/${row.relativePath}` : row.sourceTarget.deployRoot }}
          </div>
        </div>
      </template>

    <template #sourceVersion="{ row }">
      <div v-if="row.sourceVersion?.commitSha" class="pipeline-version-cell">
        <div class="pipeline-version-cell__top">
          <span class="pipeline-version-cell__sha">{{ row.sourceVersion.commitSha.slice(0, 8) }}</span>
          <a-tag :bordered="false" size="small">{{ row.sourceVersion.branch || row.sourceTarget.defaultBranch }}</a-tag>
        </div>
        <div class="pipeline-version-cell__meta" :title="row.sourceVersion.commitMessage">
          {{ row.sourceVersion.commitMessage || '-' }} · {{ formatDeployDateTime(row.sourceVersion.finishedAt) }}
        </div>
      </div>
      <span v-else class="pipeline-version-cell__empty">尚未发布</span>
    </template>

    <template #downstreamVersion="{ row }">
      <div v-if="row.downstreamVersion?.commitSha" class="pipeline-version-cell">
        <div class="pipeline-version-cell__top">
          <span class="pipeline-version-cell__sha">{{ row.downstreamVersion.commitSha.slice(0, 8) }}</span>
          <a-tag v-if="row.downstreamTarget?.managedByPipelineId" color="purple" :bordered="false" size="small">托管</a-tag>
        </div>
        <div class="pipeline-version-cell__meta" :title="row.downstreamTarget?.deployRoot">
          {{ row.downstreamTarget?.deployRoot }} · {{ formatDeployDateTime(row.downstreamVersion.finishedAt) }}
        </div>
      </div>
      <div v-else-if="row.willAutoCreateTarget" class="pipeline-version-cell">
        <span class="pipeline-version-cell__empty">未部署（首次同步将自动建路径）</span>
        <div class="pipeline-version-cell__meta" :title="row.derivedDeployRoot">{{ row.derivedDeployRoot }}</div>
      </div>
      <div v-else-if="row.reason" class="pipeline-version-cell__empty" :title="row.reason">
        {{ row.reason }}
      </div>
      <span v-else class="pipeline-version-cell__empty">尚未部署</span>
    </template>

    <template #syncMode="{ row }">
      <div class="pipeline-sync-mode-cell">
        <a-tag
          :color="row.syncMode === 'rebuildCommit' ? 'orange' : 'geekblue'"
          :bordered="false"
          class="pipeline-sync-mode-cell__tag"
        >
          <span class="pipeline-sync-mode-cell__label">{{ getPromotionSyncModeLabel(row.syncMode) }}</span>
        </a-tag>
        <a-tooltip
          v-if="resolveRowAutoSyncDisplay(row).enabled"
          :title="resolveRowAutoSyncDisplay(row).tooltip"
        >
          <a-tag
            :color="resolveRowAutoSyncDisplay(row).isRebuildBlocked ? 'default' : 'success'"
            :bordered="false"
            class="pipeline-sync-mode-cell__tag pipeline-sync-mode-cell__auto-tag"
          >
            <span class="pipeline-sync-mode-cell__label">自动</span>
          </a-tag>
        </a-tooltip>
        <a-tooltip v-if="resolveRowAutoSyncLastRun(row)" placement="top">
          <template #title>
            <div class="pipeline-auto-sync-tip">
              <div class="pipeline-auto-sync-tip__title">
                最近自动同步：{{ resolveRowAutoSyncLastRun(row)!.label }}
                <span v-if="resolveRowAutoSyncLastRun(row)!.attempts > 1">
                  （第 {{ resolveRowAutoSyncLastRun(row)!.attempts }} 次）
                </span>
              </div>
              <div v-if="resolveRowAutoSyncLastRun(row)!.sourceNote" class="pipeline-auto-sync-tip__meta">
                来源：{{ resolveRowAutoSyncLastRun(row)!.sourceNote }}
              </div>
              <div v-if="resolveRowAutoSyncLastRun(row)!.timeText" class="pipeline-auto-sync-tip__meta">
                时间：{{ resolveRowAutoSyncLastRun(row)!.timeText }}
              </div>
              <div v-if="resolveRowAutoSyncLastRun(row)!.errorSummary" class="pipeline-auto-sync-tip__err">
                说明：{{ resolveRowAutoSyncLastRun(row)!.errorSummary }}
              </div>
            </div>
          </template>
          <a-tag
            :color="resolveRowAutoSyncLastRun(row)!.tone"
            :bordered="false"
            class="pipeline-sync-mode-cell__tag pipeline-sync-mode-cell__run-tag"
          >
            <span class="pipeline-sync-mode-cell__label">{{ resolveRowAutoSyncLastRun(row)!.label }}</span>
          </a-tag>
        </a-tooltip>
      </div>
    </template>

      <template #diffStatus="{ row }">
        <a-tooltip :title="row.reason || getDiffStatusMeta(row.diffStatus).shortDesc">
          <a-tag :color="getDiffStatusMeta(row.diffStatus).color" :bordered="false">
            {{ getDiffStatusMeta(row.diffStatus).label }}
          </a-tag>
        </a-tooltip>
      </template>
    </YTable>
  </div>

  <a-modal
    v-model:open="bindModalOpen"
    :title="`配置「${bindingRow?.sourceTarget.projectName || ''}」的 ${toEnvLabel} 目标映射`"
    ok-text="确认保存"
    cancel-text="取消"
    @ok="confirmBindTarget"
  >
    <p style="margin-bottom: 12px; color: var(--text-color-secondary); font-size: 13px">
      {{ bindingRow?.reason || '可绑定下游已有部署目标，或直接指定下游部署目录（首次同步自动派生托管目标）。' }}
    </p>
    <a-segmented
      v-model:value="bindMode"
      block
      style="margin-bottom: 14px"
      :options="[
        { label: `绑定 ${toEnvLabel} 已有目标`, value: 'existing' },
        { label: `指定 ${toEnvLabel} 目标目录（自动派生）`, value: 'customPath' },
      ]"
    />
    <a-select
      v-if="bindMode === 'existing'"
      v-model:value="selectedCandidateId"
      style="width: 100%"
      show-search
      option-label-prop="title"
      option-filter-prop="searchKey"
      :class="YUYAN_SELECT_CLASS"
      :popup-class-name="YUYAN_SELECT_DROPDOWN_CLASS"
      :list-item-height="56"
      :list-height="280"
      placeholder="请选择下游部署目标"
      :options="
        (bindingRow?.candidates || []).map((c) =>
          createTwoLineSelectOption({
            value: c.id,
            title: `${c.projectName}${c.remark ? `（${c.remark}）` : ''}${c.listenPort ? ` :${c.listenPort}` : ''}`,
            description: c.deployRoot,
          })
        )
      "
    />
    <div v-else>
      <a-input
        v-model:value="customDeployRootInput"
        :placeholder="`例如 ${matrix.activeTransition.toBaseRoot || '/opt/yuyan/html'}/micro-app`"
      />
      <p style="margin-top: 6px; margin-bottom: 0; font-size: 12px; color: var(--text-color-secondary)">
        若该目录在 {{ toEnvLabel }} 尚未建目标，首次同步时会自动派生编排托管目标并创建目录。
      </p>
    </div>
  </a-modal>

  <a-modal
    v-model:open="linkAppModalOpen"
    :title="`纳管 ${fromEnvLabel} 服务器上的其他前端应用`"
    ok-text="纳入本链路"
    cancel-text="取消"
    @ok="confirmLinkSourceApp"
  >
    <p style="margin-bottom: 12px; color: var(--text-color-secondary); font-size: 13px">
      将同服务器上未自动纳入的前端应用（例如目录外独立站点或移动端）挂接到当前编排中统一对比与同步。
    </p>
    <div style="display: flex; flex-direction: column; gap: 12px">
      <div>
        <div style="font-size: 12px; font-weight: 600; margin-bottom: 4px; color: var(--text-color-secondary)">
          选择上游前端应用
        </div>
        <a-select
          v-model:value="selectedLinkSourceId"
          style="width: 100%"
          show-search
          option-label-prop="title"
          option-filter-prop="searchKey"
          :class="YUYAN_SELECT_CLASS"
          :popup-class-name="YUYAN_SELECT_DROPDOWN_CLASS"
          :list-item-height="56"
          :list-height="260"
          placeholder="请选择要纳管的前端部署目标"
          :options="
            linkableSourceTargets.map((t) =>
              createTwoLineSelectOption({
                value: t.id,
                title: `${t.projectName}${t.remark ? `（${t.remark}）` : ''}${t.listenPort ? ` :${t.listenPort}` : ''}`,
                description: t.deployRoot,
              })
            )
          "
        />
      </div>
      <div>
        <div style="font-size: 12px; font-weight: 600; margin-bottom: 4px; color: var(--text-color-secondary)">
          下游目标目录（可选，留空则优先按同仓库自动匹配）
        </div>
        <a-input
          v-model:value="linkCustomDeployRoot"
          :placeholder="`可选，例如 ${matrix.activeTransition.toBaseRoot || '/opt/yuyan'}/single-app`"
        />
      </div>
    </div>
  </a-modal>
</template>

<style scoped lang="less">
@import '../style.less';
</style>
