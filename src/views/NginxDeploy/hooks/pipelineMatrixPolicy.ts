/**
 * 发布编排版本矩阵与目标折叠纯策略模块（无 Vue 运行时依赖，便于单测直接覆盖）。
 */

import type { DeployTarget } from '@/api/deploy';
import type {
  DeployPipeline,
  PipelineMatrixRow,
  PipelineRowDiffStatus,
  PromotionSyncMode,
} from '@/api/deployPipeline';

/** 矩阵状态筛选胶囊 Key */
export type PipelineMatrixFilterPill =
  | 'all'
  | 'pending'
  | 'ahead'
  | 'notDeployed'
  | 'aligned'
  | 'ambiguous'
  | 'excluded';

/** 矩阵状态展示元信息 */
export interface DiffStatusMeta {
  label: string;
  color: string;
  shortDesc: string;
}

/** 版本差异状态展示映射 */
export const PIPELINE_DIFF_STATUS_META: Record<PipelineRowDiffStatus, DiffStatusMeta> = {
  ahead: { label: '待同步（领先）', color: 'processing', shortDesc: '上游已发布新版本，可同步到下游' },
  notDeployed: { label: '未同步', color: 'warning', shortDesc: '下游尚未部署，首次同步将自动建路径' },
  aligned: { label: '已对齐', color: 'success', shortDesc: '上下游当前运行相同版本' },
  sourceNotDeployed: { label: '上游未发布', color: 'default', shortDesc: '需先在上游完成一次成功发布' },
  ambiguous: { label: '待绑定', color: 'error', shortDesc: '下游存在多目标歧义或需手动绑定' },
  excluded: { label: '已排除', color: 'default', shortDesc: '已从本链路同步范围排除' },
};

/** 同步模式文案映射 */
export const PROMOTION_SYNC_MODE_LABELS: Record<PromotionSyncMode, string> = {
  artifactSync: '复用产物直推',
  rebuildCommit: '同 Commit 重建',
};

/**
 * 获取同步模式中文展示名称。
 * @param mode 同步模式
 * @returns 中文标签
 */
export function getPromotionSyncModeLabel(mode?: string | null): string {
  return mode === 'rebuildCommit' ? PROMOTION_SYNC_MODE_LABELS.rebuildCommit : PROMOTION_SYNC_MODE_LABELS.artifactSync;
}

/**
 * 判断矩阵行是否允许勾选进入批量同步。
 * @param row 矩阵行
 * @returns 是否允许勾选
 */
export function isPipelineRowBatchSelectable(row: Pick<PipelineMatrixRow, 'canPromote' | 'diffStatus'>): boolean {
  if (!row.canPromote) return false;
  return row.diffStatus === 'ahead' || row.diffStatus === 'notDeployed' || row.diffStatus === 'aligned';
}

/**
 * 按筛选胶囊与关键字过滤矩阵行。
 * @param rows 原始矩阵行
 * @param pill 状态胶囊
 * @param keyword 搜索关键字
 * @returns 过滤后的行列表
 */
export function filterPipelineMatrixRows(
  rows: PipelineMatrixRow[],
  pill: PipelineMatrixFilterPill,
  keyword = ''
): PipelineMatrixRow[] {
  const kw = keyword.trim().toLowerCase();
  return rows.filter((row) => {
    if (pill === 'pending') {
      if (row.diffStatus !== 'ahead' && row.diffStatus !== 'notDeployed') return false;
    } else if (pill !== 'all' && row.diffStatus !== pill) {
      return false;
    }
    if (!kw) return true;
    const haystack = [
      row.sourceTarget.projectName,
      row.sourceTarget.projectDescription,
      row.sourceTarget.projectPath,
      row.sourceTarget.remark,
      row.sourceTarget.listenPort ? `:${row.sourceTarget.listenPort}` : '',
      row.relativePath,
      row.sourceTarget.deployRoot,
      row.derivedDeployRoot,
      row.sourceVersion?.commitSha,
      row.sourceVersion?.commitMessage,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(kw);
  });
}

/**
 * 统计待同步数量（领先 + 未同步）。
 * @param summary 矩阵统计摘要
 * @returns 待同步应用总数
 */
export function countPendingPromotionApps(summary?: { ahead?: number; notDeployed?: number } | null): number {
  return Number(summary?.ahead || 0) + Number(summary?.notDeployed || 0);
}

/**
 * 在部署目标列表中按「显示编排托管目标」开关过滤目标，并返回隐藏数量。
 * @param targets 全部待展示目标
 * @param showManaged 是否展开编排自动派生的托管目标
 * @returns 可见目标列表与隐藏计数
 */
export function filterTargetsByManagedVisibility<T extends Pick<DeployTarget, 'managedByPipelineId'>>(
  targets: T[],
  showManaged: boolean
): { visibleTargets: T[]; hiddenManagedCount: number } {
  if (showManaged) {
    return { visibleTargets: targets, hiddenManagedCount: 0 };
  }
  const visibleTargets: T[] = [];
  let hiddenManagedCount = 0;
  for (const item of targets) {
    if (item.managedByPipelineId) {
      hiddenManagedCount += 1;
    } else {
      visibleTargets.push(item);
    }
  }
  return { visibleTargets, hiddenManagedCount };
}

/** 轻量级目标下游编排徽标信息（前端本地基于已加载编排与目标即时推导，零额外 N+1 请求） */
export interface TargetPipelineBadge {
  pipelineId: number;
  pipelineName: string;
  fromStageId: number;
  fromEnvLabel: string;
  toStageId: number;
  toEnvLabel: string;
  syncMode: PromotionSyncMode;
}

/**
 * 规范化 POSIX 路径用于前缀判断。
 * @param raw 原始路径
 * @returns 规范路径
 */
function normalizeSimplePath(raw: string): string {
  const cleaned = String(raw || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  return cleaned.length > 1 && cleaned.endsWith('/') ? cleaned.slice(0, -1) : cleaned;
}

/**
 * 构建 `sourceTargetId -> 下游编排徽标列表` 索引表，用于目标列表与发布历史零开销展示「同步到 UAT」入口。
 * @param pipelines 已加载的编排链路
 * @param allTargets 全部部署目标
 * @returns Map<targetId, TargetPipelineBadge[]>
 */
export function buildTargetPipelineBadgeMap(
  pipelines: DeployPipeline[],
  allTargets: Array<Pick<DeployTarget, 'id' | 'serverId' | 'deployRoot' | 'projectType'>>
): Map<number, TargetPipelineBadge[]> {
  const map = new Map<number, TargetPipelineBadge[]>();
  const frontendTargets = allTargets.filter((t) => (t.projectType || 'frontend') === 'frontend');

  for (const pipeline of pipelines) {
    if (!pipeline.enabled || !pipeline.stages || pipeline.stages.length < 2) continue;
    for (let i = 0; i < pipeline.stages.length - 1; i += 1) {
      const fromStage = pipeline.stages[i];
      const toStage = pipeline.stages[i + 1];
      const scopeMode = fromStage.scopeMode || (fromStage.anchorTargetId ? 'anchor' : 'server');
      const baseRoot = normalizeSimplePath(
        scopeMode === 'anchor'
          ? fromStage.anchorDeployRoot || fromStage.baseDeployRoot
          : fromStage.baseDeployRoot || fromStage.anchorDeployRoot
      );
      const prefix = baseRoot === '/' ? '/' : `${baseRoot}/`;

      const overrideMap = new Map(
        (pipeline.overrides || [])
          .filter((ov) => Number(ov.toStageId) === Number(toStage.id))
          .map((ov) => [Number(ov.sourceTargetId), ov])
      );

      for (const target of frontendTargets) {
        if (Number(target.serverId) !== Number(fromStage.serverId)) continue;
        const tid = Number(target.id);
        const ov = overrideMap.get(tid);
        if (ov?.excluded) continue;

        const normRoot = normalizeSimplePath(target.deployRoot);
        let included = false;
        if (scopeMode === 'server') {
          included = true;
        } else if (scopeMode === 'root') {
          const inRoot = Boolean(baseRoot && (normRoot === baseRoot || normRoot.startsWith(prefix)));
          included = inRoot || Boolean(ov);
        } else {
          const isAnchor = Boolean(fromStage.anchorTargetId) && tid === Number(fromStage.anchorTargetId);
          const isNestedMicro = Boolean(baseRoot && normRoot !== baseRoot && normRoot.startsWith(prefix));
          const isLinked = Boolean(ov);
          included = isAnchor || isNestedMicro || isLinked;
        }
        if (!included) continue;

        const badge: TargetPipelineBadge = {
          pipelineId: pipeline.id,
          pipelineName: pipeline.name,
          fromStageId: fromStage.id,
          fromEnvLabel: fromStage.envLabel,
          toStageId: toStage.id,
          toEnvLabel: toStage.envLabel,
          syncMode: (ov?.syncMode || toStage.syncMode || 'artifactSync') as PromotionSyncMode,
        };
        const existing = map.get(tid) || [];
        existing.push(badge);
        map.set(tid, existing);
      }
    }
  }
  return map;
}
