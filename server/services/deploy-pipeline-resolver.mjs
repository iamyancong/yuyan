/**
 * 前端多环境发布编排解析与版本矩阵引擎。
 * @description 负责门户主应用下微应用自动发现、相对路径推导与越界防御、下游目标匹配与歧义检测、
 * 跨环境版本对齐矩阵计算以及首次同步时的「编排托管」目标幂等派生。
 */

import path from 'node:path';
import {
  createTarget,
  getCurrentVersionsByTarget,
  getDeployDb,
  getTarget,
  listNginxInstances,
  listServers,
  listTargets,
} from './deploy-store.mjs';
import {
  isReservedDeployEntry,
  normalizeDeployRootPath,
} from './deploy-cleanup-policy.mjs';
import {
  getPipeline,
  listPipelines,
  normalizePromotionSyncMode,
  normalizeStageScopeMode,
  PIPELINE_SCOPE_MODES,
  PROMOTION_SYNC_MODES,
  resolveEffectiveAutoSync,
} from './deploy-pipeline-store.mjs';
import {
  queryLatestAutoSyncRunsBySourceTargetSync,
  toStageAutoSyncLastRunSummary,
} from './deploy-auto-sync-store.mjs';
import { getRequestTeamId } from './request-context.mjs';

/**
 * 安全标准化 POSIX 部署路径（不抛出，非法时返回空串）。
 * @param {string} rawPath - 原始部署根目录
 * @returns {string} 标准化后的 POSIX 路径
 */
export function safeNormalizeDeployPath(rawPath) {
  const raw = String(rawPath || '').trim();
  if (!raw) return '';
  try {
    return normalizeDeployRootPath(raw);
  } catch {
    const cleaned = raw.replace(/\\/g, '/').replace(/\/+/g, '/');
    return cleaned.length > 1 && cleaned.endsWith('/') ? cleaned.slice(0, -1) : cleaned;
  }
}

/**
 * 校验并规范化微应用相对子路径，阻断路径穿越与系统保留目录。
 * @param {string} rawRelative - 原始相对路径
 * @returns {string} 合法相对路径（如 `micro-a` 或 `apps/order`）
 */
export function validateRelativeSubPath(rawRelative) {
  const raw = String(rawRelative || '').trim().replace(/\\/g, '/');
  if (!raw) {
    throw new Error('相对部署路径不能为空');
  }
  if (raw.startsWith('/')) {
    throw new Error(`相对部署路径不能以斜杠开头：${raw}`);
  }
  const segments = raw.split('/').filter((seg) => seg.length > 0);
  if (!segments.length) {
    throw new Error('相对部署路径不能为空');
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new Error(`相对部署路径包含非法目录穿越片段：${raw}`);
    }
    if (/[\0\r\n]/.test(segment)) {
      throw new Error(`相对部署路径包含非法控制字符：${raw}`);
    }
    if (isReservedDeployEntry(segment) || segment.startsWith('.yuyan')) {
      throw new Error(`相对部署路径不能包含雨燕系统保留目录：${segment}`);
    }
  }
  return segments.join('/');
}

/**
 * 计算 targetRoot 相对于 anchorRoot 的嵌套相对路径。
 * @param {string} anchorRoot - 门户主应用根目录
 * @param {string} targetRoot - 候选微应用根目录
 * @returns {string} 若严格位于 anchorRoot 下则返回相对路径，否则返回空串
 */
export function resolveRelativeDeploySubPath(anchorRoot, targetRoot) {
  const parent = safeNormalizeDeployPath(anchorRoot);
  const child = safeNormalizeDeployPath(targetRoot);
  if (!parent || !child || parent === child) return '';
  const prefix = parent === '/' ? '/' : `${parent}/`;
  if (!child.startsWith(prefix)) return '';
  const rel = child.slice(prefix.length).replace(/^\/+|\/+$/g, '');
  if (!rel) return '';
  try {
    return validateRelativeSubPath(rel);
  } catch {
    return '';
  }
}

/**
 * 按下游锚点根目录与相对子路径推导下游绝对部署目录（含二次越界校验）。
 * @param {string} downstreamAnchorRoot - 下游门户主应用根目录
 * @param {string} relativeSubPath - 微应用相对子路径
 * @returns {string} 推导后的下游部署绝对路径
 */
export function deriveDownstreamDeployRoot(downstreamAnchorRoot, relativeSubPath) {
  const baseRoot = normalizeDeployRootPath(downstreamAnchorRoot);
  const cleanRel = validateRelativeSubPath(relativeSubPath);
  const joined = normalizeDeployRootPath(path.posix.join(baseRoot, cleanRel));
  const prefix = baseRoot === '/' ? '/' : `${baseRoot}/`;
  if (!joined.startsWith(prefix) || joined === baseRoot) {
    throw new Error(`推导出的下游路径 ${joined} 越出下游门户根目录 ${baseRoot}`);
  }
  return joined;
}

/**
 * 归一化仓库地址用于跨服务器项目匹配（去除协议认证与 .git 后缀）。
 * @param {string} repositoryUrl - Git 仓库地址
 * @returns {string} 归一化键
 */
export function normalizeRepositoryKey(repositoryUrl) {
  const raw = String(repositoryUrl || '').trim();
  if (!raw) return '';
  return raw
    .replace(/^https?:\/\/[^@]+@/i, 'https://')
    .replace(/^ssh:\/\/git@/i, 'https://')
    .replace(/^git@([^:]+):/i, 'https://$1/')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
}

/**
 * 判断两个部署目标是否属于同一前端代码仓库。
 * @param {Object} sourceTarget - 上游目标
 * @param {Object} candidateTarget - 下游候选目标
 * @returns {boolean} 是否同一仓库
 */
export function isSameProjectTarget(sourceTarget, candidateTarget) {
  if (!sourceTarget || !candidateTarget) return false;
  const sourceRepo = normalizeRepositoryKey(sourceTarget.repositoryUrl);
  const candidateRepo = normalizeRepositoryKey(candidateTarget.repositoryUrl);
  if (sourceRepo && candidateRepo) {
    return sourceRepo === candidateRepo;
  }
  return Number(sourceTarget.projectId || 0) > 0 && Number(sourceTarget.projectId) === Number(candidateTarget.projectId);
}

/**
 * 解析编排阶段生效的基准部署根目录（用于相对路径映射与自动派生）。
 * @param {Object} stage - 编排阶段
 * @param {Object|null} [anchorTarget=null] - 可选的锚点部署目标
 * @returns {string} 规范化基准根目录，未配置时返回空串
 */
export function resolveStageBaseRoot(stage, anchorTarget = null) {
  if (!stage) return '';
  const scopeMode = normalizeStageScopeMode(
    stage.scopeMode,
    stage.anchorTargetId ? PIPELINE_SCOPE_MODES.anchor : PIPELINE_SCOPE_MODES.server
  );
  if (scopeMode === PIPELINE_SCOPE_MODES.anchor) {
    return safeNormalizeDeployPath(anchorTarget?.deployRoot || stage.anchorDeployRoot || stage.baseDeployRoot);
  }
  return safeNormalizeDeployPath(stage.baseDeployRoot || anchorTarget?.deployRoot || stage.anchorDeployRoot);
}

/**
 * 发现指定编排阶段下的全部应用（支持 server 整服前端 / root 基准目录空间 / anchor 单门户锚点三种作用域）。
 * @param {Object} params - 发现参数
 * @param {Object} params.stage - 源环境阶段
 * @param {number} [params.toStageId] - 下游阶段 ID（用于识别显式覆盖关联的独立项目）
 * @param {Object[]} params.allTargets - 当前团队全部前端部署目标
 * @param {Object[]} [params.overrides=[]] - 编排例外覆盖列表
 * @returns {Array<{ target: Object, role: 'anchor'|'micro'|'linked', relativePath: string, isBaseRootSelf?: boolean, inBaseRoot?: boolean }>} 有序应用列表
 */
export function discoverStageApps({ stage, toStageId = 0, allTargets = [], overrides = [] }) {
  const frontendTargets = allTargets.filter((item) => (item.projectType || 'frontend') === 'frontend');
  const serverTargets = frontendTargets.filter((item) => Number(item.serverId) === Number(stage.serverId));
  const anchorTarget = stage.anchorTargetId
    ? serverTargets.find((item) => Number(item.id) === Number(stage.anchorTargetId)) || null
    : null;
  const scopeMode = normalizeStageScopeMode(
    stage.scopeMode,
    stage.anchorTargetId ? PIPELINE_SCOPE_MODES.anchor : PIPELINE_SCOPE_MODES.server
  );
  const baseRoot = resolveStageBaseRoot(stage, anchorTarget);

  if (scopeMode === PIPELINE_SCOPE_MODES.anchor) {
    if (!anchorTarget) return [];
    const anchorRoot = safeNormalizeDeployPath(anchorTarget.deployRoot);
    const result = [
      {
        target: anchorTarget,
        role: 'anchor',
        relativePath: '',
        isBaseRootSelf: true,
        inBaseRoot: true,
      },
    ];
    const seenIds = new Set([Number(anchorTarget.id)]);

    const nestedMicros = [];
    for (const item of serverTargets) {
      const tid = Number(item.id);
      if (seenIds.has(tid)) continue;
      const relativePath = resolveRelativeDeploySubPath(anchorRoot, item.deployRoot);
      if (!relativePath) continue;
      seenIds.add(tid);
      nestedMicros.push({
        target: item,
        role: 'micro',
        relativePath,
        isBaseRootSelf: false,
        inBaseRoot: true,
      });
    }
    nestedMicros.sort(
      (a, b) =>
        a.relativePath.localeCompare(b.relativePath) ||
        String(a.target.projectName || '').localeCompare(String(b.target.projectName || ''))
    );
    result.push(...nestedMicros);

    // 追加通过 override 显式挂接到当前阶段的独立非门户前端项目
    const relevantOverrides = overrides.filter((item) => !toStageId || Number(item.toStageId) === Number(toStageId));
    const linkedApps = [];
    for (const ov of relevantOverrides) {
      const sid = Number(ov.sourceTargetId);
      if (seenIds.has(sid)) continue;
      const linked = serverTargets.find((item) => Number(item.id) === sid);
      if (!linked) continue;
      seenIds.add(sid);
      linkedApps.push({
        target: linked,
        role: 'linked',
        relativePath: ov.customRelativePath || '',
        isBaseRootSelf: false,
        inBaseRoot: false,
      });
    }
    linkedApps.sort((a, b) => String(a.target.projectName || '').localeCompare(String(b.target.projectName || '')));
    result.push(...linkedApps);

    return result;
  }

  // server / root 作用域：按服务器全量前端或基准目录空间聚合
  const seenIds = new Set();
  const anchors = [];
  const micros = [];
  const linkedApps = [];

  for (const item of serverTargets) {
    const tid = Number(item.id);
    const normRoot = safeNormalizeDeployPath(item.deployRoot);
    const isBaseRootSelf = Boolean(baseRoot && normRoot && normRoot === baseRoot);
    const rel = baseRoot && normRoot && !isBaseRootSelf ? resolveRelativeDeploySubPath(baseRoot, normRoot) : '';
    const inBaseRoot = isBaseRootSelf || Boolean(rel);

    if (scopeMode === PIPELINE_SCOPE_MODES.root && !inBaseRoot) {
      continue;
    }
    seenIds.add(tid);

    const isExplicitAnchor = Boolean(anchorTarget && tid === Number(anchorTarget.id));
    const isMain = isExplicitAnchor || item.applicationKind === 'main' || isBaseRootSelf;
    const role = isMain ? 'anchor' : inBaseRoot || item.applicationKind === 'micro' ? 'micro' : 'linked';
    const entry = {
      target: item,
      role,
      relativePath: rel,
      isBaseRootSelf,
      inBaseRoot,
    };

    if (role === 'anchor') {
      anchors.push(entry);
    } else if (role === 'micro') {
      micros.push(entry);
    } else {
      linkedApps.push(entry);
    }
  }

  // root 模式下仍支持通过 override 显式挂接目录外独立前端应用
  if (scopeMode === PIPELINE_SCOPE_MODES.root) {
    const relevantOverrides = overrides.filter((item) => !toStageId || Number(item.toStageId) === Number(toStageId));
    for (const ov of relevantOverrides) {
      const sid = Number(ov.sourceTargetId);
      if (seenIds.has(sid)) continue;
      const linked = serverTargets.find((item) => Number(item.id) === sid);
      if (!linked) continue;
      seenIds.add(sid);
      linkedApps.push({
        target: linked,
        role: 'linked',
        relativePath: ov.customRelativePath || '',
        isBaseRootSelf: false,
        inBaseRoot: false,
      });
    }
  }

  anchors.sort((a, b) => {
    const aExp = anchorTarget && Number(a.target.id) === Number(anchorTarget.id) ? 0 : 1;
    const bExp = anchorTarget && Number(b.target.id) === Number(anchorTarget.id) ? 0 : 1;
    if (aExp !== bExp) return aExp - bExp;
    const aSelf = a.isBaseRootSelf ? 0 : 1;
    const bSelf = b.isBaseRootSelf ? 0 : 1;
    if (aSelf !== bSelf) return aSelf - bSelf;
    return (
      String(a.target.projectName || '').localeCompare(String(b.target.projectName || '')) ||
      String(a.target.deployRoot || '').localeCompare(String(b.target.deployRoot || ''))
    );
  });
  micros.sort(
    (a, b) =>
      String(a.relativePath || '').localeCompare(String(b.relativePath || '')) ||
      String(a.target.projectName || '').localeCompare(String(b.target.projectName || ''))
  );
  linkedApps.sort(
    (a, b) =>
      String(a.target.projectName || '').localeCompare(String(b.target.projectName || '')) ||
      String(a.target.deployRoot || '').localeCompare(String(b.target.deployRoot || ''))
  );

  return [...anchors, ...micros, ...linkedApps];
}

/**
 * 预计算同流转边内已被显式绑定或精确路径占用的下游目标归属，防止同仓库多实例（如 8090 / 8050）互相误抢目标。
 * @param {Object} params - 参数
 * @param {Array<Object>} params.stageApps - 上游阶段全部应用
 * @param {Object} params.toStage - 下游阶段
 * @param {Object|null} params.toAnchorTarget - 下游锚点目标
 * @param {Object[]} params.allTargets - 全部前端部署目标
 * @param {Map<number, Object>} params.overrideMap - 上游目标 ID -> override 映射
 * @returns {Map<number, number>} Map<downstreamTargetId, ownerSourceTargetId>
 */
export function buildReservedDownstreamOwners({ stageApps, toStage, toAnchorTarget, allTargets, overrideMap }) {
  const owners = new Map();
  const toServerTargets = allTargets.filter(
    (item) => (item.projectType || 'frontend') === 'frontend' && Number(item.serverId) === Number(toStage.serverId)
  );
  const toBaseRoot = resolveStageBaseRoot(toStage, toAnchorTarget);
  const toScopeMode = normalizeStageScopeMode(
    toStage.scopeMode,
    toStage.anchorTargetId ? PIPELINE_SCOPE_MODES.anchor : PIPELINE_SCOPE_MODES.server
  );

  for (const sourceApp of stageApps) {
    const sid = Number(sourceApp.target.id);
    const ov = overrideMap.get(sid) || null;
    if (ov?.excluded) continue;
    if (ov?.targetId) {
      owners.set(Number(ov.targetId), sid);
      continue;
    }
    if (ov?.customDeployRoot) {
      const customRoot = safeNormalizeDeployPath(ov.customDeployRoot);
      const exact = toServerTargets.filter((t) => safeNormalizeDeployPath(t.deployRoot) === customRoot);
      if (exact.length === 1 && isSameProjectTarget(sourceApp.target, exact[0])) {
        owners.set(Number(exact[0].id), sid);
      }
      continue;
    }
    if (sourceApp.role === 'anchor' && toScopeMode === PIPELINE_SCOPE_MODES.anchor && toAnchorTarget) {
      owners.set(Number(toAnchorTarget.id), sid);
      continue;
    }
    if (sourceApp.isBaseRootSelf && toBaseRoot) {
      const exact = toServerTargets.filter((t) => safeNormalizeDeployPath(t.deployRoot) === toBaseRoot);
      if (exact.length === 1 && isSameProjectTarget(sourceApp.target, exact[0])) {
        owners.set(Number(exact[0].id), sid);
      }
      continue;
    }
    const effectiveRelPath = String(ov?.customRelativePath || sourceApp.relativePath || '').trim();
    if (effectiveRelPath && toBaseRoot) {
      try {
        const derived = deriveDownstreamDeployRoot(toBaseRoot, effectiveRelPath);
        const exact = toServerTargets.filter((t) => safeNormalizeDeployPath(t.deployRoot) === derived);
        if (exact.length === 1 && isSameProjectTarget(sourceApp.target, exact[0])) {
          owners.set(Number(exact[0].id), sid);
        }
      } catch {
        // 忽略非法路径
      }
    }
  }
  return owners;
}

/**
 * 解析单个上游应用在下游阶段的映射目标、同步模式与歧义状态。
 * @param {Object} params - 映射解析参数
 * @param {{ target: Object, role: 'anchor'|'micro'|'linked', relativePath: string, isBaseRootSelf?: boolean }} params.sourceApp - 上游应用
 * @param {Object} params.toStage - 下游阶段
 * @param {Object|null} params.toAnchorTarget - 下游锚点门户主应用目标
 * @param {Object[]} params.allTargets - 当前团队全部前端目标
 * @param {Object|null} [params.override=null] - 单项目覆盖规则
 * @param {Map<number, number>|null} [params.reservedDownstreamOwners=null] - 已被其他源应用精确占用的下游目标映射
 * @returns {Object} 下游映射解析结果
 */
export function resolveDownstreamMapping({
  sourceApp,
  toStage,
  toAnchorTarget,
  allTargets = [],
  override = null,
  reservedDownstreamOwners = null,
}) {
  const sourceTarget = sourceApp.target;
  const sourceId = Number(sourceTarget.id);
  const syncMode = normalizePromotionSyncMode(override?.syncMode || toStage.syncMode, PROMOTION_SYNC_MODES.artifactSync);
  const toServerTargets = allTargets.filter(
    (item) => (item.projectType || 'frontend') === 'frontend' && Number(item.serverId) === Number(toStage.serverId)
  );
  const toScopeMode = normalizeStageScopeMode(
    toStage.scopeMode,
    toStage.anchorTargetId ? PIPELINE_SCOPE_MODES.anchor : PIPELINE_SCOPE_MODES.server
  );
  const toBaseRoot = resolveStageBaseRoot(toStage, toAnchorTarget);

  const isReservedByOther = (downstreamId) => {
    if (!reservedDownstreamOwners) return false;
    const owner = reservedDownstreamOwners.get(Number(downstreamId));
    return Boolean(owner && owner !== sourceId);
  };

  if (override?.excluded) {
    return {
      status: 'excluded',
      matchSource: 'override',
      syncMode,
      downstreamTarget: null,
      derivedDeployRoot: '',
      willAutoCreateTarget: false,
      candidates: [],
      reason: '已从当前编排链路排除',
    };
  }

  // 1. 显式手动绑定目标最高优先级
  if (override?.targetId) {
    const bound = toServerTargets.find((item) => Number(item.id) === Number(override.targetId));
    if (bound) {
      return {
        status: 'matched',
        matchSource: 'override',
        syncMode,
        downstreamTarget: bound,
        derivedDeployRoot: safeNormalizeDeployPath(bound.deployRoot),
        willAutoCreateTarget: false,
        candidates: [],
        reason: '',
      };
    }
  }

  // 2. 单项目显式指定下游绝对目录（用于目录外独立应用如移动端免手工建目标）
  if (override?.customDeployRoot) {
    const customRoot = safeNormalizeDeployPath(override.customDeployRoot);
    if (customRoot && customRoot !== '/') {
      const exactCustomMatches = toServerTargets.filter(
        (item) => safeNormalizeDeployPath(item.deployRoot) === customRoot
      );
      if (exactCustomMatches.length === 1) {
        const matched = exactCustomMatches[0];
        if (isSameProjectTarget(sourceTarget, matched)) {
          return {
            status: 'matched',
            matchSource: 'custom_path',
            syncMode,
            downstreamTarget: matched,
            derivedDeployRoot: customRoot,
            willAutoCreateTarget: false,
            candidates: [],
            reason: '',
          };
        }
        return {
          status: 'ambiguous',
          matchSource: 'path_conflict',
          syncMode,
          downstreamTarget: null,
          derivedDeployRoot: customRoot,
          willAutoCreateTarget: false,
          candidates: exactCustomMatches.map(toCandidateSummary),
          reason: `自定义目录 ${customRoot} 已被其他项目「${matched.projectName}」占用，请调整路径或手动绑定`,
        };
      }
      return {
        status: 'autoCreate',
        matchSource: 'custom_path',
        syncMode,
        downstreamTarget: null,
        derivedDeployRoot: customRoot,
        willAutoCreateTarget: true,
        candidates: [],
        reason: `首次同步将自动在自定义目录 ${customRoot} 派生编排托管目标`,
      };
    }
  }

  // 3. 单门户锚点模式：门户锚点主应用直接映射到下游锚点主应用
  if (sourceApp.role === 'anchor' && toScopeMode === PIPELINE_SCOPE_MODES.anchor) {
    if (toAnchorTarget) {
      return {
        status: 'matched',
        matchSource: 'anchor',
        syncMode,
        downstreamTarget: toAnchorTarget,
        derivedDeployRoot: safeNormalizeDeployPath(toAnchorTarget.deployRoot),
        willAutoCreateTarget: false,
        candidates: [],
        reason: '',
      };
    }
    return {
      status: 'invalidPath',
      matchSource: 'none',
      syncMode,
      downstreamTarget: null,
      derivedDeployRoot: '',
      willAutoCreateTarget: false,
      candidates: [],
      reason: '下游阶段绑定的门户主应用目标不存在',
    };
  }

  // 4. 位于基准根目录本身的应用（例如门户主应用直接部署在 /home/app/frontend/html）
  if (sourceApp.isBaseRootSelf && toBaseRoot && !override?.customRelativePath) {
    const exactRootMatches = toServerTargets.filter(
      (item) => safeNormalizeDeployPath(item.deployRoot) === toBaseRoot
    );
    if (exactRootMatches.length === 1) {
      const matched = exactRootMatches[0];
      if (isSameProjectTarget(sourceTarget, matched)) {
        return {
          status: 'matched',
          matchSource: 'path',
          syncMode,
          downstreamTarget: matched,
          derivedDeployRoot: toBaseRoot,
          willAutoCreateTarget: false,
          candidates: [],
          reason: '',
        };
      }
      return {
        status: 'ambiguous',
        matchSource: 'path_conflict',
        syncMode,
        downstreamTarget: null,
        derivedDeployRoot: toBaseRoot,
        willAutoCreateTarget: false,
        candidates: exactRootMatches.map(toCandidateSummary),
        reason: `下游基准目录 ${toBaseRoot} 已被其他项目「${matched.projectName}」占用，请手动绑定或调整基准目录`,
      };
    }
    const repoMatches = toServerTargets.filter(
      (item) => !isReservedByOther(item.id) && isSameProjectTarget(sourceTarget, item)
    );
    if (repoMatches.length === 1) {
      return {
        status: 'matched',
        matchSource: 'repo',
        syncMode,
        downstreamTarget: repoMatches[0],
        derivedDeployRoot: safeNormalizeDeployPath(repoMatches[0].deployRoot),
        willAutoCreateTarget: false,
        candidates: [],
        reason: '',
      };
    }
    if (repoMatches.length > 1) {
      return {
        status: 'ambiguous',
        matchSource: 'repo_ambiguous',
        syncMode,
        downstreamTarget: null,
        derivedDeployRoot: toBaseRoot,
        willAutoCreateTarget: false,
        candidates: repoMatches.map(toCandidateSummary),
        reason: `下游服务器存在 ${repoMatches.length} 个同仓库目标，请选择要绑定的目标`,
      };
    }
    return {
      status: 'autoCreate',
      matchSource: 'derived',
      syncMode,
      downstreamTarget: null,
      derivedDeployRoot: toBaseRoot,
      willAutoCreateTarget: true,
      candidates: [],
      reason: '首次同步将自动按基准根目录派生编排托管目标',
    };
  }

  // 5. 按相对路径推导（微应用或配置了自定义相对路径的应用）
  const effectiveRelPath = String(override?.customRelativePath || sourceApp.relativePath || '').trim();
  if (effectiveRelPath && toBaseRoot) {
    let derivedDeployRoot = '';
    try {
      derivedDeployRoot = deriveDownstreamDeployRoot(toBaseRoot, effectiveRelPath);
    } catch (error) {
      return {
        status: 'invalidPath',
        matchSource: 'none',
        syncMode,
        downstreamTarget: null,
        derivedDeployRoot: '',
        willAutoCreateTarget: false,
        candidates: [],
        reason: error.message || '下游路径推导失败',
      };
    }

    const exactPathMatches = toServerTargets.filter(
      (item) => safeNormalizeDeployPath(item.deployRoot) === derivedDeployRoot
    );
    if (exactPathMatches.length === 1) {
      const matched = exactPathMatches[0];
      if (isSameProjectTarget(sourceTarget, matched)) {
        return {
          status: 'matched',
          matchSource: 'path',
          syncMode,
          downstreamTarget: matched,
          derivedDeployRoot,
          willAutoCreateTarget: false,
          candidates: [],
          reason: '',
        };
      }
      return {
        status: 'ambiguous',
        matchSource: 'path_conflict',
        syncMode,
        downstreamTarget: null,
        derivedDeployRoot,
        willAutoCreateTarget: false,
        candidates: exactPathMatches.map(toCandidateSummary),
        reason: `推导目录 ${derivedDeployRoot} 已被其他项目「${matched.projectName}」占用，请手动绑定或调整相对路径`,
      };
    }

    // 路径未占用时，检查下游同仓库已有非冲突目标，避免重复创建两套目录
    const repoMatches = toServerTargets.filter(
      (item) =>
        Number(item.id) !== Number(toAnchorTarget?.id || 0) &&
        !isReservedByOther(item.id) &&
        isSameProjectTarget(sourceTarget, item)
    );
    if (repoMatches.length === 1) {
      return {
        status: 'matched',
        matchSource: 'repo',
        syncMode,
        downstreamTarget: repoMatches[0],
        derivedDeployRoot: safeNormalizeDeployPath(repoMatches[0].deployRoot),
        willAutoCreateTarget: false,
        candidates: [],
        reason: '',
      };
    }
    if (repoMatches.length > 1) {
      return {
        status: 'ambiguous',
        matchSource: 'repo_ambiguous',
        syncMode,
        downstreamTarget: null,
        derivedDeployRoot,
        willAutoCreateTarget: false,
        candidates: repoMatches.map(toCandidateSummary),
        reason: `下游服务器存在 ${repoMatches.length} 个同仓库目标，请选择要绑定的目标`,
      };
    }

    return {
      status: 'autoCreate',
      matchSource: 'derived',
      syncMode,
      downstreamTarget: null,
      derivedDeployRoot,
      willAutoCreateTarget: true,
      candidates: [],
      reason: '首次同步将自动按相对路径派生编排托管目标',
    };
  }

  // 6. 非基准目录下的独立项目（或未设基准目录的整服阶段）：按同仓库匹配，禁止误抢已被精确占用的目标
  const allSameRepo = toServerTargets.filter(
    (item) =>
      (toScopeMode === PIPELINE_SCOPE_MODES.anchor ? Number(item.id) !== Number(toAnchorTarget?.id || 0) : true) &&
      isSameProjectTarget(sourceTarget, item)
  );
  const freeSameRepo = allSameRepo.filter((item) => !isReservedByOther(item.id));
  if (freeSameRepo.length === 1) {
    return {
      status: 'matched',
      matchSource: 'repo',
      syncMode,
      downstreamTarget: freeSameRepo[0],
      derivedDeployRoot: safeNormalizeDeployPath(freeSameRepo[0].deployRoot),
      willAutoCreateTarget: false,
      candidates: [],
      reason: '',
    };
  }
  if (freeSameRepo.length > 1 || allSameRepo.length > 0) {
    const candidates = (freeSameRepo.length > 0 ? freeSameRepo : allSameRepo).map(toCandidateSummary);
    return {
      status: 'ambiguous',
      matchSource: 'repo_ambiguous',
      syncMode,
      downstreamTarget: null,
      derivedDeployRoot: '',
      willAutoCreateTarget: false,
      candidates,
      reason:
        freeSameRepo.length > 1
          ? `下游服务器存在 ${freeSameRepo.length} 个同仓库候选目标，请手动绑定`
          : '下游同仓库目标已被同链路其他入口占用，请手动绑定目标、指定独立目录或排除本项',
    };
  }
  return {
    status: 'invalidPath',
    matchSource: 'none',
    syncMode,
    downstreamTarget: null,
    derivedDeployRoot: '',
    willAutoCreateTarget: false,
    candidates: toServerTargets.slice(0, 50).map(toCandidateSummary),
    reason: '该应用不在基准目录下且下游暂无同仓库目标，可手动绑定或指定下游目录自动创建',
  };
}

/**
 * 构造下游候选目标摘要。
 * @param {Object} target - 部署目标
 * @returns {Object} 精简候选摘要
 */
function toCandidateSummary(target) {
  return {
    id: Number(target.id),
    projectName: target.projectName || '',
    envName: target.envName || '',
    remark: target.remark || '',
    listenPort: Number(target.listenPort || 0),
    deployRoot: target.deployRoot || '',
    defaultBranch: target.defaultBranch || '',
    applicationKind: target.applicationKind || '',
    managedByPipelineId: target.managedByPipelineId || null,
  };
}

/**
 * 构造矩阵展示用的目标精简摘要。
 * @param {Object|null} target - 部署目标
 * @returns {Object|null} 精简目标对象
 */
function toMatrixTargetSummary(target) {
  if (!target) return null;
  return {
    id: Number(target.id),
    projectId: Number(target.projectId || 0),
    projectName: target.projectName || '',
    projectDescription: target.projectDescription || '',
    projectPath: target.projectPath || '',
    repositoryUrl: target.repositoryUrl || '',
    defaultBranch: target.defaultBranch || '',
    envName: target.envName || '',
    remark: target.remark || '',
    listenPort: Number(target.listenPort || 0),
    applicationKind: target.applicationKind || '',
    serverId: Number(target.serverId || 0),
    serverName: target.serverName || '',
    serverHost: target.serverHost || '',
    deployRoot: target.deployRoot || '',
    uploadStrategy: target.uploadStrategy || 'overlayKeepAssets',
    visitUrl: target.visitUrl || '',
    managedByPipelineId: target.managedByPipelineId || null,
    originTargetId: target.originTargetId || null,
  };
}

/**
 * 计算单行应用的跨环境版本差异状态。
 * @param {Object} params - 对比参数
 * @param {string} params.mappingStatus - 下游映射状态
 * @param {Object|null} params.sourceVersion - 上游线上版本
 * @param {Object|null} params.downstreamVersion - 下游线上版本
 * @returns {'excluded'|'ambiguous'|'sourceNotDeployed'|'notDeployed'|'aligned'|'ahead'} 差异状态
 */
export function computeRowDiffStatus({ mappingStatus, sourceVersion, downstreamVersion }) {
  if (mappingStatus === 'excluded') return 'excluded';
  if (mappingStatus === 'ambiguous' || mappingStatus === 'invalidPath') return 'ambiguous';
  if (!sourceVersion?.commitSha) return 'sourceNotDeployed';
  if (!downstreamVersion?.commitSha) return 'notDeployed';
  if (String(sourceVersion.commitSha).toLowerCase() === String(downstreamVersion.commitSha).toLowerCase()) {
    return 'aligned';
  }
  return 'ahead';
}

/**
 * 从链路中解析目标流转边（默认首段 SIT -> UAT）。
 * @param {Object} pipeline - 编排链路
 * @param {{ fromStageId?: number, toStageId?: number }} [options={}] - 阶段过滤参数
 * @returns {{ transitions: Array<{ fromStage: Object, toStage: Object }>, activeTransition: { fromStage: Object, toStage: Object } }}
 */
export function resolvePipelineTransition(pipeline, options = {}) {
  const stages = Array.isArray(pipeline?.stages) ? pipeline.stages : [];
  const transitions = [];
  for (let i = 0; i < stages.length - 1; i += 1) {
    transitions.push({
      fromStage: stages[i],
      toStage: stages[i + 1],
    });
  }
  if (!transitions.length) {
    const error = new Error('编排链路缺少有效的相邻环境阶段');
    error.status = 400;
    throw error;
  }
  const wantFrom = Number(options.fromStageId || 0);
  const wantTo = Number(options.toStageId || 0);
  let activeTransition = transitions[0];
  if (wantFrom || wantTo) {
    const matched = transitions.find(
      (item) =>
        (!wantFrom || Number(item.fromStage.id) === wantFrom) &&
        (!wantTo || Number(item.toStage.id) === wantTo)
    );
    if (!matched) {
      const error = new Error('指定的上下游环境阶段流转不存在');
      error.status = 400;
      throw error;
    }
    activeTransition = matched;
  }
  return { transitions, activeTransition };
}

/**
 * 构建发布编排跨环境应用版本对齐矩阵。
 * @param {number} pipelineId - 编排链路 ID
 * @param {{ fromStageId?: number, toStageId?: number }} [options={}] - 可选阶段流转筛选
 * @returns {Promise<Object|null>} 版本矩阵结果
 */
export async function buildPipelineMatrix(pipelineId, options = {}) {
  const pipeline = await getPipeline(pipelineId);
  if (!pipeline) return null;

  const { transitions, activeTransition } = resolvePipelineTransition(pipeline, options);
  const { fromStage, toStage } = activeTransition;
  const allTargets = await listTargets({ projectType: 'frontend' });
  const toAnchorTarget = allTargets.find((item) => Number(item.id) === Number(toStage.anchorTargetId)) || null;
  const stageApps = discoverStageApps({
    stage: fromStage,
    toStageId: toStage.id,
    allTargets,
    overrides: pipeline.overrides,
  });

  const overrideMap = new Map();
  (pipeline.overrides || []).forEach((ov) => {
    if (Number(ov.toStageId) === Number(toStage.id)) {
      overrideMap.set(Number(ov.sourceTargetId), ov);
    }
  });

  const reservedDownstreamOwners = buildReservedDownstreamOwners({
    stageApps,
    toStage,
    toAnchorTarget,
    allTargets,
    overrideMap,
  });

  const resolvedRows = stageApps.map((sourceApp) => {
    const override = overrideMap.get(Number(sourceApp.target.id)) || null;
    const mapping = resolveDownstreamMapping({
      sourceApp,
      toStage,
      toAnchorTarget,
      allTargets,
      override,
      reservedDownstreamOwners,
    });
    return { sourceApp, override, mapping };
  });

  const targetIdsForVersion = [];
  resolvedRows.forEach(({ sourceApp, mapping }) => {
    targetIdsForVersion.push(Number(sourceApp.target.id));
    if (mapping.downstreamTarget?.id) {
      targetIdsForVersion.push(Number(mapping.downstreamTarget.id));
    }
  });

  const db = await getDeployDb();
  const versionsMap = getCurrentVersionsByTarget(db, targetIdsForVersion);
  const latestAutoSyncRunsByTarget = queryLatestAutoSyncRunsBySourceTargetSync(
    db,
    pipeline.id,
    toStage.id,
    getRequestTeamId()
  );

  const summary = {
    total: 0,
    ahead: 0,
    aligned: 0,
    notDeployed: 0,
    sourceNotDeployed: 0,
    ambiguous: 0,
    excluded: 0,
  };

  const rows = resolvedRows.map(({ sourceApp, override, mapping }) => {
    const sourceVersion = versionsMap.get(Number(sourceApp.target.id)) || null;
    const downstreamVersion = mapping.downstreamTarget?.id
      ? versionsMap.get(Number(mapping.downstreamTarget.id)) || null
      : null;
    const diffStatus = computeRowDiffStatus({
      mappingStatus: mapping.status,
      sourceVersion,
      downstreamVersion,
    });

    summary.total += 1;
    if (Object.prototype.hasOwnProperty.call(summary, diffStatus)) {
      summary[diffStatus] += 1;
    }

    return {
      key: `${sourceApp.target.id}:${toStage.id}`,
      role: sourceApp.role,
      relativePath: override?.customRelativePath || sourceApp.relativePath || '',
      sourceTarget: toMatrixTargetSummary(sourceApp.target),
      sourceVersion,
      downstreamStatus: mapping.status,
      matchSource: mapping.matchSource,
      downstreamTarget: toMatrixTargetSummary(mapping.downstreamTarget),
      downstreamVersion,
      derivedDeployRoot: mapping.derivedDeployRoot,
      willAutoCreateTarget: Boolean(mapping.willAutoCreateTarget),
      syncMode: mapping.syncMode,
      autoSync: resolveEffectiveAutoSync(toStage.autoSync, override?.autoSync),
      autoSyncLastRun: toStageAutoSyncLastRunSummary(
        latestAutoSyncRunsByTarget.get(Number(sourceApp.target.id)) || null
      ),
      candidates: mapping.candidates || [],
      reason: mapping.reason || '',
      diffStatus,
      canPromote: Boolean(
        sourceVersion?.recordId &&
          (mapping.status === 'matched' || mapping.status === 'autoCreate')
      ),
      override,
    };
  });

  return {
    pipeline,
    activeTransition: {
      fromStageId: fromStage.id,
      toStageId: toStage.id,
      fromEnvLabel: fromStage.envLabel,
      toEnvLabel: toStage.envLabel,
      fromServerId: fromStage.serverId,
      toServerId: toStage.serverId,
      fromScopeMode: fromStage.scopeMode,
      toScopeMode: toStage.scopeMode,
      fromBaseRoot: resolveStageBaseRoot(
        fromStage,
        allTargets.find((item) => Number(item.id) === Number(fromStage.anchorTargetId)) || null
      ),
      toBaseRoot: resolveStageBaseRoot(toStage, toAnchorTarget),
      defaultSyncMode: toStage.syncMode,
      autoSync: Boolean(toStage.autoSync),
      autoSyncLastRun: toStage.autoSyncLastRun || null,
    },
    transitions: transitions.map((item) => ({
      fromStageId: item.fromStage.id,
      toStageId: item.toStage.id,
      fromEnvLabel: item.fromStage.envLabel,
      toEnvLabel: item.toStage.envLabel,
      defaultSyncMode: item.toStage.syncMode,
      autoSync: Boolean(item.toStage.autoSync),
      autoSyncLastRun: item.toStage.autoSyncLastRun || null,
    })),
    summary,
    rows,
  };
}

/**
 * 查询单个前端目标在全部启用编排链路中的下游晋级上下文。
 * @description 供发布工作台抽屉顶部阶段管线条、部署目标列表及发布历史快捷「同步到 UAT」使用。
 * @param {number} targetId - 源部署目标 ID
 * @returns {Promise<Array<Object>>} 命中的下游流转上下文列表
 */
export async function resolveTargetPromotionContexts(targetId) {
  const numericId = Number(targetId);
  if (!Number.isInteger(numericId) || numericId <= 0) return [];
  const target = await getTarget(numericId);
  if (!target || (target.projectType || 'frontend') !== 'frontend') return [];

  const pipelines = (await listPipelines()).filter((item) => item.enabled && item.stages.length >= 2);
  if (!pipelines.length) return [];

  const allTargets = await listTargets({ projectType: 'frontend' });
  const db = await getDeployDb();
  const contexts = [];

  for (const pipeline of pipelines) {
    for (let index = 0; index < pipeline.stages.length - 1; index += 1) {
      const fromStage = pipeline.stages[index];
      const toStage = pipeline.stages[index + 1];
      if (Number(fromStage.serverId) !== Number(target.serverId)) continue;

      const stageApps = discoverStageApps({
        stage: fromStage,
        toStageId: toStage.id,
        allTargets,
        overrides: pipeline.overrides,
      });
      const matchedApp = stageApps.find((item) => Number(item.target.id) === numericId);
      if (!matchedApp) continue;

      const override = (pipeline.overrides || []).find(
        (ov) => Number(ov.sourceTargetId) === numericId && Number(ov.toStageId) === Number(toStage.id)
      ) || null;
      if (override?.excluded) continue;

      const toAnchorTarget = allTargets.find((item) => Number(item.id) === Number(toStage.anchorTargetId)) || null;
      const overrideMap = new Map();
      (pipeline.overrides || []).forEach((ov) => {
        if (Number(ov.toStageId) === Number(toStage.id)) {
          overrideMap.set(Number(ov.sourceTargetId), ov);
        }
      });
      const reservedDownstreamOwners = buildReservedDownstreamOwners({
        stageApps,
        toStage,
        toAnchorTarget,
        allTargets,
        overrideMap,
      });
      const mapping = resolveDownstreamMapping({
        sourceApp: matchedApp,
        toStage,
        toAnchorTarget,
        allTargets,
        override,
        reservedDownstreamOwners,
      });

      const versionIds = [numericId];
      if (mapping.downstreamTarget?.id) versionIds.push(Number(mapping.downstreamTarget.id));
      const versionsMap = getCurrentVersionsByTarget(db, versionIds);
      const sourceVersion = versionsMap.get(numericId) || null;
      const downstreamVersion = mapping.downstreamTarget?.id ? versionsMap.get(Number(mapping.downstreamTarget.id)) || null : null;
      const diffStatus = computeRowDiffStatus({
        mappingStatus: mapping.status,
        sourceVersion,
        downstreamVersion,
      });

      contexts.push({
        pipelineId: pipeline.id,
        pipelineName: pipeline.name,
        stageIndex: index,
        stages: pipeline.stages.map((st) => ({
          id: st.id,
          stageOrder: st.stageOrder,
          envLabel: st.envLabel,
          serverId: st.serverId,
          serverName: st.serverName,
          syncMode: st.syncMode,
        })),
        fromStage: {
          id: fromStage.id,
          envLabel: fromStage.envLabel,
          serverId: fromStage.serverId,
          serverName: fromStage.serverName,
        },
        toStage: {
          id: toStage.id,
          envLabel: toStage.envLabel,
          serverId: toStage.serverId,
          serverName: toStage.serverName,
        },
        role: matchedApp.role,
        relativePath: override?.customRelativePath || matchedApp.relativePath || '',
        syncMode: mapping.syncMode,
        downstreamStatus: mapping.status,
        downstreamTarget: toMatrixTargetSummary(mapping.downstreamTarget),
        derivedDeployRoot: mapping.derivedDeployRoot,
        willAutoCreateTarget: Boolean(mapping.willAutoCreateTarget),
        candidates: mapping.candidates || [],
        reason: mapping.reason || '',
        sourceVersion,
        downstreamVersion,
        diffStatus,
        canPromote: Boolean(sourceVersion?.recordId && (mapping.status === 'matched' || mapping.status === 'autoCreate')),
      });
    }
  }

  return contexts;
}

/**
 * 首次同步微应用时，按推导路径幂等创建「编排托管」下游部署目标。
 * @param {Object} params - 派生参数
 * @param {Object} params.pipeline - 编排链路
 * @param {Object} params.toStage - 下游环境阶段
 * @param {Object} params.toAnchorTarget - 下游门户主应用目标
 * @param {Object} params.sourceTarget - 上游微应用目标
 * @param {string} params.derivedDeployRoot - 推导的下游部署绝对路径
 * @param {string} [params.operator=''] - 操作人
 * @returns {Promise<{ target: Object, created: boolean }>} 真实下游目标及是否本次新建
 */
export async function ensureDownstreamManagedTarget({
  pipeline,
  toStage,
  toAnchorTarget,
  sourceTarget,
  derivedDeployRoot,
  operator = '',
}) {
  const normalizedRoot = normalizeDeployRootPath(derivedDeployRoot);

  // 1. 先检查是否已存在（避免并发或重试重复创建）
  const existingTargets = await listTargets({ serverId: toStage.serverId, projectType: 'frontend' });
  const alreadyExists = existingTargets.find(
    (item) => safeNormalizeDeployPath(item.deployRoot) === normalizedRoot
  );
  if (alreadyExists) {
    if (!isSameProjectTarget(sourceTarget, alreadyExists)) {
      const error = new Error(`下游部署目录 ${normalizedRoot} 已被其他项目「${alreadyExists.projectName}」占用，无法自动派生托管目标`);
      error.status = 409;
      throw error;
    }
    return { target: alreadyExists, created: false };
  }

  let resolvedNginxInstanceId =
    Number(toStage?.nginxInstanceId || 0) || Number(toAnchorTarget?.nginxInstanceId || 0);
  if (!resolvedNginxInstanceId && toStage?.serverId) {
    try {
      const serverInstances = await listNginxInstances(Number(toStage.serverId));
      const defaultInst = serverInstances.find((inst) => inst.isDefault) || serverInstances[0];
      if (defaultInst?.id) {
        resolvedNginxInstanceId = Number(defaultInst.id);
      }
    } catch {
      // 忽略 Nginx 实例兜底查询失败
    }
  }

  const payload = {
    projectSource: sourceTarget.projectSource || 'ops',
    projectId: Number(sourceTarget.projectId),
    projectName: sourceTarget.projectName,
    projectDescription: sourceTarget.projectDescription || '',
    projectPath: sourceTarget.projectPath,
    repositoryUrl: sourceTarget.repositoryUrl,
    defaultBranch: sourceTarget.defaultBranch || '',
    envName: toStage.envLabel || 'UAT',
    applicationKind: sourceTarget.applicationKind === 'main' ? 'main' : 'micro',
    serverId: Number(toStage.serverId),
    nginxInstanceId: resolvedNginxInstanceId,
    deployRoot: normalizedRoot,
    nginxConfPath: '',
    nginxSiteManaged: false,
    listenPort: 0,
    serverName: '',
    enableNginxTest: false,
    enableNginxReload: false,
    installCommand: sourceTarget.installCommand || '',
    buildCommand: sourceTarget.buildCommand || '',
    buildMemoryMb: Number(sourceTarget.buildMemoryMb || 0),
    artifactDir: sourceTarget.artifactDir || 'dist',
    preserveSubDirs: sourceTarget.preserveSubDirs || '',
    uploadStrategy: sourceTarget.uploadStrategy || 'overlayKeepAssets',
    backupKeepCount: sourceTarget.backupKeepCount ?? null,
    backupMaxSizeMb: sourceTarget.backupMaxSizeMb ?? null,
    backupTtlDays: sourceTarget.backupTtlDays ?? null,
    hashedAssetDirs: sourceTarget.hashedAssetDirs || '',
    visitUrl: '',
    remark: `由发布编排「${pipeline.name}」自动派生托管`,
    createdBy: operator || sourceTarget.createdBy || '',
    projectType: 'frontend',
    managedByPipelineId: Number(pipeline.id),
    originTargetId: Number(sourceTarget.id),
  };

  try {
    const created = await createTarget(payload);
    return { target: created, created: true };
  } catch (error) {
    // 并发建目标命中 409 冲突时复查一次并返回已创建目标
    if (error?.code === 'deploy_target_exists' && error?.details?.targetId) {
      const raced = await getTarget(error.details.targetId);
      if (raced && isSameProjectTarget(sourceTarget, raced)) {
        return { target: raced, created: false };
      }
    }
    throw error;
  }
}

const CONTAINER_DIR_NAMES = new Set([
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
 * 从服务器名或环境标签文本中识别环境简称与晋级阶段权重序。
 * @param {string} text - 原始名称（如服务器名、环境备注）
 * @returns {{ envLabel: string, rank: number, explicit: boolean }} 环境识别结果
 */
export function inferEnvRoleFromName(text) {
  const raw = String(text || '').trim();
  const upper = raw.toUpperCase();
  if (/PROD|PRD|生产|正式|线上/.test(upper)) {
    return { envLabel: 'PROD', rank: 40, explicit: true };
  }
  if (/PRE|STG|STAGE|预发|准生产/.test(upper)) {
    return { envLabel: 'PRE', rank: 30, explicit: true };
  }
  if (/UAT|验收|仿真/.test(upper)) {
    return { envLabel: 'UAT', rank: 20, explicit: true };
  }
  if (/SIT|TEST|联调|测试/.test(upper)) {
    return { envLabel: 'SIT', rank: 10, explicit: true };
  }
  if (/DEV|开发/.test(upper)) {
    return { envLabel: 'DEV', rank: 5, explicit: true };
  }
  return { envLabel: '', rank: 12, explicit: false };
}

/**
 * 判断末级目录名是否更像单个微应用/项目子目录（而非公共容器目录）。
 * @param {string} leafName - 目录末段名
 * @param {Object} target - 部署目标
 * @returns {boolean} 是否疑似子项目目录
 */
function looksLikeAppLeafDir(leafName, target) {
  const leaf = String(leafName || '').trim().toLowerCase();
  if (!leaf || CONTAINER_DIR_NAMES.has(leaf)) return false;
  if (target?.applicationKind === 'micro') return true;
  const compactLeaf = leaf.replace(/[-_.\s]/g, '');
  const projCompact = String(target?.projectName || '').toLowerCase().replace(/[-_.\s]/g, '');
  const pathLeaf = String(target?.projectPath || '').split('/').filter(Boolean).pop()?.toLowerCase().replace(/[-_.\s]/g, '') || '';
  if (compactLeaf.length >= 3 && ((projCompact && (projCompact.includes(compactLeaf) || compactLeaf.includes(projCompact))) || (pathLeaf && (pathLeaf.includes(compactLeaf) || compactLeaf.includes(pathLeaf))))) {
    return true;
  }
  return false;
}

/**
 * 为单台服务器智能推断候选基准部署目录及最佳推荐目录。
 * @param {Object} params - 推断参数
 * @param {Object|null} params.server - 服务器信息（可含 defaultDeployRoot / nginxInstances）
 * @param {Object[]} [params.targets=[]] - 该服务器（或全量）前端部署目标
 * @returns {{ recommendedRoot: string, candidates: Array<{ path: string, reason: string, appCount: number, score: number }> }}
 */
export function inferServerBaseRootCandidates({ server = null, targets = [] }) {
  const serverId = Number(server?.id || 0);
  const serverTargets = (targets || []).filter(
    (item) =>
      (item.projectType || 'frontend') === 'frontend' &&
      (!serverId || Number(item.serverId) === serverId)
  );
  const nonManagedTargets = serverTargets.filter((item) => !item.managedByPipelineId);
  const sampleTargets = nonManagedTargets.length > 0 ? nonManagedTargets : serverTargets;

  const candidateMap = new Map();
  const addVote = (rawPath, score, reason) => {
    const clean = safeNormalizeDeployPath(rawPath);
    if (!clean || clean === '/') return;
    const existing = candidateMap.get(clean);
    if (!existing) {
      candidateMap.set(clean, { path: clean, score, reasons: new Set([reason]) });
    } else {
      existing.score += score;
      if (reason) existing.reasons.add(reason);
    }
  };

  // 1. 统计目标自身嵌套关系与共享父目录投票
  const parentFreq = new Map();
  for (const item of sampleTargets) {
    const clean = safeNormalizeDeployPath(item.deployRoot);
    if (!clean || clean === '/') continue;
    const childCount = sampleTargets.filter(
      (other) => Number(other.id) !== Number(item.id) && Boolean(resolveRelativeDeploySubPath(clean, other.deployRoot))
    ).length;
    if (childCount > 0) {
      addVote(clean, 8 + childCount * 6, `包含 ${childCount} 个子路径微应用`);
    }
    if (item.applicationKind === 'main') {
      addVote(clean, 5, '门户主应用部署目录');
    }
    const parent = safeNormalizeDeployPath(path.posix.dirname(clean));
    if (parent && parent !== '/' && parent !== clean) {
      parentFreq.set(parent, (parentFreq.get(parent) || 0) + 1);
      const leaf = path.posix.basename(clean);
      if (sampleTargets.length === 1 && looksLikeAppLeafDir(leaf, item)) {
        addVote(parent, 7, '微应用所在公共父目录');
      }
    }
  }

  for (const [parent, count] of parentFreq.entries()) {
    if (count >= 2) {
      const leaf = path.posix.basename(parent).toLowerCase();
      const containerBonus = CONTAINER_DIR_NAMES.has(leaf) ? 4 : 0;
      addVote(parent, count * 4 + containerBonus, `${count} 个前端应用的公共父目录`);
    } else if (count === 1) {
      const leaf = path.posix.basename(parent).toLowerCase();
      if (CONTAINER_DIR_NAMES.has(leaf)) {
        addVote(parent, 3, '静态资源容器父目录');
      }
    }
  }

  // 2. 服务器与 Nginx 实例配置的默认目录兜底
  if (server?.defaultDeployRoot) {
    addVote(server.defaultDeployRoot, sampleTargets.length === 0 ? 10 : 3, '服务器默认静态根目录');
  }
  const nginxInstances = Array.isArray(server?.nginxInstances) ? server.nginxInstances : [];
  for (const inst of nginxInstances) {
    if (inst?.defaultDeployRoot) {
      addVote(inst.defaultDeployRoot, inst.isDefault ? 4 : 2, `Nginx 实例「${inst.name || '默认'}」目录`);
    }
    if (inst?.htmlRoot) {
      addVote(inst.htmlRoot, inst.isDefault ? 4 : 2, `Nginx 静态根目录`);
    }
  }

  // 3. 若只有一个目标且仍无高分候选，收录其自身目录
  if (sampleTargets.length === 1) {
    addVote(sampleTargets[0].deployRoot, 2, '已配置前端目标目录');
  }

  const candidates = Array.from(candidateMap.values())
    .map((entry) => {
      const appCount = serverTargets.filter((t) => {
        const clean = safeNormalizeDeployPath(t.deployRoot);
        return clean === entry.path || Boolean(resolveRelativeDeploySubPath(entry.path, clean));
      }).length;
      return {
        path: entry.path,
        score: entry.score + Math.min(appCount, 20) * 0.5,
        appCount,
        reason: Array.from(entry.reasons)[0] || '推断基准目录',
      };
    })
    .sort((a, b) => b.score - a.score || b.appCount - a.appCount || b.path.length - a.path.length)
    .slice(0, 6);

  return {
    recommendedRoot: candidates[0]?.path || '',
    candidates,
  };
}

/**
 * 结合跨服务器同仓库目标的路径后缀规律，精准推算上下游基准根目录映射对。
 * @param {Object} params - 推算参数
 * @param {Object|null} params.fromServer - 上游服务器
 * @param {Object|null} params.toServer - 下游服务器
 * @param {Object[]} [params.fromTargets=[]] - 上游前端目标
 * @param {Object[]} [params.toTargets=[]] - 下游前端目标
 * @returns {{ fromBaseRoot: string, toBaseRoot: string, sharedRepoCount: number, matchedByRule: boolean, fromCandidates: Array<Object>, toCandidates: Array<Object> }}
 */
export function inferPairBaseDeployRoots({ fromServer = null, toServer = null, fromTargets = [], toTargets = [] }) {
  const fromInfo = inferServerBaseRootCandidates({ server: fromServer, targets: fromTargets });
  const toInfo = inferServerBaseRootCandidates({ server: toServer, targets: toTargets });
  const fromCandidateSet = new Set(fromInfo.candidates.map((c) => c.path));
  const toCandidateSet = new Set(toInfo.candidates.map((c) => c.path));

  const pairVotes = new Map();
  let sharedRepoCount = 0;

  for (const ft of fromTargets) {
    const matchedTos = toTargets.filter((tt) => isSameProjectTarget(ft, tt));
    if (!matchedTos.length) continue;
    sharedRepoCount += 1;
    const fClean = safeNormalizeDeployPath(ft.deployRoot);
    if (!fClean || fClean === '/') continue;
    const fSegs = fClean.split('/').filter(Boolean);

    for (const tt of matchedTos) {
      const tClean = safeNormalizeDeployPath(tt.deployRoot);
      if (!tClean || tClean === '/') continue;
      const tSegs = tClean.split('/').filter(Boolean);

      // 计算末尾共享的非容器相对路径段（例如 /home/app/frontend/html/dmDataService ↔ /opt/yuyan/html/dmDataService 只剥离 dmDataService，保留 html）
      let bestPair = null;
      const maxSuffix = Math.min(fSegs.length, tSegs.length);
      for (let k = 1; k < maxSuffix; k += 1) {
        const fSeg = fSegs[fSegs.length - k];
        const tSeg = tSegs[tSegs.length - k];
        if (fSeg !== tSeg) break;
        if (CONTAINER_DIR_NAMES.has(fSeg.toLowerCase())) break;
        const fPrefix = `/${fSegs.slice(0, fSegs.length - k).join('/')}`;
        const tPrefix = `/${tSegs.slice(0, tSegs.length - k).join('/')}`;
        const hitsKnownContainer =
          fromCandidateSet.has(fPrefix) ||
          toCandidateSet.has(tPrefix) ||
          CONTAINER_DIR_NAMES.has(path.posix.basename(fPrefix).toLowerCase()) ||
          CONTAINER_DIR_NAMES.has(path.posix.basename(tPrefix).toLowerCase());
        bestPair = { fromPrefix: fPrefix, toPrefix: tPrefix, weight: hitsKnownContainer ? 12 : 6 };
        if (hitsKnownContainer) break;
      }

      // 若两目标本身就是门户主应用或无共同子目录后缀，直接将双方目录作为候选规则对
      if (!bestPair && (ft.applicationKind === 'main' || tt.applicationKind === 'main' || fromCandidateSet.has(fClean))) {
        bestPair = { fromPrefix: fClean, toPrefix: tClean, weight: 8 };
      }

      if (bestPair && bestPair.fromPrefix !== '/' && bestPair.toPrefix !== '/') {
        const key = `${bestPair.fromPrefix}=>${bestPair.toPrefix}`;
        const cur = pairVotes.get(key) || { ...bestPair, score: 0, hits: 0 };
        cur.score += bestPair.weight;
        cur.hits += 1;
        pairVotes.set(key, cur);
      }
    }
  }

  const countCovered = (targets, rootPath) => {
    const prefix = rootPath === '/' ? '/' : `${rootPath}/`;
    return targets.filter((t) => {
      const clean = safeNormalizeDeployPath(t.deployRoot);
      return clean === rootPath || clean.startsWith(prefix);
    }).length;
  };

  const rankedPairs = Array.from(pairVotes.values())
    .map((entry) => {
      const fromCovered = countCovered(fromTargets, entry.fromPrefix);
      const toCovered = countCovered(toTargets, entry.toPrefix);
      const recBonus =
        (entry.fromPrefix === fromInfo.recommendedRoot ? 14 : 0) +
        (entry.toPrefix === toInfo.recommendedRoot ? 8 : 0);
      const containerBonus =
        (CONTAINER_DIR_NAMES.has(path.posix.basename(entry.fromPrefix).toLowerCase()) ? 4 : 0) +
        (CONTAINER_DIR_NAMES.has(path.posix.basename(entry.toPrefix).toLowerCase()) ? 4 : 0);
      return {
        ...entry,
        fromCovered,
        totalScore: entry.score + fromCovered * 5 + toCovered * 2 + recBonus + containerBonus,
      };
    })
    .sort((a, b) => b.totalScore - a.totalScore || b.fromCovered - a.fromCovered || b.hits - a.hits);
  const topPair = rankedPairs[0] || null;

  const ensureCandidate = (list, targetPath, reason) => {
    if (!targetPath || list.some((item) => item.path === targetPath)) return list;
    return [{ path: targetPath, reason, appCount: 0, score: 99 }, ...list];
  };

  const fromBaseRoot = topPair?.fromPrefix || fromInfo.recommendedRoot;
  const toBaseRoot = topPair?.toPrefix || toInfo.recommendedRoot;

  return {
    fromBaseRoot,
    toBaseRoot,
    sharedRepoCount,
    matchedByRule: Boolean(topPair),
    fromCandidates: ensureCandidate(fromInfo.candidates, fromBaseRoot, '跨环境路径规律反推'),
    toCandidates: ensureCandidate(toInfo.candidates, toBaseRoot, '跨环境路径规律反推'),
  };
}

/**
 * 内部复用：基于草稿阶段和覆盖规则计算单条相邻流转边的完整应用映射预览。
 * @param {Object} params - 预览参数
 * @returns {{ rows: Array<Object>, summary: Object, fromBaseRoot: string, toBaseRoot: string }}
 */
function evaluateTransitionDraft({ fromStage, toStage, allTargets, overrides = [], versionsMap = null }) {
  const fromAnchorTarget = fromStage.anchorTargetId
    ? allTargets.find((item) => Number(item.id) === Number(fromStage.anchorTargetId)) || null
    : null;
  const toAnchorTarget = toStage.anchorTargetId
    ? allTargets.find((item) => Number(item.id) === Number(toStage.anchorTargetId)) || null
    : null;

  const stageApps = discoverStageApps({
    stage: fromStage,
    toStageId: toStage.id || 0,
    allTargets,
    overrides,
  });

  const overrideMap = new Map();
  overrides.forEach((ov) => {
    const matchToStage =
      (toStage.id && Number(ov.toStageId) === Number(toStage.id)) ||
      (Number.isInteger(Number(ov.toStageOrder)) && Number(ov.toStageOrder) === Number(toStage.stageOrder));
    if (matchToStage) {
      overrideMap.set(Number(ov.sourceTargetId), ov);
    }
  });

  const reservedDownstreamOwners = buildReservedDownstreamOwners({
    stageApps,
    toStage,
    toAnchorTarget,
    allTargets,
    overrideMap,
  });

  const summary = {
    total: 0,
    matched: 0,
    autoCreate: 0,
    ambiguous: 0,
    invalidPath: 0,
    excluded: 0,
    ahead: 0,
    aligned: 0,
    notDeployed: 0,
    sourceNotDeployed: 0,
  };

  const rows = stageApps.map((sourceApp) => {
    const override = overrideMap.get(Number(sourceApp.target.id)) || null;
    const mapping = resolveDownstreamMapping({
      sourceApp,
      toStage,
      toAnchorTarget,
      allTargets,
      override,
      reservedDownstreamOwners,
    });
    const sourceVersion = versionsMap ? versionsMap.get(Number(sourceApp.target.id)) || null : null;
    const downstreamVersion =
      versionsMap && mapping.downstreamTarget?.id
        ? versionsMap.get(Number(mapping.downstreamTarget.id)) || null
        : null;
    const diffStatus = computeRowDiffStatus({
      mappingStatus: mapping.status,
      sourceVersion,
      downstreamVersion,
    });

    summary.total += 1;
    if (Object.prototype.hasOwnProperty.call(summary, mapping.status)) {
      summary[mapping.status] += 1;
    }
    if (Object.prototype.hasOwnProperty.call(summary, diffStatus)) {
      summary[diffStatus] += 1;
    }

    return {
      key: `${sourceApp.target.id}:${toStage.stageOrder}`,
      role: sourceApp.role,
      relativePath: override?.customRelativePath || sourceApp.relativePath || '',
      inBaseRoot: Boolean(sourceApp.inBaseRoot),
      sourceTarget: toMatrixTargetSummary(sourceApp.target),
      sourceVersion,
      downstreamStatus: mapping.status,
      matchSource: mapping.matchSource,
      downstreamTarget: toMatrixTargetSummary(mapping.downstreamTarget),
      downstreamVersion,
      derivedDeployRoot: mapping.derivedDeployRoot,
      willAutoCreateTarget: Boolean(mapping.willAutoCreateTarget),
      syncMode: mapping.syncMode,
      candidates: mapping.candidates || [],
      reason: mapping.reason || '',
      diffStatus,
      canPromote: Boolean(
        sourceVersion?.recordId && (mapping.status === 'matched' || mapping.status === 'autoCreate')
      ),
      override,
    };
  });

  return {
    rows,
    summary,
    fromBaseRoot: resolveStageBaseRoot(fromStage, fromAnchorTarget),
    toBaseRoot: resolveStageBaseRoot(toStage, toAnchorTarget),
  };
}

/**
 * 智能发现当前团队可一键生成的发布编排建议列表（按服务器对、路径规律与环境阶段自动组合）。
 * @returns {Promise<{ suggestions: Array<Object>, serverProfiles: Array<Object> }>}
 */
export async function suggestDeployPipelines() {
  const [servers, allTargets, existingPipelines] = await Promise.all([
    listServers(),
    listTargets({ projectType: 'frontend' }),
    listPipelines(),
  ]);

  const targetsByServer = new Map();
  for (const t of allTargets) {
    const sid = Number(t.serverId);
    if (!targetsByServer.has(sid)) targetsByServer.set(sid, []);
    targetsByServer.get(sid).push(t);
  }

  const serverProfiles = servers.map((server) => {
    const targets = targetsByServer.get(Number(server.id)) || [];
    const role = inferEnvRoleFromName(server.name);
    const rootInfo = inferServerBaseRootCandidates({ server, targets });
    const mainTarget = targets.find((t) => t.applicationKind === 'main') || null;
    return {
      serverId: Number(server.id),
      serverName: server.name,
      serverHost: server.host || '',
      inferredEnvLabel: role.envLabel,
      envRank: role.rank,
      explicitEnv: role.explicit,
      frontendTargetCount: targets.length,
      nonManagedTargetCount: targets.filter((t) => !t.managedByPipelineId).length,
      recommendedBaseRoot: rootInfo.recommendedRoot,
      baseRootCandidates: rootInfo.candidates,
      mainTargetId: mainTarget ? Number(mainTarget.id) : null,
      mainTargetName: mainTarget?.projectName || '',
    };
  });

  // 构建已有链路索引（按起止服务器 ID 对）
  const existingByServerPair = new Map();
  for (const p of existingPipelines) {
    if (!p.stages || p.stages.length < 2) continue;
    for (let i = 0; i < p.stages.length - 1; i += 1) {
      const key = `${p.stages[i].serverId}->${p.stages[i + 1].serverId}`;
      if (!existingByServerPair.has(key)) {
        existingByServerPair.set(key, p);
      }
    }
  }

  const serverMap = new Map(servers.map((s) => [Number(s.id), s]));
  const suggestions = [];

  for (const fromProfile of serverProfiles) {
    if (fromProfile.frontendTargetCount === 0) continue;
    const fromTargets = targetsByServer.get(fromProfile.serverId) || [];
    const fromServer = serverMap.get(fromProfile.serverId);

    for (const toProfile of serverProfiles) {
      if (toProfile.serverId === fromProfile.serverId) continue;
      // 跳过明显逆序（如 PROD -> SIT / UAT -> SIT）
      if (fromProfile.explicitEnv && toProfile.explicitEnv && fromProfile.envRank >= toProfile.envRank) {
        continue;
      }
      // 如果上游显式为 UAT/PRE/PROD 且下游是非显式但目标数更多，多半方向反了
      if (
        fromProfile.explicitEnv &&
        fromProfile.envRank >= 20 &&
        !toProfile.explicitEnv &&
        toProfile.frontendTargetCount > fromProfile.frontendTargetCount
      ) {
        continue;
      }

      const toTargets = targetsByServer.get(toProfile.serverId) || [];
      const toServer = serverMap.get(toProfile.serverId);
      const pairRule = inferPairBaseDeployRoots({
        fromServer,
        toServer,
        fromTargets,
        toTargets,
      });

      // 过滤掉毫无关联的两台服务器（既无同仓库、下游也没环境标识、又没基准目录）
      if (pairRule.sharedRepoCount === 0 && !toProfile.explicitEnv && !pairRule.toBaseRoot) {
        continue;
      }

      const fromEnvLabel = fromProfile.inferredEnvLabel || 'SIT';
      let toEnvLabel = toProfile.inferredEnvLabel || 'UAT';
      if (toEnvLabel.toUpperCase() === fromEnvLabel.toUpperCase()) {
        toEnvLabel = fromEnvLabel === 'SIT' ? 'UAT' : 'PROD';
      }

      const draftFromStage = {
        id: 0,
        stageOrder: 0,
        envLabel: fromEnvLabel,
        scopeMode: PIPELINE_SCOPE_MODES.server,
        serverId: fromProfile.serverId,
        serverName: fromProfile.serverName,
        baseDeployRoot: pairRule.fromBaseRoot,
        anchorTargetId: null,
        syncMode: PROMOTION_SYNC_MODES.artifactSync,
      };
      const draftToStage = {
        id: 0,
        stageOrder: 1,
        envLabel: toEnvLabel,
        scopeMode: PIPELINE_SCOPE_MODES.server,
        serverId: toProfile.serverId,
        serverName: toProfile.serverName,
        baseDeployRoot: pairRule.toBaseRoot,
        anchorTargetId: null,
        syncMode: PROMOTION_SYNC_MODES.artifactSync,
      };

      const preview = evaluateTransitionDraft({
        fromStage: draftFromStage,
        toStage: draftToStage,
        allTargets,
        overrides: [],
      });

      const autoReadyCount = preview.summary.matched + preview.summary.autoCreate;
      const score =
        pairRule.sharedRepoCount * 20 +
        (pairRule.matchedByRule ? 18 : 0) +
        (toProfile.explicitEnv ? 12 : 0) +
        Math.min(autoReadyCount, 15) * 2 +
        (fromProfile.frontendTargetCount >= toProfile.frontendTargetCount ? 6 : 0);

      const existing = existingByServerPair.get(`${fromProfile.serverId}->${toProfile.serverId}`) || null;
      const ruleText =
        pairRule.fromBaseRoot && pairRule.toBaseRoot
          ? `${pairRule.fromBaseRoot}/* → ${pairRule.toBaseRoot}/*`
          : '按同仓库自动匹配';

      suggestions.push({
        key: `${fromProfile.serverId}->${toProfile.serverId}`,
        name: `${fromProfile.serverName} → ${toProfile.serverName}（${fromEnvLabel} → ${toEnvLabel}）`,
        description: `自动合并 ${fromProfile.serverName} 全部前端应用，按目录规则 ${ruleText} 同步至 ${toProfile.serverName}`,
        score,
        sharedRepoCount: pairRule.sharedRepoCount,
        matchedByRule: pairRule.matchedByRule,
        ruleText,
        existingPipelineId: existing?.id || null,
        existingPipelineName: existing?.name || '',
        existingPipelineScopeMode: existing?.stages?.[0]?.scopeMode || '',
        summary: {
          total: preview.summary.total,
          matched: preview.summary.matched,
          autoCreate: preview.summary.autoCreate,
          needsAttention: preview.summary.ambiguous + preview.summary.invalidPath,
        },
        stages: [
          {
            envLabel: fromEnvLabel,
            serverId: fromProfile.serverId,
            serverName: fromProfile.serverName,
            scopeMode: PIPELINE_SCOPE_MODES.server,
            baseDeployRoot: pairRule.fromBaseRoot,
            syncMode: PROMOTION_SYNC_MODES.artifactSync,
          },
          {
            envLabel: toEnvLabel,
            serverId: toProfile.serverId,
            serverName: toProfile.serverName,
            scopeMode: PIPELINE_SCOPE_MODES.server,
            baseDeployRoot: pairRule.toBaseRoot,
            syncMode: PROMOTION_SYNC_MODES.artifactSync,
          },
        ],
      });
    }
  }

  suggestions.sort((a, b) => b.score - a.score || b.summary.total - a.summary.total);

  return {
    suggestions: suggestions.slice(0, 8),
    serverProfiles,
  };
}

/**
 * 预览草稿编排配置（不入库）的跨环境应用合并与映射规则结果，供「一键智能生成编排」所见即所得确认。
 * @param {Object} payload - 草稿参数
 * @param {Array<Object>} payload.stages - 草稿环境阶段列表
 * @param {Array<Object>} [payload.overrides=[]] - 草稿例外规则（排除/自定义路径）
 * @returns {Promise<Object>} 预览结果
 */
export async function previewDraftPipeline(payload = {}) {
  const rawStages = Array.isArray(payload?.stages) ? payload.stages : [];
  if (rawStages.length < 2) {
    const error = new Error('至少需要选择 2 个环境阶段（如 SIT → UAT）才能预览编排规则');
    error.status = 400;
    throw error;
  }

  const [servers, allTargets, existingPipelines] = await Promise.all([
    listServers(),
    listTargets({ projectType: 'frontend' }),
    listPipelines(),
  ]);
  const serverMap = new Map(servers.map((s) => [Number(s.id), s]));
  const targetsByServer = new Map();
  for (const t of allTargets) {
    const sid = Number(t.serverId);
    if (!targetsByServer.has(sid)) targetsByServer.set(sid, []);
    targetsByServer.get(sid).push(t);
  }

  const normalizedStages = rawStages.map((raw, idx) => {
    const serverId = Number(raw?.serverId || 0);
    const server = serverMap.get(serverId) || null;
    const anchorTargetId = Number(raw?.anchorTargetId || 0) || null;
    const scopeMode = normalizeStageScopeMode(
      raw?.scopeMode,
      anchorTargetId ? PIPELINE_SCOPE_MODES.anchor : PIPELINE_SCOPE_MODES.server
    );
    return {
      id: Number(raw?.id || 0),
      stageOrder: idx,
      envLabel: String(raw?.envLabel || (idx === 0 ? 'SIT' : idx === 1 ? 'UAT' : `ENV-${idx + 1}`)).trim(),
      serverId,
      serverName: server?.name || '',
      serverHost: server?.host || '',
      scopeMode,
      baseDeployRoot: safeNormalizeDeployPath(raw?.baseDeployRoot),
      anchorTargetId,
      syncMode: idx === 0
        ? PROMOTION_SYNC_MODES.artifactSync
        : normalizePromotionSyncMode(raw?.syncMode, PROMOTION_SYNC_MODES.artifactSync),
    };
  });

  // 如果相邻阶段存在未手动填写的 baseDeployRoot，自动补齐智能推算建议（供前端参考，不强制覆盖用户清空）
  const stageRootHints = normalizedStages.map((st) => {
    const server = serverMap.get(st.serverId) || null;
    const targets = targetsByServer.get(st.serverId) || [];
    return inferServerBaseRootCandidates({ server, targets });
  });

  const pairRecommendations = [];
  for (let i = 0; i < normalizedStages.length - 1; i += 1) {
    const fromSt = normalizedStages[i];
    const toSt = normalizedStages[i + 1];
    const rule = inferPairBaseDeployRoots({
      fromServer: serverMap.get(fromSt.serverId) || null,
      toServer: serverMap.get(toSt.serverId) || null,
      fromTargets: targetsByServer.get(fromSt.serverId) || [],
      toTargets: targetsByServer.get(toSt.serverId) || [],
    });
    pairRecommendations.push(rule);
  }

  const db = await getDeployDb();
  const allTargetIds = allTargets.map((t) => Number(t.id));
  const versionsMap = getCurrentVersionsByTarget(db, allTargetIds);
  const draftOverrides = Array.isArray(payload?.overrides) ? payload.overrides : [];

  const transitions = [];
  for (let i = 0; i < normalizedStages.length - 1; i += 1) {
    const fromStage = normalizedStages[i];
    const toStage = normalizedStages[i + 1];
    const evalRes = evaluateTransitionDraft({
      fromStage,
      toStage,
      allTargets,
      overrides: draftOverrides,
      versionsMap,
    });
    transitions.push({
      fromStageOrder: i,
      toStageOrder: i + 1,
      fromEnvLabel: fromStage.envLabel,
      toEnvLabel: toStage.envLabel,
      fromServerName: fromStage.serverName,
      toServerName: toStage.serverName,
      fromBaseRoot: evalRes.fromBaseRoot,
      toBaseRoot: evalRes.toBaseRoot,
      recommendedFromBaseRoot: pairRecommendations[i]?.fromBaseRoot || '',
      recommendedToBaseRoot: pairRecommendations[i]?.toBaseRoot || '',
      syncMode: toStage.syncMode,
      summary: evalRes.summary,
      rows: evalRes.rows,
    });
  }

  const serverSeqKey = normalizedStages.map((s) => s.serverId).join('->');
  const existingPipeline =
    existingPipelines.find((p) => p.stages.map((s) => s.serverId).join('->') === serverSeqKey) || null;

  return {
    stages: normalizedStages.map((st, idx) => ({
      ...st,
      recommendedBaseRoot: stageRootHints[idx]?.recommendedRoot || '',
      baseRootCandidates: stageRootHints[idx]?.candidates || [],
    })),
    transitions,
    existingPipeline: existingPipeline
      ? {
          id: existingPipeline.id,
          name: existingPipeline.name,
          scopeMode: existingPipeline.stages?.[0]?.scopeMode || 'anchor',
        }
      : null,
  };
}
