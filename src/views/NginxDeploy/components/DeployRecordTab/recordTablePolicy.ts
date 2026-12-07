/**
 * 发布历史表格滚动与行展示元数据策略（纯函数，可直接供 node --test 单测）。
 */

/** 横向虚拟滚动配置：仅 13 列，关闭 X 轴虚拟滚动走浏览器原生 GPU 合成滚动，避免横向滚动时反复卸载/重建单元格 */
export const TABLE_VIRTUAL_X_CONFIG = { enabled: false } as const;

/** 纵向虚拟滚动配置：20/50 条常规分页走原生 GPU 合成滚动；显式 mode: 'scroll' 避免 WKWebView 滚轮劫持与同帧吞位移 */
export const TABLE_VIRTUAL_Y_CONFIG = { enabled: true, gt: 50, oSize: 10, mode: 'scroll' } as const;

/** 失败诊断浮层配置（稳定对象引用，配合 v-fast-tip 零 diff 跳过更新） */
export interface FailureTipPayload {
  title: string;
  placement: 'topLeft';
  maxWidth: number;
  preLine: boolean;
}

/** 发布历史表格行预计算元数据 */
export interface DeployRecordRowMeta<TRecord> {
  /** GitLab 提交详情链接 */
  commitUrl: string;
  /** 状态文案 */
  statusLabel: string;
  /** 状态 Tag 颜色 */
  statusColor: string;
  /** 失败诊断浮层配置（非 failed 行为 undefined） */
  failureTipPayload?: FailureTipPayload;
  /** 稳定的 RowActionBar 作用域对象，避免模板每次渲染新建 `{ row }` 导致子组件 computed 失效 */
  actionScope: { row: TRecord };
}

/** 元数据构建依赖函数 */
export interface RecordRowMetaResolvers<TRecord> {
  buildCommitUrl: (record: TRecord) => string;
  getStatusLabel: (record: TRecord) => string;
  getStatusColor: (record: TRecord) => string;
  getFailureTooltip: (record: TRecord) => string;
}

/** 构建失败状态浮层配置 */
export const createFailureTipPayload = (tooltip: string): FailureTipPayload | undefined => {
  const normalized = tooltip.trim();
  if (!normalized) return undefined;
  return {
    title: normalized,
    placement: 'topLeft',
    maxWidth: 520,
    preLine: true,
  };
};

/**
 * 批量预计算发布历史表格各行只读展示元数据。
 * @param records 发布记录列表
 * @param resolvers 字段解析器
 * @returns 以记录 ID 为键的元数据映射
 */
export function buildRecordRowMetaMap<TRecord extends { id: number }>(
  records: readonly TRecord[],
  resolvers: RecordRowMetaResolvers<TRecord>
): Map<number, DeployRecordRowMeta<TRecord>> {
  const map = new Map<number, DeployRecordRowMeta<TRecord>>();
  for (const record of records) {
    map.set(record.id, {
      commitUrl: resolvers.buildCommitUrl(record),
      statusLabel: resolvers.getStatusLabel(record),
      statusColor: resolvers.getStatusColor(record),
      failureTipPayload: createFailureTipPayload(resolvers.getFailureTooltip(record)),
      actionScope: { row: record },
    });
  }
  return map;
}
