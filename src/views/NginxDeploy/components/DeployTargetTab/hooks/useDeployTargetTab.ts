import { computed, nextTick, onBeforeUnmount, ref, watch, type Ref } from 'vue';
import { useTableHeight } from '@yss-ui/hooks';
import type { DeployTarget } from '@/api/deploy';
import { useDeployTabTableLayout } from '../../../hooks/useDeployTabTableLayout';
import { getSiteReadinessStatus } from '../../DeployTargetSiteSummaryCell/constant';
import {
  buildTargetInstancePillTip,
  buildTargetRouteTip,
  buildTargetRowMetaMap,
  TARGET_TABLE_DEFAULT_HEIGHT,
  TARGET_TABLE_MIN_HEIGHT,
  type DeployTargetRowMeta,
} from '../targetTablePolicy';

/** 部署目标 Tab Hook 入参 */
interface UseDeployTargetTabOptions {
  /** 当前 Tab 是否激活 */
  active: Ref<boolean>;
  /** 列表加载中状态 */
  loading: Ref<boolean>;
  /** 实际展示的部署目标列表 */
  displayTargets: Ref<DeployTarget[]>;
}

/**
 * 部署目标 Tab 表格高度与行元数据预计算 Hook。
 * @param options 参数配置
 * @returns 表格容器引用、自适应高度与行元数据查询方法
 */
export function useDeployTargetTab(options: UseDeployTargetTabOptions) {
  const tableAreaRef = ref<HTMLElement>();

  const { tableHeight: rawTableHeight, recalculateHeight } = useTableHeight(tableAreaRef, {
    minHeight: TARGET_TABLE_MIN_HEIGHT,
    defaultHeight: TARGET_TABLE_DEFAULT_HEIGHT,
  });

  /** 限制表格最小高度，避免 hook 内部 availableHeight <= minHeight 时 fallback 到 0 的 Bug */
  const tableHeight = computed(() => {
    return rawTableHeight.value > TARGET_TABLE_MIN_HEIGHT ? rawTableHeight.value : TARGET_TABLE_MIN_HEIGHT;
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

  watch([options.loading, () => options.displayTargets.value.length], recalculateAfterRender, {
    flush: 'post',
  });

  onBeforeUnmount(() => {
    if (recalcFrame) {
      cancelAnimationFrame(recalcFrame);
      recalcFrame = 0;
    }
  });

  /** 批量预计算所有可见行的只读展示元数据（共享 siteMeta + 稳定 actionScope 引用） */
  const rowMetaMap = computed(() => buildTargetRowMetaMap(options.displayTargets.value, getSiteReadinessStatus));

  /**
   * 获取单行部署目标的预计算展示元数据。
   * @param row 部署目标行
   * @returns 行展示元数据
   */
  const getRowMeta = (row: DeployTarget): DeployTargetRowMeta<DeployTarget> => {
    const cached = rowMetaMap.value.get(row.id);
    if (cached) return cached;
    const siteMeta = getSiteReadinessStatus(row);
    return {
      siteMeta,
      branchTip: String(row.defaultBranch || '').trim() || '-',
      routeTip: buildTargetRouteTip(siteMeta),
      instancePillTip: buildTargetInstancePillTip(siteMeta),
      actionScope: { row },
    };
  };

  return {
    tableAreaRef,
    tableHeight,
    getRowMeta,
  };
}
