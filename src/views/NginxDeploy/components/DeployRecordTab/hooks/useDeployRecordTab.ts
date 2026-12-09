import { computed, nextTick, onBeforeUnmount, ref, watch, type Ref } from 'vue';
import { useTableHeight } from '@yss-ui/hooks';
import type { DeployRecord } from '@/api/deploy';
import { describeRecordFailureReason, getDeployRecordStatusPresentation } from '../../../constant';
import { useDeployTabTableLayout } from '../../../hooks/useDeployTabTableLayout';
import {
  buildCommitUrl,
  buildRecordRowMetaMap,
  createFailureTipPayload,
  TABLE_DEFAULT_HEIGHT,
  TABLE_MIN_HEIGHT,
  type DeployRecordRowMeta,
} from '../constant';

/** 发布历史 Tab Hook 入参 */
interface UseDeployRecordTabOptions {
  /** 激活状态 */
  active: Ref<boolean>;
  /** 加载中状态 */
  loading: Ref<boolean>;
  /** 发布记录列表 */
  records: Ref<DeployRecord[]>;
  /** 分页大小 */
  pageSize: Ref<number>;
}

/**
 * 发布历史 Tab 逻辑 Hook
 * @param options 参数配置
 * @returns 表格高度与行展示元数据查询方法
 */
export function useDeployRecordTab(options: UseDeployRecordTabOptions) {
  const tableAreaRef = ref<HTMLElement>();

  const { tableHeight: rawTableHeight, recalculateHeight } = useTableHeight(tableAreaRef, {
    minHeight: TABLE_MIN_HEIGHT,
    defaultHeight: TABLE_DEFAULT_HEIGHT,
    withPagination: true,
  });

  /** 限制表格最小高度，避免 hook 内部 availableHeight <= minHeight 时 fallback 到 0 的 Bug */
  const tableHeight = computed(() => {
    return rawTableHeight.value > TABLE_MIN_HEIGHT ? rawTableHeight.value : TABLE_MIN_HEIGHT;
  });

  useDeployTabTableLayout({
    active: options.active,
    recalculateHeight,
  });

  let recalcFrame = 0;

  /** 等待视图更新后合并到单帧重新计算表格高度（仅在激活且非加载中时执行，避免强制回流风暴） */
  const recalculateAfterRender = async () => {
    if (!options.active.value || options.loading.value) return;
    await nextTick();
    if (!options.active.value || recalcFrame) return;
    recalcFrame = requestAnimationFrame(() => {
      recalcFrame = 0;
      if (options.active.value) recalculateHeight();
    });
  };

  watch([options.loading, () => options.records.value.length, options.pageSize], recalculateAfterRender, {
    flush: 'post',
  });

  onBeforeUnmount(() => {
    if (recalcFrame) {
      cancelAnimationFrame(recalcFrame);
      recalcFrame = 0;
    }
  });

  /**
   * 状态列悬浮说明：生效分界状态（结果未知 / 补记）优先，其次是失败原因。
   * @param record 发布记录
   * @returns 悬浮文案，空串表示不提示
   */
  const resolveStatusTooltip = (record: DeployRecord): string => {
    const presentationTip = getDeployRecordStatusPresentation(record).tooltip;
    if (presentationTip) return presentationTip;
    return record.status === 'failed'
      ? describeRecordFailureReason(record)?.tooltip || record.message || '执行失败，详情请查看操作日志'
      : '';
  };

  /** 批量预计算所有行只读元数据，避免模板渲染期重复正则/拼接与新建 scope 对象 */
  const rowMetaMap = computed(() =>
    buildRecordRowMetaMap(options.records.value, {
      buildCommitUrl,
      getStatusLabel: (record) => getDeployRecordStatusPresentation(record).label,
      getStatusColor: (record) => getDeployRecordStatusPresentation(record).color,
      getFailureTooltip: resolveStatusTooltip,
    })
  );

  /**
   * 获取单行记录的预计算展示元数据。
   * @param record 发布记录
   * @returns 行展示元数据
   */
  const getRowMeta = (record: DeployRecord): DeployRecordRowMeta<DeployRecord> => {
    const cached = rowMetaMap.value.get(record.id);
    if (cached) return cached;
    return {
      commitUrl: buildCommitUrl(record),
      statusLabel: getDeployRecordStatusPresentation(record).label,
      statusColor: getDeployRecordStatusPresentation(record).color,
      failureTipPayload: createFailureTipPayload(resolveStatusTooltip(record)),
      actionScope: { row: record },
    };
  };

  /**
   * 获取单行记录的 GitLab 提交链接。
   * @param record 发布记录
   * @returns GitLab 提交详情链接
   */
  const getCommitUrl = (record: DeployRecord): string => {
    return getRowMeta(record).commitUrl;
  };

  return {
    tableAreaRef,
    tableHeight,
    recalculateAfterRender,
    getRowMeta,
    getCommitUrl,
  };
}
