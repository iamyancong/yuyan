/**
 * 发布编排画布纯策略引擎（零 Vue 运行时依赖，便于直接运行 Node 单元测试）。
 * @description 负责：
 * 1. 后端 DeployPipeline 与画布 nodes/edges 之间的双向无损映射；
 * 2. 拖拽连线防自环/防成环与单链平滑重连规则；
 * 3. 从画布有向图反解线性有序阶段列表并输出结构化诊断；
 * 4. 门户主应用下属微应用数量统计与服务器门户资产聚合；
 * 5. 自动整齐布局与一键模板初始化。
 */

import type { Connection } from '@xyflow/vue';
import {
  computeLayeredLayout,
  estimateEdgeLabelWidth,
  type AutoLayoutOptions,
} from './pipelineAutoLayout.ts';
import type { DeployServer, DeployTarget } from '@/api/deploy';
import type {
  DeployPipeline,
  DeployPipelineMatrix,
  DeployPipelinePayload,
  PipelineScopeMode,
  PromotionSyncMode,
} from '@/api/deployPipeline';
import type {
  AssetDockGroup,
  AssetDockGroupBy,
  AssetDockGroupItem,
  PipelinePromotionFlowEdge,
  PipelineStageFlowNode,
  PipelineTemplateKey,
  ServerPortalAsset,
  ServerScopeAsset,
  StageNodeData,
  StageNodeRole,
} from '../types';

/** 画布节点默认排布几何常量（高密度精致比例，一屏可直观浏览 3~4 个阶段） */
export const CANVAS_LAYOUT = {
  /** 首个阶段节点 X 起点 */
  START_X: 56,
  /** 主链节点默认 Y 坐标 */
  MAIN_Y: 112,
  /** 相邻阶段水平间距（236px 卡片宽 + 264px 连线区，容纳「复用产物直推 N 待同步 同步」标签及两侧可见连线/箭头） */
  HORIZONTAL_GAP: 500,
  /** 未连线草稿节点的纵向偏移 */
  ORPHAN_ROW_Y: 310,
  /** 未连线草稿节点的水平间距 */
  ORPHAN_GAP: 276,
} as const;

/** 快捷环境标签预设 */
export const ENV_LABEL_PRESETS = ['SIT', 'UAT', 'PRE', 'PROD', 'TEST', 'DEMO'] as const;

/** 线性拓扑解析结果 */
export type ResolveLinearStagesResult =
  | {
      ok: true;
      orderedNodeIds: string[];
      stages: DeployPipelinePayload['stages'];
    }
  | {
      ok: false;
      error: string;
      focusNodeId?: string;
    };

/** 画布连线操作结果 */
export interface ConnectCanvasEdgeResult {
  ok: boolean;
  edges: PipelinePromotionFlowEdge[];
  createdEdgeId?: string;
  replacedCount: number;
  reason?: string;
}

/** 左侧资产库分组过滤参数 */
export interface BuildAssetDockGroupsOptions {
  /** 分组维度：按项目/门户 或 按服务器 */
  groupBy: AssetDockGroupBy;
  /** 搜索关键字（支持服务器、门户名、目录及下属微应用名穿透匹配） */
  keyword?: string;
  /** 当前画布中已使用的锚点目标 ID 集合 */
  usedAnchorTargetIds?: Iterable<number>;
  /** 当前画布节点已绑定的门户名称集合（用于兜底同门户识别） */
  canvasAnchorNames?: Iterable<string>;
  /** 是否隐藏已在画布中的环境项 */
  hideUsed?: boolean;
  /** 是否展示已归属门户主应用的子微应用 */
  showNestedMicroApps?: boolean;
}

/** 左侧资产库分组输出结果 */
export interface BuildAssetDockGroupsResult {
  groups: AssetDockGroup[];
  /** 当前过滤模式（含/不含子微应用）下的基础资产总数 */
  visibleBaseCount: number;
  /** 搜索与「隐藏已入画布」后的最终展示条目总数 */
  matchedCount: number;
  /** 被默认去噪隐藏的子微应用数量 */
  hiddenMicroAppCount: number;
  /** 在当前可见基础集合中已入画布的条目数量 */
  usedVisibleCount: number;
}

/** 规范化 POSIX 路径（去除尾部多余斜杠） */
function normalizePosixPath(raw: string): string {
  const cleaned = String(raw || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  return cleaned.length > 1 && cleaned.endsWith('/') ? cleaned.slice(0, -1) : cleaned;
}

/** 获取 POSIX 路径父目录（浏览器与 Node 通用） */
function posixDirname(rawPath: string): string {
  const clean = normalizePosixPath(rawPath);
  if (!clean || clean === '/') return '';
  const idx = clean.lastIndexOf('/');
  if (idx <= 0) return '/';
  return clean.slice(0, idx);
}

/** 获取 POSIX 路径末段名称 */
function posixBasename(rawPath: string): string {
  const clean = normalizePosixPath(rawPath);
  if (!clean || clean === '/') return '';
  const idx = clean.lastIndexOf('/');
  return idx < 0 ? clean : clean.slice(idx + 1);
}

const LOCAL_CONTAINER_DIRS = new Set([
  'html',
  'www',
  'web',
  'frontend',
  'static',
  'public',
  'sites',
  'htdocs',
  'nginx',
  'root',
  'webroot',
]);

/**
 * 为单台服务器在本地快速推断推荐基准部署根目录与候选项（与后端推断算法同源，供画布拖拽与检查器实时反馈）。
 * @param server 服务器对象
 * @param allTargets 全部部署目标
 * @returns 推荐根目录与候选列表
 */
export function inferLocalServerBaseRoot(
  server: Pick<DeployServer, 'id' | 'defaultDeployRoot' | 'nginxInstances'> | null | undefined,
  allTargets: Array<Pick<DeployTarget, 'id' | 'serverId' | 'deployRoot' | 'projectType' | 'applicationKind' | 'managedByPipelineId' | 'projectName'>>
): { recommendedRoot: string; candidates: Array<{ path: string; reason: string; appCount: number }> } {
  const serverId = Number(server?.id || 0);
  if (!serverId) return { recommendedRoot: '', candidates: [] };

  const serverTargets = (allTargets || []).filter(
    (t) => (t.projectType || 'frontend') === 'frontend' && Number(t.serverId) === serverId
  );
  const nonManaged = serverTargets.filter((t) => !t.managedByPipelineId);
  const samples = nonManaged.length > 0 ? nonManaged : serverTargets;

  const votes = new Map<string, { path: string; score: number; reason: string }>();
  const addVote = (rawPath: string | undefined, score: number, reason: string) => {
    const clean = normalizePosixPath(rawPath || '');
    if (!clean || clean === '/') return;
    const prev = votes.get(clean);
    if (!prev) {
      votes.set(clean, { path: clean, score, reason });
    } else {
      prev.score += score;
    }
  };

  const parentFreq = new Map<string, number>();
  for (const t of samples) {
    const clean = normalizePosixPath(t.deployRoot);
    if (!clean || clean === '/') continue;
    const prefix = `${clean}/`;
    const childCount = samples.filter(
      (other) => Number(other.id) !== Number(t.id) && normalizePosixPath(other.deployRoot).startsWith(prefix)
    ).length;
    if (childCount > 0) {
      addVote(clean, 8 + childCount * 6, `包含 ${childCount} 个子路径微应用`);
    }
    if (t.applicationKind === 'main') {
      addVote(clean, 5, '门户主应用部署目录');
    }
    const parent = posixDirname(clean);
    if (parent && parent !== '/' && parent !== clean) {
      parentFreq.set(parent, (parentFreq.get(parent) || 0) + 1);
      if (samples.length === 1 && t.applicationKind === 'micro') {
        addVote(parent, 7, '微应用所在公共父目录');
      }
    }
  }

  for (const [parent, count] of parentFreq.entries()) {
    const leaf = posixBasename(parent).toLowerCase();
    if (count >= 2) {
      addVote(parent, count * 4 + (LOCAL_CONTAINER_DIRS.has(leaf) ? 4 : 0), `${count} 个前端应用的公共父目录`);
    } else if (LOCAL_CONTAINER_DIRS.has(leaf)) {
      addVote(parent, 3, '静态资源容器父目录');
    }
  }

  if (server?.defaultDeployRoot) {
    addVote(server.defaultDeployRoot, samples.length === 0 ? 10 : 3, '服务器默认静态根目录');
  }
  const insts = Array.isArray(server?.nginxInstances) ? server.nginxInstances : [];
  for (const inst of insts) {
    const defaultRoot = (inst as any)?.defaultDeployRoot || (inst as any)?.htmlRoot;
    if (defaultRoot) {
      addVote(defaultRoot, (inst as any)?.isDefault ? 4 : 2, `Nginx 实例目录`);
    }
  }
  if (samples.length === 1) {
    addVote(samples[0].deployRoot, 2, '已配置前端目标目录');
  }

  const candidates = Array.from(votes.values())
    .map((entry) => {
      const prefix = `${entry.path}/`;
      const appCount = serverTargets.filter((t) => {
        const clean = normalizePosixPath(t.deployRoot);
        return clean === entry.path || clean.startsWith(prefix);
      }).length;
      return {
        path: entry.path,
        reason: entry.reason,
        appCount,
        _score: entry.score + Math.min(appCount, 20) * 0.5,
      };
    })
    .sort((a, b) => b._score - a._score || b.appCount - a.appCount || b.path.length - a.path.length)
    .slice(0, 6)
    .map(({ _score: _, ...rest }) => rest);

  return {
    recommendedRoot: candidates[0]?.path || '',
    candidates,
  };
}

/** 阶段应用统计结果 */
export interface StageScopedAppsSummary<T> {
  appCount: number;
  mainAppCount: number;
  microAppCount: number;
  linkedAppCount: number;
  items: Array<{ target: T; role: 'anchor' | 'micro' | 'linked'; relativePath: string }>;
}

/**
 * 按阶段作用域模式（server / root / anchor）计算该阶段节点纳入的前端应用明细与分类计数。
 * @param stageLike 阶段配置（serverId / scopeMode / baseDeployRoot / anchorTargetId）
 * @param allTargets 全部部署目标
 * @returns 纳入的前端应用与分类计数
 */
export function countStageScopedApps<
  T extends Pick<DeployTarget, 'id' | 'serverId' | 'deployRoot' | 'projectType' | 'applicationKind' | 'projectName'>
>(
  stageLike: {
    serverId?: number | null;
    scopeMode?: PipelineScopeMode | null;
    baseDeployRoot?: string | null;
    anchorTargetId?: number | null;
    anchorDeployRoot?: string | null;
  },
  allTargets: T[]
): StageScopedAppsSummary<T> {
  const serverId = Number(stageLike.serverId || 0);
  if (!serverId) {
    return { appCount: 0, mainAppCount: 0, microAppCount: 0, linkedAppCount: 0, items: [] };
  }

  const serverTargets = (allTargets || []).filter(
    (item) => (item.projectType || 'frontend') === 'frontend' && Number(item.serverId) === serverId
  );
  const scopeMode: PipelineScopeMode =
    stageLike.scopeMode || (stageLike.anchorTargetId ? 'anchor' : 'server');
  const anchorTarget = stageLike.anchorTargetId
    ? serverTargets.find((item) => Number(item.id) === Number(stageLike.anchorTargetId)) || null
    : null;

  if (scopeMode === 'anchor') {
    const effectiveAnchor =
      anchorTarget ||
      (stageLike.anchorTargetId && stageLike.anchorDeployRoot
        ? ({
            id: Number(stageLike.anchorTargetId),
            serverId,
            deployRoot: stageLike.anchorDeployRoot,
            projectType: 'frontend',
            applicationKind: 'main',
            projectName: '',
          } as T)
        : null);
    if (!effectiveAnchor) {
      return { appCount: 0, mainAppCount: 0, microAppCount: 0, linkedAppCount: 0, items: [] };
    }
    const baseRoot = normalizePosixPath(effectiveAnchor.deployRoot);
    const micros = discoverNestedMicroApps(effectiveAnchor, serverTargets);
    const items: Array<{ target: T; role: 'anchor' | 'micro' | 'linked'; relativePath: string }> = [
      ...(anchorTarget ? [{ target: anchorTarget, role: 'anchor' as const, relativePath: '' }] : []),
      ...micros.map((m) => ({
        target: m,
        role: 'micro' as const,
        relativePath: normalizePosixPath(m.deployRoot).slice(baseRoot.length).replace(/^\/+/, ''),
      })),
    ];
    return {
      appCount: 1 + micros.length,
      mainAppCount: 1,
      microAppCount: micros.length,
      linkedAppCount: 0,
      items,
    };
  }

  const baseRoot = normalizePosixPath(
    stageLike.baseDeployRoot || anchorTarget?.deployRoot || stageLike.anchorDeployRoot || ''
  );
  const prefix = baseRoot === '/' ? '/' : baseRoot ? `${baseRoot}/` : '';

  const items: Array<{ target: T; role: 'anchor' | 'micro' | 'linked'; relativePath: string }> = [];
  let mainAppCount = 0;
  let microAppCount = 0;
  let linkedAppCount = 0;

  for (const item of serverTargets) {
    const normRoot = normalizePosixPath(item.deployRoot);
    const isSelf = Boolean(baseRoot && normRoot === baseRoot);
    const isChild = Boolean(baseRoot && !isSelf && normRoot.startsWith(prefix));
    const inBase = isSelf || isChild;
    if (scopeMode === 'root' && !inBase) continue;

    const rel = isChild ? normRoot.slice(baseRoot.length).replace(/^\/+/, '') : '';
    const isMain =
      (anchorTarget && Number(item.id) === Number(anchorTarget.id)) ||
      item.applicationKind === 'main' ||
      isSelf;
    const role: 'anchor' | 'micro' | 'linked' = isMain
      ? 'anchor'
      : inBase || item.applicationKind === 'micro'
        ? 'micro'
        : 'linked';

    if (role === 'anchor') mainAppCount += 1;
    else if (role === 'micro') microAppCount += 1;
    else linkedAppCount += 1;

    items.push({ target: item, role, relativePath: rel });
  }

  items.sort((a, b) => {
    const order = { anchor: 0, micro: 1, linked: 2 };
    if (order[a.role] !== order[b.role]) return order[a.role] - order[b.role];
    return (
      a.relativePath.localeCompare(b.relativePath) ||
      String(a.target.projectName || '').localeCompare(String(b.target.projectName || ''))
    );
  });

  return {
    appCount: items.length,
    mainAppCount,
    microAppCount,
    linkedAppCount,
    items,
  };
}

/**
 * 构建左侧资产库「整台服务器环境」快捷资产列表（一键拖入整服全部前端应用）。
 * @param servers 服务器列表
 * @param allTargets 全部部署目标
 * @returns 整服环境资产卡片列表
 */
export function buildServerScopeAssets(
  servers: DeployServer[],
  allTargets: DeployTarget[]
): ServerScopeAsset[] {
  return (servers || [])
    .map((server) => {
      const rootInfo = inferLocalServerBaseRoot(server, allTargets);
      const summary = countStageScopedApps(
        {
          serverId: server.id,
          scopeMode: 'server',
          baseDeployRoot: rootInfo.recommendedRoot,
        },
        allTargets
      );
      return {
        key: `whole-server:${server.id}`,
        serverId: Number(server.id),
        serverName: server.name || `服务器 #${server.id}`,
        serverHost: server.host || '',
        envHint: server.name || '',
        recommendedBaseRoot: rootInfo.recommendedRoot,
        frontendTargetCount: summary.appCount,
        mainAppCount: summary.mainAppCount,
        microAppCount: summary.microAppCount,
        linkedAppCount: summary.linkedAppCount,
        sampleAppNames: summary.items
          .map((it) => String(it.target.projectName || '').trim())
          .filter(Boolean)
          .slice(0, 6),
      };
    })
    .sort((a, b) => b.frontendTargetCount - a.frontendTargetCount || a.serverName.localeCompare(b.serverName));
}

/** 规范化项目/门户分组键 */
function normalizePortalGroupKey(rawName: string | undefined): string {
  return String(rawName || '').trim().toLowerCase();
}

/** 规范化仓库地址键（剥离协议认证、协议前缀与 .git 后缀） */
function normalizeRepositoryKey(rawUrl: string | undefined): string {
  const raw = String(rawUrl || '').trim();
  if (!raw) return '';
  return raw
    .replace(/^https?:\/\/[^@]+@/i, '')
    .replace(/^https?:\/\//i, '')
    .replace(/^ssh:\/\/(?:[^@]+@)?/i, '')
    .replace(/^git@([^:]+):/i, '$1/')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/**
 * 统计某门户锚点目标下自动发现的下属微应用列表。
 * @param anchorTarget 门户主应用目标（或其最小摘要）
 * @param allTargets 全部部署目标
 * @returns 下属前端微应用数组
 */
export function discoverNestedMicroApps<
  T extends Pick<DeployTarget, 'id' | 'serverId' | 'deployRoot' | 'projectType'>
>(
  anchorTarget: Pick<DeployTarget, 'id' | 'serverId' | 'deployRoot'> | null | undefined,
  allTargets: T[]
): T[] {
  if (!anchorTarget || !anchorTarget.serverId || !anchorTarget.deployRoot) return [];
  const anchorRoot = normalizePosixPath(anchorTarget.deployRoot);
  if (!anchorRoot) return [];
  const prefix = anchorRoot === '/' ? '/' : `${anchorRoot}/`;
  return allTargets.filter((item) => {
    if (Number(item.id) === Number(anchorTarget.id)) return false;
    if ((item.projectType || 'frontend') !== 'frontend') return false;
    if (Number(item.serverId) !== Number(anchorTarget.serverId)) return false;
    const itemRoot = normalizePosixPath(item.deployRoot);
    return itemRoot !== anchorRoot && itemRoot.startsWith(prefix);
  });
}

/**
 * 根据目标或服务器名称智能推断环境简称（SIT / UAT / PRE / PROD），并避开已使用名称。
 * @param hint 原始名称提示（如 envName / serverName / targetName）
 * @param usedLabels 当前画布已占用的环境名集合
 * @returns 不重复的环境名称
 */
export function inferUniqueEnvLabel(hint: string, usedLabels: Iterable<string> = []): string {
  const used = new Set(Array.from(usedLabels, (item) => String(item || '').trim().toUpperCase()).filter(Boolean));
  const upperHint = String(hint || '').trim().toUpperCase();

  const knownMatch = ENV_LABEL_PRESETS.find((preset) => upperHint.includes(preset));
  if (knownMatch) {
    if (!used.has(knownMatch)) return knownMatch;
    const nextPreset = ENV_LABEL_PRESETS.find((preset) => !used.has(preset));
    if (nextPreset) return nextPreset;
  }

  const trimmed = String(hint || '').trim();
  if (trimmed && trimmed.length <= 12 && !used.has(trimmed.toUpperCase())) {
    return trimmed;
  }

  const nextPreset = ENV_LABEL_PRESETS.find((preset) => !used.has(preset));
  if (nextPreset) return nextPreset;

  let index = used.size + 1;
  while (used.has(`ENV-${index}`)) {
    index += 1;
  }
  return `ENV-${index}`;
}

/**
 * 聚合左侧「服务器门户资产栏」列表（标注门户归属、下属微应用名与嵌套子微应用标记）。
 * @param servers 服务器列表
 * @param allTargets 全部部署目标
 * @returns 按门户主应用与独立应用优先级排序的资产卡片列表
 */
export function buildServerPortalAssets(
  servers: DeployServer[],
  allTargets: DeployTarget[]
): ServerPortalAsset[] {
  const serverMap = new Map(servers.map((s) => [Number(s.id), s]));
  const frontendTargets = allTargets.filter(
    (t) => (t.projectType || 'frontend') === 'frontend' && !t.managedByPipelineId
  );

  // 预计算同服务器下每个目标最近的父级前端目录（用于识别已归属主应用的子微应用，避免左侧列表被微应用淹没）
  const nearestParentByTargetId = new Map<number, { target: DeployTarget; rootLen: number }>();
  for (const parent of frontendTargets) {
    const parentRootLen = normalizePosixPath(parent.deployRoot).length;
    const children = discoverNestedMicroApps(parent, frontendTargets);
    for (const child of children) {
      const childId = Number(child.id);
      const existing = nearestParentByTargetId.get(childId);
      if (!existing || parentRootLen > existing.rootLen) {
        nearestParentByTargetId.set(childId, { target: parent, rootLen: parentRootLen });
      }
    }
  }

  // 每个门户锚点计算下属微应用数量、名称列表与归属标记
  const assets: ServerPortalAsset[] = frontendTargets.map((target) => {
    const server = serverMap.get(Number(target.serverId));
    const microApps = discoverNestedMicroApps(target, allTargets);
    const applicationKind = target.applicationKind || 'normal';
    const parentRecord = applicationKind === 'main' ? undefined : nearestParentByTargetId.get(Number(target.id));
    const isNestedMicroApp =
      applicationKind !== 'main' && (applicationKind === 'micro' || Boolean(parentRecord));

    return {
      key: `${target.serverId}:${target.id}`,
      serverId: Number(target.serverId),
      serverName: server?.name || target.serverName || `服务器 #${target.serverId}`,
      serverHost: server?.host || target.serverHost || '',
      anchorTargetId: Number(target.id),
      anchorTargetName: target.projectName,
      anchorDeployRoot: target.deployRoot,
      anchorVisitUrl: target.visitUrl || '',
      applicationKind,
      envHint: target.envName || server?.name || '',
      microAppCount: microApps.length,
      portalGroupKey: normalizePortalGroupKey(target.projectName) || `target-${target.id}`,
      repositoryKey: normalizeRepositoryKey(target.repositoryUrl),
      nestedMicroAppNames: Array.from(
        new Set(microApps.map((m) => String(m.projectName || '').trim()).filter(Boolean))
      ),
      isNestedMicroApp,
      parentAnchorTargetName: parentRecord?.target.projectName,
    };
  });

  return assets.sort((a, b) => {
    const aNested = a.isNestedMicroApp ? 1 : 0;
    const bNested = b.isNestedMicroApp ? 1 : 0;
    if (aNested !== bNested) return aNested - bNested;
    const aMain = a.applicationKind === 'main' ? 0 : 1;
    const bMain = b.applicationKind === 'main' ? 0 : 1;
    if (aMain !== bMain) return aMain - bMain;
    if (b.microAppCount !== a.microAppCount) return b.microAppCount - a.microAppCount;
    return a.serverName.localeCompare(b.serverName) || a.anchorTargetName.localeCompare(b.anchorTargetName);
  });
}

/**
 * 将服务器门户资产按「项目/门户」或「服务器」聚类为可折叠分组。
 * @description 支持：
 * 1. 默认去噪隐藏已归属父门户的子微应用（已在画布中或显式开启时保留）；
 * 2. 搜索关键字可穿透命中门户下的子微应用名称并回传命中名单；
 * 3. 与当前画布已有节点同门户的分组自动置顶高亮，方便连续拖入多环境（SIT → UAT → PROD）。
 * @param assets 全量门户资产
 * @param options 分组、过滤与画布上下文选项
 * @returns 分组结构与统计计数
 */
export function buildAssetDockGroups(
  assets: ServerPortalAsset[],
  options: BuildAssetDockGroupsOptions
): BuildAssetDockGroupsResult {
  const {
    groupBy,
    keyword = '',
    usedAnchorTargetIds = [],
    canvasAnchorNames = [],
    hideUsed = false,
    showNestedMicroApps = false,
  } = options;

  const usedSet = new Set(Array.from(usedAnchorTargetIds, (id) => Number(id)).filter((id) => id > 0));
  const canvasPortalKeys = new Set<string>();
  const canvasRepoKeys = new Set<string>();

  for (const name of canvasAnchorNames) {
    const normalized = normalizePortalGroupKey(name);
    if (normalized) canvasPortalKeys.add(normalized);
  }
  for (const asset of assets) {
    if (!usedSet.has(asset.anchorTargetId)) continue;
    if (asset.portalGroupKey) canvasPortalKeys.add(asset.portalGroupKey);
    if (asset.repositoryKey) canvasRepoKeys.add(asset.repositoryKey);
  }

  let hiddenMicroAppCount = 0;
  const baseAssets: ServerPortalAsset[] = [];
  for (const asset of assets) {
    const isUsed = usedSet.has(asset.anchorTargetId);
    if (asset.isNestedMicroApp && !isUsed) {
      hiddenMicroAppCount += 1;
      if (!showNestedMicroApps) continue;
    }
    baseAssets.push(asset);
  }

  let usedVisibleCount = 0;
  for (const asset of baseAssets) {
    if (usedSet.has(asset.anchorTargetId)) usedVisibleCount += 1;
  }

  const kw = keyword.trim().toLowerCase();
  const matchedItems: AssetDockGroupItem[] = [];

  for (const asset of baseAssets) {
    const isUsed = usedSet.has(asset.anchorTargetId);
    if (hideUsed && isUsed) continue;

    if (!kw) {
      matchedItems.push({ asset, isUsed, matchedMicroAppNames: [] });
      continue;
    }

    const directHaystack = [
      asset.serverName,
      asset.serverHost,
      asset.anchorTargetName,
      asset.anchorDeployRoot,
      asset.envHint,
      asset.parentAnchorTargetName || '',
    ]
      .join(' ')
      .toLowerCase();
    const directHit = directHaystack.includes(kw);
    const matchedMicroAppNames = asset.nestedMicroAppNames.filter((name) => name.toLowerCase().includes(kw));

    if (directHit || matchedMicroAppNames.length > 0) {
      matchedItems.push({ asset, isUsed, matchedMicroAppNames });
    }
  }

  const bucketMap = new Map<
    string,
    {
      key: string;
      title: string;
      subtitle: string;
      hasMainPortal: boolean;
      maxMicroAppCount: number;
      isCanvasRelated: boolean;
      items: AssetDockGroupItem[];
    }
  >();

  for (const item of matchedItems) {
    const { asset, isUsed } = item;
    const isAssetCanvasRelated =
      isUsed ||
      canvasPortalKeys.has(asset.portalGroupKey) ||
      Boolean(asset.repositoryKey && canvasRepoKeys.has(asset.repositoryKey));

    const bucketKey = groupBy === 'server' ? `server:${asset.serverId}` : `project:${asset.portalGroupKey}`;
    let bucket = bucketMap.get(bucketKey);
    if (!bucket) {
      bucket = {
        key: bucketKey,
        title: groupBy === 'server' ? asset.serverName : asset.anchorTargetName,
        subtitle: groupBy === 'server' ? asset.serverHost : '',
        hasMainPortal: asset.applicationKind === 'main',
        maxMicroAppCount: asset.microAppCount,
        isCanvasRelated: isAssetCanvasRelated,
        items: [],
      };
      bucketMap.set(bucketKey, bucket);
    } else {
      if (asset.applicationKind === 'main') {
        bucket.hasMainPortal = true;
        if (groupBy === 'project') {
          bucket.title = asset.anchorTargetName;
        }
      }
      if (asset.microAppCount > bucket.maxMicroAppCount) {
        bucket.maxMicroAppCount = asset.microAppCount;
      }
      if (isAssetCanvasRelated) {
        bucket.isCanvasRelated = true;
      }
      if (groupBy === 'server' && !bucket.subtitle && asset.serverHost) {
        bucket.subtitle = asset.serverHost;
      }
    }
    bucket.items.push(item);
  }

  const groups: AssetDockGroup[] = Array.from(bucketMap.values())
    .map((bucket) => {
      const sortedItems = bucket.items.slice().sort((a, b) => {
        const aNested = a.asset.isNestedMicroApp ? 1 : 0;
        const bNested = b.asset.isNestedMicroApp ? 1 : 0;
        if (aNested !== bNested) return aNested - bNested;
        const aMain = a.asset.applicationKind === 'main' ? 0 : 1;
        const bMain = b.asset.applicationKind === 'main' ? 0 : 1;
        if (aMain !== bMain) return aMain - bMain;
        if (b.asset.microAppCount !== a.asset.microAppCount) {
          return b.asset.microAppCount - a.asset.microAppCount;
        }
        return groupBy === 'server'
          ? a.asset.anchorTargetName.localeCompare(b.asset.anchorTargetName)
          : a.asset.serverName.localeCompare(b.asset.serverName);
      });
      const usedCount = sortedItems.filter((it) => it.isUsed).length;
      return {
        key: bucket.key,
        title: bucket.title,
        subtitle: bucket.subtitle,
        isCanvasRelated: bucket.isCanvasRelated,
        hasMainPortal: bucket.hasMainPortal,
        totalCount: sortedItems.length,
        usedCount,
        availableCount: sortedItems.length - usedCount,
        items: sortedItems,
        _maxMicro: bucket.maxMicroAppCount,
      };
    })
    .sort((a, b) => {
      // 1. 当前画布同门户分组置顶
      if (a.isCanvasRelated !== b.isCanvasRelated) return a.isCanvasRelated ? -1 : 1;
      // 2. 含主应用的分组优先于纯独立/微应用分组
      if (a.hasMainPortal !== b.hasMainPortal) return a.hasMainPortal ? -1 : 1;
      // 3. 多环境/多应用分组优先，方便快速搭跨环境链路
      if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
      // 4. 下属微应用更多的门户靠前
      if (b._maxMicro !== a._maxMicro) return b._maxMicro - a._maxMicro;
      return a.title.localeCompare(b.title);
    })
    .map(({ _maxMicro: _, ...group }) => group);

  return {
    groups,
    visibleBaseCount: baseAssets.length,
    matchedCount: matchedItems.length,
    hiddenMicroAppCount,
    usedVisibleCount,
  };
}

/**
 * 生成画布节点 ID。
 * @param stageId 持久化阶段 ID（可选）
 * @param fallbackKey 兜底唯一键
 * @returns 节点 ID
 */
export function buildStageNodeId(stageId?: number | null, fallbackKey?: string | number): string {
  if (stageId && Number.isInteger(Number(stageId)) && Number(stageId) > 0) {
    return `stage-${stageId}`;
  }
  return `draft-stage-${fallbackKey ?? Date.now()}`;
}

/**
 * 生成画布连线 ID。
 * @param sourceId 源节点 ID
 * @param targetId 目标节点 ID
 * @returns 连线 ID
 */
export function buildPromotionEdgeId(sourceId: string, targetId: string): string {
  return `edge-${sourceId}__${targetId}`;
}

/**
 * 计算主链中各节点的拓扑序号与角色（支持半成品草稿图）。
 * @param nodes 当前节点列表
 * @param edges 当前连线列表
 * @returns Map<nodeId, { order: number; role: StageNodeRole }>
 */
export function computeGraphNodeRoles(
  nodes: PipelineStageFlowNode[],
  edges: PipelinePromotionFlowEdge[]
): Map<string, { order: number; role: StageNodeRole }> {
  const result = new Map<string, { order: number; role: StageNodeRole }>();
  const nodeIds = new Set(nodes.map((n) => n.id));
  const outEdge = new Map<string, string>();
  const inDegree = new Map<string, number>();

  nodes.forEach((n) => inDegree.set(n.id, 0));
  edges.forEach((e) => {
    if (!nodeIds.has(e.source) || !nodeIds.has(e.target) || e.source === e.target) return;
    if (!outEdge.has(e.source)) {
      outEdge.set(e.source, e.target);
      inDegree.set(e.target, (inDegree.get(e.target) || 0) + 1);
    }
  });

  // 从入度为 0 且有出边的节点中找最长主链
  const heads = nodes
    .filter((n) => (inDegree.get(n.id) || 0) === 0 && outEdge.has(n.id))
    .sort((a, b) => a.position.x - b.position.x);

  let longestChain: string[] = [];
  for (const head of heads) {
    const chain: string[] = [];
    const visited = new Set<string>();
    let cur: string | undefined = head.id;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      chain.push(cur);
      cur = outEdge.get(cur);
    }
    if (chain.length > longestChain.length) {
      longestChain = chain;
    }
  }

  longestChain.forEach((id, idx) => {
    const role: StageNodeRole =
      idx === 0 ? 'source' : idx === longestChain.length - 1 ? 'terminal' : 'middle';
    result.set(id, { order: idx, role });
  });

  nodes.forEach((n) => {
    if (!result.has(n.id)) {
      result.set(n.id, { order: -1, role: 'orphan' });
    }
  });

  return result;
}

/**
 * 将后端 DeployPipeline + 当前矩阵摘要映射为 @xyflow/vue 节点与连线。
 * @param pipeline 后端编排链路
 * @param options 运行态上下文（目标列表、当前矩阵、是否编辑态、是否同步中、是否暂停动效）
 * @returns 画布 nodes 与 edges
 */
export function buildGraphFromPipeline(
  pipeline: DeployPipeline,
  options: {
    allTargets: DeployTarget[];
    matrix?: DeployPipelineMatrix | null;
    editable?: boolean;
    syncing?: boolean;
    animationPaused?: boolean;
  }
): { nodes: PipelineStageFlowNode[]; edges: PipelinePromotionFlowEdge[] } {
  const { allTargets, matrix = null, editable = false, syncing = false, animationPaused = false } = options;
  const stages = (pipeline.stages || []).slice().sort((a, b) => a.stageOrder - b.stageOrder);
  const activeTransition = matrix?.activeTransition || null;
  const pendingCount = Number(matrix?.summary?.ahead || 0) + Number(matrix?.summary?.notDeployed || 0);
  const alignedCount = Number(matrix?.summary?.aligned || 0);
  const ambiguousCount = Number(matrix?.summary?.ambiguous || 0);
  const totalCount = Number(matrix?.summary?.total || 0);

  const nodes: PipelineStageFlowNode[] = stages.map((stage, index) => {
    const id = buildStageNodeId(stage.id, index);
    const role: StageNodeRole =
      index === 0 ? 'source' : index === stages.length - 1 ? 'terminal' : 'middle';
    const hasSavedPos =
      typeof stage.positionX === 'number' &&
      Number.isFinite(stage.positionX) &&
      typeof stage.positionY === 'number' &&
      Number.isFinite(stage.positionY);

    const scopeMode: PipelineScopeMode =
      stage.scopeMode || (stage.anchorTargetId ? 'anchor' : 'server');
    const baseDeployRoot =
      stage.baseDeployRoot || (scopeMode === 'anchor' ? stage.anchorDeployRoot || '' : '');
    const scopedSummary = countStageScopedApps(
      {
        serverId: stage.serverId,
        scopeMode,
        baseDeployRoot,
        anchorTargetId: stage.anchorTargetId,
        anchorDeployRoot: stage.anchorDeployRoot,
      },
      allTargets
    );

    const inActiveTransition = Boolean(
      activeTransition &&
        (Number(activeTransition.fromStageId) === Number(stage.id) ||
          Number(activeTransition.toStageId) === Number(stage.id))
    );
    const isActiveSource = Boolean(activeTransition && Number(activeTransition.fromStageId) === Number(stage.id));

    return {
      id,
      type: 'stage',
      position: hasSavedPos
        ? { x: stage.positionX as number, y: stage.positionY as number }
        : {
            x: CANVAS_LAYOUT.START_X + index * CANVAS_LAYOUT.HORIZONTAL_GAP,
            y: CANVAS_LAYOUT.MAIN_Y,
          },
      data: {
        stageId: stage.id,
        stageOrder: index,
        envLabel: stage.envLabel,
        scopeMode,
        baseDeployRoot,
        serverId: stage.serverId,
        serverName: stage.serverName || `服务器 #${stage.serverId}`,
        serverHost: stage.serverHost || '',
        anchorTargetId: stage.anchorTargetId ?? null,
        anchorTargetName: stage.anchorTargetName || (stage.anchorTargetId ? `目标 #${stage.anchorTargetId}` : ''),
        anchorDeployRoot: stage.anchorDeployRoot || '',
        anchorVisitUrl: stage.anchorVisitUrl || '',
        appCount: scopedSummary.appCount,
        mainAppCount: scopedSummary.mainAppCount,
        microAppCount: scopedSummary.microAppCount,
        linkedAppCount: scopedSummary.linkedAppCount,
        role,
        inActiveTransition,
        pendingOutCount: isActiveSource ? pendingCount : undefined,
        syncing: syncing && inActiveTransition,
        editable,
      },
    };
  });

  const matrixStageById = new Map(
    matrix?.pipeline?.id === pipeline.id
      ? (matrix.pipeline.stages || []).map((st) => [Number(st.id), st])
      : []
  );

  const edges: PipelinePromotionFlowEdge[] = [];
  for (let i = 1; i < stages.length; i += 1) {
    const prev = stages[i - 1];
    const curr = stages[i];
    const matrixCurr = matrixStageById.get(Number(curr.id));
    const sourceId = buildStageNodeId(prev.id, i - 1);
    const targetId = buildStageNodeId(curr.id, i);
    const isActive = Boolean(activeTransition && Number(activeTransition.toStageId) === Number(curr.id));

    edges.push({
      id: buildPromotionEdgeId(sourceId, targetId),
      source: sourceId,
      target: targetId,
      type: 'promotion',
      data: {
        syncMode: curr.syncMode || 'artifactSync',
        autoSync: Boolean(matrixCurr ? matrixCurr.autoSync : curr.autoSync),
        autoSyncLastRun:
          (matrixCurr && 'autoSyncLastRun' in matrixCurr
            ? matrixCurr.autoSyncLastRun
            : curr.autoSyncLastRun) ?? null,
        toStageId: curr.id,
        fromEnvLabel: prev.envLabel,
        toEnvLabel: curr.envLabel,
        isActiveTransition: isActive,
        pendingCount: isActive ? pendingCount : 0,
        alignedCount: isActive ? alignedCount : 0,
        ambiguousCount: isActive ? ambiguousCount : 0,
        totalCount: isActive ? totalCount : 0,
        syncing: syncing && isActive,
        editable,
        animationPaused,
      },
    });
  }

  return { nodes, edges };
}

/**
 * 基于模板一键初始化画布节点与连线（默认采用「整服前端」模式并自动推导基准根目录，避开子微应用误当锚点）。
 * @param templateKey 模板标识
 * @param servers 服务器列表
 * @param allTargets 全部部署目标
 * @returns 初始化后的草稿节点、连线与建议名称
 */
export function buildTemplateGraph(
  templateKey: PipelineTemplateKey,
  servers: DeployServer[],
  allTargets: DeployTarget[]
): {
  suggestedName: string;
  nodes: PipelineStageFlowNode[];
  edges: PipelinePromotionFlowEdge[];
} {
  const envLabels = templateKey === 'sit-uat-prod' ? ['SIT', 'UAT', 'PROD'] : ['SIT', 'UAT'];
  const allAssets = buildServerPortalAssets(servers, allTargets);
  const primaryAssets = allAssets.filter((item) => !item.isNestedMicroApp);
  const usedServerIds = new Set<number>();
  const usedTargetIds = new Set<number>();
  const serverScopeAssets = buildServerScopeAssets(servers, allTargets);

  const pickServerAndPrimaryForEnv = (
    env: string
  ): { server: DeployServer | null; primaryAsset: ServerPortalAsset | null; scopeAsset: ServerScopeAsset | null } => {
    const lower = env.toLowerCase();
    // 1. 先按名称命中对应的服务器
    const matchedServer =
      servers.find(
        (srv) => !usedServerIds.has(Number(srv.id)) && String(srv.name || '').toLowerCase().includes(lower)
      ) ||
      (() => {
        const matchedAsset = primaryAssets.find(
          (item) =>
            !usedServerIds.has(item.serverId) &&
            !usedTargetIds.has(item.anchorTargetId) &&
            `${item.envHint} ${item.serverName} ${item.anchorTargetName}`.toLowerCase().includes(lower)
        );
        return matchedAsset ? servers.find((s) => Number(s.id) === matchedAsset.serverId) || null : null;
      })() ||
      (() => {
        // 兜底挑选有最多前端目标的未占用服务器
        const nextScope = serverScopeAssets.find((sa) => !usedServerIds.has(sa.serverId));
        return nextScope ? servers.find((s) => Number(s.id) === nextScope.serverId) || null : null;
      })();

    if (!matchedServer) {
      return { server: null, primaryAsset: null, scopeAsset: null };
    }
    usedServerIds.add(Number(matchedServer.id));

    const primaryAsset =
      primaryAssets.find(
        (item) => item.serverId === Number(matchedServer.id) && !usedTargetIds.has(item.anchorTargetId)
      ) || null;
    if (primaryAsset) {
      usedTargetIds.add(primaryAsset.anchorTargetId);
    }
    const scopeAsset = serverScopeAssets.find((sa) => sa.serverId === Number(matchedServer.id)) || null;
    return { server: matchedServer, primaryAsset, scopeAsset };
  };

  const stamp = Date.now();
  const nodes: PipelineStageFlowNode[] = envLabels.map((envLabel, index) => {
    const { server, primaryAsset, scopeAsset } = pickServerAndPrimaryForEnv(envLabel);
    const role: StageNodeRole =
      index === 0 ? 'source' : index === envLabels.length - 1 ? 'terminal' : 'middle';
    const baseDeployRoot = scopeAsset?.recommendedBaseRoot || primaryAsset?.anchorDeployRoot || '';
    const summary = server
      ? countStageScopedApps(
          {
            serverId: server.id,
            scopeMode: 'server',
            baseDeployRoot,
            anchorTargetId: primaryAsset?.anchorTargetId,
          },
          allTargets
        )
      : { appCount: 0, mainAppCount: 0, microAppCount: 0, linkedAppCount: 0 };

    const data: StageNodeData = {
      stageId: null,
      stageOrder: index,
      envLabel,
      scopeMode: 'server',
      baseDeployRoot,
      serverId: server ? Number(server.id) : undefined,
      serverName: server?.name || '',
      serverHost: server?.host || '',
      anchorTargetId: primaryAsset?.anchorTargetId,
      anchorTargetName: primaryAsset?.anchorTargetName || '',
      anchorDeployRoot: primaryAsset?.anchorDeployRoot || '',
      anchorVisitUrl: primaryAsset?.anchorVisitUrl || '',
      appCount: summary.appCount,
      mainAppCount: summary.mainAppCount,
      microAppCount: summary.microAppCount,
      linkedAppCount: summary.linkedAppCount,
      role,
      inActiveTransition: index <= 1,
      editable: true,
    };

    return {
      id: buildStageNodeId(null, `${stamp}-${index}`),
      type: 'stage',
      position: {
        x: CANVAS_LAYOUT.START_X + index * CANVAS_LAYOUT.HORIZONTAL_GAP,
        y: CANVAS_LAYOUT.MAIN_Y,
      },
      data,
    };
  });

  const edges: PipelinePromotionFlowEdge[] = [];
  for (let i = 1; i < nodes.length; i += 1) {
    const prev = nodes[i - 1];
    const curr = nodes[i];
    edges.push({
      id: buildPromotionEdgeId(prev.id, curr.id),
      source: prev.id,
      target: curr.id,
      type: 'promotion',
      data: {
        syncMode: 'artifactSync',
        autoSync: false,
        autoSyncLastRun: null,
        toStageId: null,
        fromEnvLabel: prev.data.envLabel,
        toEnvLabel: curr.data.envLabel,
        isActiveTransition: i === 1,
        pendingCount: 0,
        alignedCount: 0,
        ambiguousCount: 0,
        totalCount: 0,
        syncing: false,
        editable: true,
        animationPaused: false,
      },
    });
  }

  const serverNames = nodes.map((n) => n.data.serverName).filter(Boolean);
  const suggestedName =
    serverNames.length >= 2
      ? `${serverNames.join(' → ')}（${envLabels.join(' → ')}）`
      : `前端多环境 ${envLabels.join(' → ')} 同步链路`;

  return { suggestedName, nodes, edges };
}

/**
 * 校验并建立画布连线：禁止自环与成环，自动替换同源旧出边或同目标旧入边，保持清晰线性晋级流。
 * @param connection VueFlow 连接对象
 * @param nodes 当前节点列表
 * @param edges 当前连线列表
 * @param defaultSyncMode 默认同步模式
 * @returns 更新后的边列表与操作结果
 */
export function connectCanvasEdge(
  connection: Pick<Connection, 'source' | 'target'>,
  nodes: PipelineStageFlowNode[],
  edges: PipelinePromotionFlowEdge[],
  defaultSyncMode: PromotionSyncMode = 'artifactSync'
): ConnectCanvasEdgeResult {
  const sourceId = String(connection.source || '').trim();
  const targetId = String(connection.target || '').trim();
  if (!sourceId || !targetId) {
    return { ok: false, edges, replacedCount: 0, reason: '无效的连接端点' };
  }
  if (sourceId === targetId) {
    return { ok: false, edges, replacedCount: 0, reason: '不能将环境节点连接到自身' };
  }

  const sourceNode = nodes.find((n) => n.id === sourceId);
  const targetNode = nodes.find((n) => n.id === targetId);
  if (!sourceNode || !targetNode) {
    return { ok: false, edges, replacedCount: 0, reason: '源或目标节点不存在' };
  }

  // 如果完全相同的边已存在，直接复用
  const existingSame = edges.find((e) => e.source === sourceId && e.target === targetId);
  if (existingSame) {
    return { ok: true, edges, createdEdgeId: existingSame.id, replacedCount: 0 };
  }

  // 替换冲突的旧出边（source 已有其他下游）或旧入边（target 已有其他上游）
  const keptEdges = edges.filter((e) => e.source !== sourceId && e.target !== targetId);
  const replacedCount = edges.length - keptEdges.length;

  // 环路检测：检查从 targetId 出发顺着 keptEdges 能否回到 sourceId
  const outMap = new Map<string, string>();
  keptEdges.forEach((e) => outMap.set(e.source, e.target));
  let cursor: string | undefined = targetId;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    if (cursor === sourceId) {
      return {
        ok: false,
        edges,
        replacedCount: 0,
        reason: '该连线会形成闭环循环同步，请调整上下游流向',
      };
    }
    visited.add(cursor);
    cursor = outMap.get(cursor);
  }

  const createdEdgeId = buildPromotionEdgeId(sourceId, targetId);
  const newEdge: PipelinePromotionFlowEdge = {
    id: createdEdgeId,
    source: sourceId,
    target: targetId,
    type: 'promotion',
    data: {
      syncMode: defaultSyncMode,
      autoSync: false,
      autoSyncLastRun: null,
      toStageId: targetNode.data.stageId ?? null,
      fromEnvLabel: sourceNode.data.envLabel || '上游',
      toEnvLabel: targetNode.data.envLabel || '下游',
      isActiveTransition: false,
      pendingCount: 0,
      alignedCount: 0,
      ambiguousCount: 0,
      totalCount: 0,
      syncing: false,
      editable: true,
      animationPaused: false,
    },
  };

  return {
    ok: true,
    edges: [...keptEdges, newEdge],
    createdEdgeId,
    replacedCount,
  };
}

/**
 * 一键自动整理画布节点排布：按连线分层（支持多阶段/分叉/汇合），列间距按真实节点宽度 + 连线标签宽度计算，
 * 未连线草稿节点整齐排在下方。具体算法见 pipelineAutoLayout.ts。
 * @param nodes 当前节点列表
 * @param edges 当前连线列表
 * @param options 可选：DOM 实测节点尺寸与连线标签宽度（缺省时按默认卡片尺寸与标签估算）
 * @returns 新坐标数组（不可变更新）
 */
export function autoLayoutLinearGraph(
  nodes: PipelineStageFlowNode[],
  edges: PipelinePromotionFlowEdge[],
  options: AutoLayoutOptions = {}
): PipelineStageFlowNode[] {
  const roles = computeGraphNodeRoles(nodes, edges);
  const labelWidths: Record<string, number | undefined> = { ...(options.labelWidths || {}) };
  edges.forEach((edge) => {
    if (labelWidths[edge.id]) return;
    const d = edge.data;
    labelWidths[edge.id] = estimateEdgeLabelWidth({
      syncMode: d?.syncMode,
      autoSync: Boolean(d?.autoSync),
      hasAutoSyncLastRun: Boolean(d?.autoSyncLastRun),
      pendingCount: d?.pendingCount,
      ambiguousCount: d?.ambiguousCount,
      isAligned: Boolean(d?.isActiveTransition && (d?.totalCount || 0) > 0 && !d?.pendingCount && !d?.ambiguousCount),
      editable: d?.editable,
      canQuickSync: Boolean(d?.toStageId),
    });
  });
  const nextPos = computeLayeredLayout(nodes, edges, { nodeSizes: options.nodeSizes, labelWidths });

  return nodes.map((node) => {
    const pos = nextPos.get(node.id) || node.position;
    const roleInfo = roles.get(node.id) || { order: -1, role: 'orphan' as StageNodeRole };
    return {
      ...node,
      position: { ...pos },
      data: {
        ...node.data,
        stageOrder: roleInfo.order,
        role: roleInfo.role,
      },
    };
  });
}

/**
 * 从当前画布节点与连线反解并严格校验后端保存所需的线性有序阶段列表。
 * @param nodes 当前画布节点
 * @param edges 当前画布连线
 * @returns 校验通过时返回 orderedNodeIds 与后端 stages payload；失败时返回精确提示与问题节点 ID
 */
export function resolveLinearStagesFromGraph(
  nodes: PipelineStageFlowNode[],
  edges: PipelinePromotionFlowEdge[]
): ResolveLinearStagesResult {
  if (nodes.length < 2) {
    return {
      ok: false,
      error: '画布至少需要 2 个环境节点（例如 SIT → UAT），请从左侧拖入或点击添加环境节点',
      focusNodeId: nodes[0]?.id,
    };
  }

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const outEdgeMap = new Map<string, PipelinePromotionFlowEdge>();
  const inCountMap = new Map<string, number>();
  nodes.forEach((n) => inCountMap.set(n.id, 0));

  for (const edge of edges) {
    if (!nodeMap.has(edge.source) || !nodeMap.has(edge.target)) continue;
    if (edge.source === edge.target) {
      return { ok: false, error: '存在连接到自身的无效连线，请先删除自环连线', focusNodeId: edge.source };
    }
    if (outEdgeMap.has(edge.source)) {
      return {
        ok: false,
        error: `环境「${nodeMap.get(edge.source)?.data.envLabel || edge.source}」当前有多条输出连线，请保持单一晋级主链`,
        focusNodeId: edge.source,
      };
    }
    outEdgeMap.set(edge.source, edge);
    const nextIn = (inCountMap.get(edge.target) || 0) + 1;
    if (nextIn > 1) {
      return {
        ok: false,
        error: `环境「${nodeMap.get(edge.target)?.data.envLabel || edge.target}」存在多条输入连线，请保持单一上游流向`,
        focusNodeId: edge.target,
      };
    }
    inCountMap.set(edge.target, nextIn);
  }

  const heads = nodes.filter((n) => (inCountMap.get(n.id) || 0) === 0);
  if (heads.length === 0) {
    return {
      ok: false,
      error: '编排连线存在闭环，请断开其中一条回指连线以确定起始源环境',
      focusNodeId: nodes[0].id,
    };
  }
  if (heads.length > 1) {
    const unconnected = heads.find((n) => !outEdgeMap.has(n.id)) || heads[1];
    return {
      ok: false,
      error: `存在未接入主链的环境节点「${unconnected.data.envLabel || '未命名环境'}」，请拖线将其接入或移除该节点`,
      focusNodeId: unconnected.id,
    };
  }

  // 从唯一头节点沿边遍历全链
  const orderedNodeIds: string[] = [];
  const incomingEdgeByNode = new Map<string, PipelinePromotionFlowEdge>();
  const visited = new Set<string>();
  let currentId: string | undefined = heads[0].id;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    orderedNodeIds.push(currentId);
    const outEdge = outEdgeMap.get(currentId);
    if (outEdge) {
      incomingEdgeByNode.set(outEdge.target, outEdge);
      currentId = outEdge.target;
    } else {
      currentId = undefined;
    }
  }

  if (orderedNodeIds.length !== nodes.length) {
    const stray = nodes.find((n) => !visited.has(n.id));
    return {
      ok: false,
      error: `环境「${stray?.data.envLabel || '未命名'}」未与主链连通，请检查连线关系`,
      focusNodeId: stray?.id,
    };
  }

  const seenEnv = new Set<string>();
  const seenScopeKey = new Set<string>();
  const stages: DeployPipelinePayload['stages'] = [];

  for (let i = 0; i < orderedNodeIds.length; i += 1) {
    const node = nodeMap.get(orderedNodeIds[i])!;
    const envLabel = String(node.data.envLabel || '').trim();
    if (!envLabel) {
      return { ok: false, error: `第 ${i + 1} 个环境节点尚未填写环境名称`, focusNodeId: node.id };
    }
    const envKey = envLabel.toLowerCase();
    if (seenEnv.has(envKey)) {
      return { ok: false, error: `画布中存在重复的环境名称「${envLabel}」，请修改区分`, focusNodeId: node.id };
    }
    seenEnv.add(envKey);

    const scopeMode: PipelineScopeMode =
      node.data.scopeMode || (node.data.anchorTargetId ? 'anchor' : 'server');
    const baseDeployRoot = normalizePosixPath(node.data.baseDeployRoot || '');

    if (!node.data.serverId) {
      return {
        ok: false,
        error: `环境「${envLabel}」尚未绑定部署服务器`,
        focusNodeId: node.id,
      };
    }

    if (scopeMode === 'anchor') {
      if (!node.data.anchorTargetId) {
        return {
          ok: false,
          error: `环境「${envLabel}」采用单门户锚点模式，请先选择门户主应用锚点`,
          focusNodeId: node.id,
        };
      }
      const key = `anchor:${node.data.anchorTargetId}`;
      if (seenScopeKey.has(key)) {
        return {
          ok: false,
          error: `门户主应用「${node.data.anchorTargetName}」不能在同一条链路中重复绑定`,
          focusNodeId: node.id,
        };
      }
      seenScopeKey.add(key);
    } else if (scopeMode === 'root') {
      if (!baseDeployRoot || baseDeployRoot === '/') {
        return {
          ok: false,
          error: `环境「${envLabel}」采用目录空间模式，请填写有效的基准部署目录（如 /home/app/frontend/html）`,
          focusNodeId: node.id,
        };
      }
      const key = `root:${node.data.serverId}:${baseDeployRoot}`;
      if (seenScopeKey.has(key)) {
        return {
          ok: false,
          error: `服务器「${node.data.serverName}」下的基准目录 ${baseDeployRoot} 不能在同一链路中重复绑定`,
          focusNodeId: node.id,
        };
      }
      seenScopeKey.add(key);
    } else {
      const key = `server:${node.data.serverId}`;
      if (seenScopeKey.has(key)) {
        return {
          ok: false,
          error: `服务器「${node.data.serverName}」不能在同一条链路中重复作为整服阶段`,
          focusNodeId: node.id,
        };
      }
      seenScopeKey.add(key);
    }

    const incomingEdge = incomingEdgeByNode.get(node.id);
    stages.push({
      id: node.data.stageId || undefined,
      envLabel,
      scopeMode,
      baseDeployRoot: baseDeployRoot && baseDeployRoot !== '/' ? baseDeployRoot : '',
      serverId: Number(node.data.serverId),
      anchorTargetId: node.data.anchorTargetId ? Number(node.data.anchorTargetId) : null,
      syncMode: i === 0 ? 'artifactSync' : incomingEdge?.data?.syncMode || 'artifactSync',
      autoSync: i === 0 ? false : Boolean(incomingEdge?.data?.autoSync),
      positionX: Math.round(node.position.x * 10) / 10,
      positionY: Math.round(node.position.y * 10) / 10,
    });
  }

  return { ok: true, orderedNodeIds, stages };
}
