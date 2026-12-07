/**
 * 部署目标表格滚动与行展示元数据策略（纯函数，可直接供 node --test 单测）。
 */

import type { TargetSiteMeta } from '../DeployTargetSiteSummaryCell/constant';

/** 横向虚拟滚动配置：仅 8-10 列，关闭 X 轴虚拟滚动走浏览器原生 GPU 合成滚动，避免横向滚动反复卸载重建单元格 */
export const TARGET_TABLE_VIRTUAL_X_CONFIG = { enabled: false } as const;

/** 纵向虚拟滚动配置：常规 50 条以内走原生 GPU 合成滚动；显式 mode: 'scroll' 避免 WKWebView 滚轮劫持与同帧吞位移 */
export const TARGET_TABLE_VIRTUAL_Y_CONFIG = { enabled: true, gt: 50, oSize: 10, mode: 'scroll' } as const;

/** 表格默认高度与最小高度 */
export const TARGET_TABLE_DEFAULT_HEIGHT = 420;
export const TARGET_TABLE_MIN_HEIGHT = 240;

/** 表格行高与表头高度配置 */
export const TARGET_TABLE_CELL_CONFIG = { height: 58 } as const;
export const TARGET_TABLE_HEADER_HEIGHT = 42;

/** 部署目标表格行预计算元数据 */
export interface DeployTargetRowMeta<TTarget> {
  /** 预计算后的站点摘要元数据（供项目名称列与站点摘要列共享，消除每行重复 2 次 URL/正则解析） */
  siteMeta: TargetSiteMeta;
  /** 分支胶囊悬浮提示 */
  branchTip: string;
  /** 路由路径悬浮提示 */
  routeTip: string;
  /** Nginx 实例胶囊悬浮提示 */
  instancePillTip: string;
  /** 稳定的 RowActionBar 作用域对象，避免模板每次渲染新建 `{ row }` 导致子组件 computed 失效 */
  actionScope: { row: TTarget };
}

/**
 * 构建单行站点摘要路由提示文本。
 * @param siteMeta 站点摘要元数据
 * @returns 路由提示文本
 */
export const buildTargetRouteTip = (siteMeta: TargetSiteMeta): string => {
  if (siteMeta.showSiteConfig) return `${siteMeta.domainText} → ${siteMeta.destinationText}`;
  if (siteMeta.showDeploymentPath) return siteMeta.destinationText;
  return '';
};

/**
 * 构建单行 Nginx 实例胶囊提示文本。
 * @param siteMeta 站点摘要元数据
 * @returns 实例提示文本
 */
export const buildTargetInstancePillTip = (siteMeta: TargetSiteMeta): string => {
  if (!siteMeta.instanceName) return '';
  return `关联实例：${siteMeta.instanceName} (${siteMeta.instanceTypeLabel || '默认'})${siteMeta.listenPort ? ` · 端口 :${siteMeta.listenPort}` : ''}`;
};

/**
 * 批量预计算部署目标表格各行只读展示元数据。
 * @param targets 部署目标列表
 * @param resolveSiteMeta 站点摘要计算函数
 * @returns 以目标 ID 为键的元数据映射
 */
export function buildTargetRowMetaMap<TTarget extends { id: number; defaultBranch?: string | null }>(
  targets: readonly TTarget[],
  resolveSiteMeta: (target: TTarget) => TargetSiteMeta
): Map<number, DeployTargetRowMeta<TTarget>> {
  const map = new Map<number, DeployTargetRowMeta<TTarget>>();
  for (const target of targets) {
    const siteMeta = resolveSiteMeta(target);
    map.set(target.id, {
      siteMeta,
      branchTip: String(target.defaultBranch || '').trim() || '-',
      routeTip: buildTargetRouteTip(siteMeta),
      instancePillTip: buildTargetInstancePillTip(siteMeta),
      actionScope: { row: target },
    });
  }
  return map;
}
