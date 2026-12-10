/**
 * 前端多环境晋级执行服务（单应用预检与同步、Phase 4 批量晋级基础）。
 * @description 编排源环境版本校验、下游托管目标自动派生、产物精确提取（artifactSync）或同 Commit 重建（rebuildCommit），
 * 并完全复用 deploy-service.mjs 的上传、目录锁、清理门禁、CAS 备份与回滚管线。
 */

import crypto from 'node:crypto';
import {
  getDeployDb,
  getCurrentVersionsByTarget,
  getLatestSuccessfulRecord,
  getNginxInstance,
  getRecord,
  getServerWithCredential,
  getTarget,
  listNginxInstances,
  listPhysicalServerTargets,
  listTargets,
} from './deploy-store.mjs';
import {
  batchDetectRealRoots,
  deployTarget,
  detectDeployRoot,
  getTargetContext,
  resolveEffectiveDeploySudo,
  resolveProtectedEntriesWithDetails,
} from './deploy-service.mjs';
import {
  classifyDeployRootRisk,
  computeCleanupScopeFingerprint,
  diffCleanupScope,
  isSharedDeployRoot,
  manifestTopNames,
  RESERVED_DEPLOY_ENTRIES,
} from './deploy-cleanup-policy.mjs';
import {
  createPromotionBatch,
  getPipeline,
  getPromotionBatch,
  normalizePromotionSyncMode,
  PROMOTION_SYNC_MODES,
  updatePromotionBatch,
} from './deploy-pipeline-store.mjs';
import { getRequestContext, runRequestContext } from './request-context.mjs';
import {
  buildReservedDownstreamOwners,
  discoverStageApps,
  ensureDownstreamManagedTarget,
  resolveDownstreamMapping,
  resolvePipelineTransition,
} from './deploy-pipeline-resolver.mjs';
import { extractRemoteArtifactFromSource } from './deploy-artifact-extractor.mjs';
import { publishDeployEvent } from './deploy-event-service.mjs';
import { withSsh } from './ssh-service.mjs';
import { getTestHooks } from './test-hooks.mjs';

/**
 * 为已存在或待自动派生的下游目标计算目录清理预览。
 * @param {{ target: Object, server: Object, nginxInstance: Object|null }} ctx - 下游目标上下文
 * @returns {Promise<Object>} 目录清理预览结果
 */
export async function computeDownstreamCleanupPreview({ target, server, nginxInstance = null }) {
  const deployUseSudo = resolveEffectiveDeploySudo(server, nginxInstance);
  const testHooks = getTestHooks();
  const effectiveWithSsh = testHooks?.withSsh || withSsh;
  const otherRealRootsMap = new Map();

  const probe = await effectiveWithSsh(server, async (conn) => {
    try {
      const physicalTargets = await listPhysicalServerTargets({ serverId: target.serverId });
      const otherTargets = physicalTargets.filter(
        (t) => Number(t.id) !== Number(target.id) && t.projectType !== 'backend' && t.deployRoot
      );
      if (otherTargets.length > 0) {
        const otherPaths = otherTargets.map((t) => t.deployRoot);
        const detectedOthers = await batchDetectRealRoots(conn, otherPaths, deployUseSudo).catch(() => otherPaths);
        otherTargets.forEach((t, i) => {
          otherRealRootsMap.set(t.id, detectedOthers[i]);
        });
      }
    } catch {
      // 忽略物理探测失败，降级使用配置路径
    }
    return detectDeployRoot(conn, target.deployRoot, deployUseSudo, {
      ensureDir: false,
      nginxInstance,
      otherTargetRoots: [...otherRealRootsMap.values()],
      pinnedStateRoot: target.stateRoot || '',
    });
  });

  const realRoot = probe.realRoot || target.deployRoot;
  const nginxPaths = {
    confPath: target.nginxConfPath || nginxInstance?.defaultNginxConfPath || '',
    nginxRoot: nginxInstance?.nginxRoot || '',
    sitesDir: nginxInstance?.sitesDir || '',
    baseRoot: nginxInstance?.baseRoot || '',
    htmlRoot: nginxInstance?.htmlRoot || '',
  };
  const risk = classifyDeployRootRisk(realRoot, { ...nginxPaths, nginxPaths });

  let allServerTargets = [];
  try {
    allServerTargets = await listPhysicalServerTargets({ serverId: target.serverId });
  } catch {
    allServerTargets = await listTargets({ serverId: target.serverId });
  }
  const isSharedRoot = isSharedDeployRoot({ target, allServerTargets, nginxInstance });
  const protectedDetails = await resolveProtectedEntriesWithDetails(target, {
    currentRealRoot: realRoot,
    realRootsByTargetId: otherRealRootsMap,
  });
  const protectedSet = new Set(protectedDetails.allProtected);
  const reservedSet = new Set(RESERVED_DEPLOY_ENTRIES);

  if (probe.exists === false) {
    return {
      realRoot,
      configuredRoot: target.deployRoot,
      directoryExists: false,
      riskLevel: risk.level,
      riskReason: risk.reason,
      manifestFound: false,
      willReplaceOrClean: [],
      protected: protectedDetails.protectedList,
      reserved: [],
      unknown: [],
      isSharedRoot,
      scopeFingerprint: '',
      matchesConfirmed: false,
      lastConfirmedAt: target.cleanupConfirmedAt || '',
      lastConfirmedBy: target.cleanupConfirmedBy || '',
      scopeDiff: { addedProtected: [], addedUnknown: [], removedItems: [], hasChanges: false },
    };
  }

  const existingNames = probe.existingNames || [];
  const manifestTopList = manifestTopNames(probe.manifestText);
  const manifestFound = Boolean(probe.manifestText && probe.manifestText.trim());
  const willReplaceOrClean = manifestTopList.filter(
    (name) => existingNames.includes(name) && !protectedSet.has(name) && !reservedSet.has(name)
  );
  const replaceOrCleanSet = new Set(willReplaceOrClean);
  const reserved = existingNames.filter((name) => reservedSet.has(name));
  const unknown = existingNames.filter(
    (name) => !protectedSet.has(name) && !reservedSet.has(name) && !replaceOrCleanSet.has(name)
  );

  const currentScope = { protected: protectedDetails.allProtected, unknown };
  const scopeFingerprint = computeCleanupScopeFingerprint(realRoot, protectedDetails.allProtected, unknown);
  let lastConfirmedScope = null;
  if (target.cleanupConfirmedScope) {
    try {
      lastConfirmedScope = typeof target.cleanupConfirmedScope === 'string'
        ? JSON.parse(target.cleanupConfirmedScope)
        : target.cleanupConfirmedScope;
    } catch {}
  }
  const matchesConfirmed = Boolean(target.cleanupConfirmedFingerprint && target.cleanupConfirmedFingerprint === scopeFingerprint);
  const scopeDiff = diffCleanupScope(currentScope, lastConfirmedScope);

  return {
    realRoot,
    configuredRoot: target.deployRoot,
    directoryExists: true,
    riskLevel: risk.level,
    riskReason: risk.reason,
    manifestFound,
    willReplaceOrClean,
    protected: protectedDetails.protectedList,
    reserved,
    unknown,
    isSharedRoot,
    scopeFingerprint,
    matchesConfirmed,
    lastConfirmedAt: target.cleanupConfirmedAt || '',
    lastConfirmedBy: target.cleanupConfirmedBy || '',
    scopeDiff,
  };
}

/**
 * 解析单次晋级请求的完整上下文（链路、阶段、源目标、源线上版本、下游映射与模式）。
 * @param {number} pipelineId - 编排链路 ID
 * @param {{ sourceTargetId: number, toStageId?: number, modeOverride?: string }} payload - 请求参数
 * @returns {Promise<Object>} 解析后的晋级上下文
 */
export async function resolvePromotionContext(pipelineId, payload = {}) {
  const pipeline = await getPipeline(pipelineId);
  if (!pipeline) {
    const error = new Error('编排链路不存在');
    error.status = 404;
    throw error;
  }
  if (!pipeline.enabled) {
    const error = new Error('该编排链路已停用，请先启用后再执行同步');
    error.status = 400;
    throw error;
  }

  const sourceTargetId = Number(payload.sourceTargetId || 0);
  if (!sourceTargetId) {
    const error = new Error('缺少源部署目标 ID');
    error.status = 400;
    throw error;
  }

  const { activeTransition } = resolvePipelineTransition(pipeline, {
    toStageId: Number(payload.toStageId || 0),
  });
  const { fromStage, toStage } = activeTransition;
  const allTargets = await listTargets({ projectType: 'frontend' });
  const stageApps = discoverStageApps({
    stage: fromStage,
    toStageId: toStage.id,
    allTargets,
    overrides: pipeline.overrides,
  });

  const sourceApp = stageApps.find((item) => Number(item.target.id) === sourceTargetId);
  if (!sourceApp) {
    const error = new Error(`部署目标 #${sourceTargetId} 不属于编排「${pipeline.name}」的 ${fromStage.envLabel} 阶段`);
    error.status = 400;
    throw error;
  }

  const toAnchorTarget = allTargets.find((item) => Number(item.id) === Number(toStage.anchorTargetId)) || null;
  const overrideMap = new Map();
  (pipeline.overrides || []).forEach((ov) => {
    if (Number(ov.toStageId) === Number(toStage.id)) {
      overrideMap.set(Number(ov.sourceTargetId), ov);
    }
  });
  const override = overrideMap.get(sourceTargetId) || null;
  const reservedDownstreamOwners = buildReservedDownstreamOwners({
    stageApps,
    toStage,
    toAnchorTarget,
    allTargets,
    overrideMap,
  });

  const mapping = resolveDownstreamMapping({
    sourceApp,
    toStage,
    toAnchorTarget,
    allTargets,
    override,
    reservedDownstreamOwners,
  });
  if (mapping.status === 'excluded') {
    const error = new Error('该应用已从当前编排链路排除，无法同步');
    error.status = 400;
    throw error;
  }
  if (mapping.status !== 'matched' && mapping.status !== 'autoCreate') {
    const error = new Error(mapping.reason || '下游目标映射异常，请先手动绑定下游目标');
    error.status = 400;
    error.code = 'PROMOTION_MAPPING_UNRESOLVED';
    error.details = { mappingStatus: mapping.status, candidates: mapping.candidates || [] };
    throw error;
  }

  const db = await getDeployDb();
  const versionsMap = getCurrentVersionsByTarget(db, [
    sourceTargetId,
    ...(mapping.downstreamTarget?.id ? [Number(mapping.downstreamTarget.id)] : []),
  ]);
  const sourceVersion = versionsMap.get(sourceTargetId) || null;
  const downstreamVersion = mapping.downstreamTarget?.id ? versionsMap.get(Number(mapping.downstreamTarget.id)) || null : null;
  const latestSourceRecord = await getLatestSuccessfulRecord(sourceTargetId);

  const effectiveSyncMode = payload.modeOverride
    ? normalizePromotionSyncMode(payload.modeOverride, mapping.syncMode)
    : mapping.syncMode;

  return {
    pipeline,
    fromStage,
    toStage,
    toAnchorTarget,
    sourceApp,
    sourceTarget: sourceApp.target,
    sourceVersion,
    latestSourceRecord,
    downstreamVersion,
    mapping,
    effectiveSyncMode,
  };
}

/**
 * 解析晋级发布应使用的分支（按源版本记录 -> 源目标默认分支 -> 下游目标默认分支依次取值，绝不隐式回退到 dev）。
 * @param {Object|null} sourceVersion - 源环境当前版本
 * @param {Object|null} sourceTarget - 源部署目标
 * @param {Object|null} downstreamTarget - 下游部署目标
 * @returns {string} 解析后的分支名（未配置时为空串）
 */
function resolvePromotionBranch(sourceVersion, sourceTarget, downstreamTarget) {
  return String(sourceVersion?.branch || sourceTarget?.defaultBranch || downstreamTarget?.defaultBranch || '').trim();
}

/**
 * 晋级前预检：返回源版本摘要、下游映射、是否首次自动创建托管目标及 UAT 目录清理预览。
 * @param {number} pipelineId - 编排链路 ID
 * @param {{ sourceTargetId: number, toStageId?: number, modeOverride?: string, skipCleanupProbe?: boolean }} payload - 预检参数
 * @returns {Promise<Object>} 预检结果
 */
export async function previewPromotion(pipelineId, payload = {}) {
  const ctx = await resolvePromotionContext(pipelineId, payload);
  const {
    pipeline,
    fromStage,
    toStage,
    toAnchorTarget,
    sourceApp,
    sourceTarget,
    sourceVersion,
    downstreamVersion,
    mapping,
    effectiveSyncMode,
  } = ctx;

  const warnings = [];
  const promotionBranch = resolvePromotionBranch(sourceVersion, sourceTarget, mapping.downstreamTarget);
  if (!sourceVersion?.recordId) {
    warnings.push(`${fromStage.envLabel} 环境尚无成功发布记录，请先发布 ${fromStage.envLabel} 后再同步`);
  } else if (!promotionBranch) {
    warnings.push('源版本和部署目标均未配置分支，请先为目标配置部署分支后再同步');
  }
  if (mapping.willAutoCreateTarget) {
    warnings.push(`首次同步将按相对路径在 ${toStage.envLabel} 自动派生「编排托管」目标：${mapping.derivedDeployRoot}`);
  }
  if (sourceVersion?.commitSha && downstreamVersion?.commitSha && sourceVersion.commitSha.toLowerCase() === downstreamVersion.commitSha.toLowerCase()) {
    warnings.push(`${toStage.envLabel} 当前已是相同版本（${sourceVersion.commitSha.slice(0, 8)}），再次同步将覆盖当前版本`);
  }

  let cleanupPreview = null;
  let cleanupPreviewError = '';
  if (!payload.skipCleanupProbe) {
    try {
      let targetForProbe = mapping.downstreamTarget;
      let serverForProbe = null;
      let nginxInstanceForProbe = null;
      if (targetForProbe) {
        const targetCtx = await getTargetContext(targetForProbe.id);
        targetForProbe = targetCtx.target;
        serverForProbe = targetCtx.server;
        nginxInstanceForProbe = targetCtx.nginxInstance;
      } else {
        serverForProbe = await getServerWithCredential(toStage.serverId);
        const probeNginxId = Number(toStage.nginxInstanceId || 0) || Number(toAnchorTarget?.nginxInstanceId || 0);
        if (probeNginxId) {
          nginxInstanceForProbe = await getNginxInstance(probeNginxId);
        } else if (toStage.serverId) {
          const insts = await listNginxInstances(Number(toStage.serverId)).catch(() => []);
          nginxInstanceForProbe = insts.find((item) => item.isDefault) || insts[0] || null;
        }
        targetForProbe = {
          id: 0,
          projectType: 'frontend',
          projectName: sourceTarget.projectName,
          serverId: toStage.serverId,
          deployRoot: mapping.derivedDeployRoot,
          nginxConfPath: '',
          uploadStrategy: sourceTarget.uploadStrategy || 'overlayKeepAssets',
          preserveSubDirs: sourceTarget.preserveSubDirs || '',
          stateRoot: '',
          cleanupConfirmedFingerprint: '',
          cleanupConfirmedAt: '',
          cleanupConfirmedBy: '',
          cleanupConfirmedScope: '',
        };
      }
      if (serverForProbe) {
        cleanupPreview = await computeDownstreamCleanupPreview({
          target: targetForProbe,
          server: serverForProbe,
          nginxInstance: nginxInstanceForProbe,
        });
      }
    } catch (error) {
      cleanupPreviewError = error?.message || '探测下游目录预览失败';
    }
  }

  return {
    pipelineId: pipeline.id,
    pipelineName: pipeline.name,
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
    role: sourceApp.role,
    relativePath: sourceApp.relativePath || '',
    sourceTarget: {
      id: sourceTarget.id,
      projectName: sourceTarget.projectName,
      envName: sourceTarget.envName,
      defaultBranch: sourceTarget.defaultBranch,
      deployRoot: sourceTarget.deployRoot,
      uploadStrategy: sourceTarget.uploadStrategy,
    },
    sourceVersion,
    downstreamTarget: mapping.downstreamTarget
      ? {
          id: mapping.downstreamTarget.id,
          projectName: mapping.downstreamTarget.projectName,
          envName: mapping.downstreamTarget.envName,
          deployRoot: mapping.downstreamTarget.deployRoot,
          uploadStrategy: mapping.downstreamTarget.uploadStrategy,
          visitUrl: mapping.downstreamTarget.visitUrl,
          managedByPipelineId: mapping.downstreamTarget.managedByPipelineId || null,
        }
      : null,
    downstreamVersion,
    derivedDeployRoot: mapping.derivedDeployRoot,
    willAutoCreateTarget: Boolean(mapping.willAutoCreateTarget),
    effectiveSyncMode,
    canExecute: Boolean(sourceVersion?.recordId && promotionBranch),
    warnings,
    cleanupPreview,
    cleanupPreviewError,
  };
}

/**
 * 在进入调度器之前解析并准备真实下游目标（首次同步自动派生托管目标）与动作类型。
 * @param {number} pipelineId - 编排链路 ID
 * @param {Object} payload - 晋级参数
 * @returns {Promise<{ ctx: Object, downstreamTarget: Object, createdManagedTarget: boolean, action: 'promoteSync'|'promoteRebuild' }>}
 */
export async function preparePromotionExecution(pipelineId, payload = {}) {
  const ctx = await resolvePromotionContext(pipelineId, payload);
  if (!ctx.sourceVersion?.recordId) {
    const error = new Error(`${ctx.fromStage.envLabel} 尚无成功发布记录，无法同步到 ${ctx.toStage.envLabel}`);
    error.status = 400;
    error.code = 'SOURCE_NOT_DEPLOYED';
    throw error;
  }

  // 乐观版本防漂移检查：防止打开确认抽屉期间源环境被他人重发或回滚
  const expectedSourceRecordId = Number(payload.expectedSourceRecordId || 0);
  if (expectedSourceRecordId && Number(ctx.sourceVersion.recordId) !== expectedSourceRecordId) {
    const error = new Error(
      `${ctx.fromStage.envLabel} 当前线上版本已变更（现为 ${String(ctx.sourceVersion.commitSha || '').slice(0, 8) || `#${ctx.sourceVersion.recordId}`}），请刷新预检确认后再同步`
    );
    error.status = 409;
    error.code = 'SOURCE_VERSION_CHANGED';
    error.details = {
      expectedSourceRecordId,
      actualSourceRecordId: ctx.sourceVersion.recordId,
      actualCommitSha: ctx.sourceVersion.commitSha || '',
    };
    throw error;
  }

  if (!resolvePromotionBranch(ctx.sourceVersion, ctx.sourceTarget, ctx.mapping.downstreamTarget)) {
    const error = new Error('源版本和部署目标均未配置分支，请先为目标配置部署分支后再同步');
    error.status = 400;
    error.code = 'PROMOTION_BRANCH_MISSING';
    throw error;
  }

  let downstreamTarget = ctx.mapping.downstreamTarget;
  let createdManagedTarget = false;
  if (!downstreamTarget && ctx.mapping.willAutoCreateTarget) {
    const ensured = await ensureDownstreamManagedTarget({
      pipeline: ctx.pipeline,
      toStage: ctx.toStage,
      toAnchorTarget: ctx.toAnchorTarget,
      sourceTarget: ctx.sourceTarget,
      derivedDeployRoot: ctx.mapping.derivedDeployRoot,
      operator: String(payload.operator || '').trim(),
    });
    downstreamTarget = ensured.target;
    createdManagedTarget = ensured.created;
    if (createdManagedTarget) {
      publishDeployEvent({ domains: ['targets', 'pipelines'] });
    }
  }

  if (!downstreamTarget?.id) {
    const error = new Error('未能解析有效的下游部署目标');
    error.status = 400;
    throw error;
  }

  const action = ctx.effectiveSyncMode === PROMOTION_SYNC_MODES.rebuildCommit
    ? 'promoteRebuild'
    : 'promoteSync';

  return {
    ctx,
    downstreamTarget,
    createdManagedTarget,
    action,
  };
}

/**
 * 执行单应用晋级（已由调用方获取下游目标并进入任务调度器后运行）。
 * @param {Object} prepared - preparePromotionExecution 返回的执行上下文
 * @param {Object} payload - 发布参数（operator、signal、extraCleanupNames、cleanReplaceConfirmed、confirmedFingerprint、gitlabToken 等）
 * @param {Object} emit - 进度回调
 * @returns {Promise<Object>} 发布记录结果
 */
export async function executePreparedPromotion(prepared, payload = {}, emit = null) {
  const { ctx, downstreamTarget, createdManagedTarget } = prepared;
  const { pipeline, fromStage, toStage, sourceTarget, sourceVersion, latestSourceRecord, effectiveSyncMode } = ctx;
  const operator = String(payload.operator || '').trim() || '未知操作人';
  const signal = payload.signal;
  const log = (level, message, stage = '') => emit?.log?.(level, message, stage);
  const autoSyncNote = String(payload.autoSyncNote || '').trim();

  if (autoSyncNote) {
    log('info', autoSyncNote, 'validate');
  }

  if (createdManagedTarget) {
    log('info', `已在 ${toStage.envLabel} 自动派生编排托管目标 #${downstreamTarget.id}：${downstreamTarget.deployRoot}`, 'validate');
  }

  const promotionMeta = {
    pipelineId: pipeline.id,
    fromRecordId: sourceVersion.recordId,
    fromTargetId: sourceTarget.id,
    mode: effectiveSyncMode,
  };

  const branch = resolvePromotionBranch(sourceVersion, sourceTarget, downstreamTarget);
  if (!branch) {
    const error = new Error('源版本和部署目标均未配置分支，请先为目标配置部署分支后再同步');
    error.status = 400;
    error.code = 'PROMOTION_BRANCH_MISSING';
    throw error;
  }

  let extracted = null;
  try {
    const deployPayload = {
      operator,
      branch,
      gitlabToken: payload.gitlabToken || '',
      extraCleanupNames: payload.extraCleanupNames,
      cleanReplaceConfirmed: payload.cleanReplaceConfirmed,
      confirmedFingerprint: payload.confirmedFingerprint,
      forceInstallDependencies: Boolean(payload.forceInstallDependencies),
      recordAction: 'promote',
      promotionMeta,
      ...(autoSyncNote ? { autoSyncNote } : {}),
      signal,
    };

    if (effectiveSyncMode === PROMOTION_SYNC_MODES.artifactSync) {
      emit?.stage?.(
        'extract-artifact',
        25,
        '提取源环境产物',
        `从 ${fromStage.envLabel}（${fromStage.serverName}）按 current.txt 打包线上产物`
      );
      const sourceCtx = await getTargetContext(sourceTarget.id);
      extracted = await extractRemoteArtifactFromSource({
        sourceTarget: sourceCtx.target,
        sourceServer: sourceCtx.server,
        sourceNginxInstance: sourceCtx.nginxInstance,
        signal,
        log,
      });
      deployPayload.preparedArtifact = {
        artifactPath: extracted.artifactPath,
        label: `${fromStage.envLabel} 线上产物 (${String(sourceVersion.commitSha || '').slice(0, 8) || `#${sourceVersion.recordId}`})`,
        commitSha: sourceVersion.commitSha || '',
        commitMessage: sourceVersion.commitMessage || latestSourceRecord?.commitMessage || '',
        commitAuthor: latestSourceRecord?.commitAuthor || sourceVersion.operator || '',
        transferPhases: Array.isArray(extracted.transferPhases) ? extracted.transferPhases : [],
        ...(Number(extracted.transferStartedAt) > 0 ? { transferStartedAt: Number(extracted.transferStartedAt) } : {}),
      };
    } else {
      if (!sourceVersion.commitSha) {
        const error = new Error('源环境当前版本缺少 Commit SHA，无法执行「同 Commit 重新构建」');
        error.status = 400;
        throw error;
      }
      log(
        'info',
        `编排模式：同 Commit 重新构建（锁定 ${fromStage.envLabel} 提交 ${sourceVersion.commitSha.slice(0, 8)}）`,
        'validate'
      );
      deployPayload.checkoutCommitSha = sourceVersion.commitSha;
      deployPayload.expectedCommitSha = sourceVersion.commitSha;
    }

    const result = await deployTarget(downstreamTarget.id, deployPayload, emit);
    publishDeployEvent({ domains: ['pipelines', 'targets', 'records'], targetIds: [sourceTarget.id, downstreamTarget.id] });
    return result;
  } finally {
    if (extracted?.cleanup) {
      await extracted.cleanup();
    }
  }
}

/**
 * 批量晋级前统一预检（单项异常不阻断其余项预检）。
 * @param {number} pipelineId - 编排链路 ID
 * @param {{ toStageId?: number, sourceTargetIds: number[], skipCleanupProbe?: boolean }} payload - 预检参数
 * @returns {Promise<{ items: Array<{ sourceTargetId: number, projectName: string, ok: boolean, error?: string, preview?: Object }> }>}
 */
export async function previewBatchPromotion(pipelineId, payload = {}) {
  const uniqueIds = Array.from(
    new Set((Array.isArray(payload.sourceTargetIds) ? payload.sourceTargetIds : []).map((id) => Number(id)).filter((id) => id > 0))
  );
  if (!uniqueIds.length) {
    const error = new Error('请至少选择一个待同步应用');
    error.status = 400;
    throw error;
  }

  const results = new Array(uniqueIds.length);
  const concurrency = Math.min(4, uniqueIds.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < uniqueIds.length) {
      const idx = cursor;
      cursor += 1;
      const sourceTargetId = uniqueIds[idx];
      try {
        const preview = await previewPromotion(pipelineId, {
          sourceTargetId,
          toStageId: Number(payload.toStageId || 0),
          skipCleanupProbe: Boolean(payload.skipCleanupProbe),
        });
        results[idx] = {
          sourceTargetId,
          projectName: preview.sourceTarget.projectName,
          ok: Boolean(preview.canExecute),
          ...(preview.canExecute ? {} : { error: preview.warnings?.[0] || '该应用当前不可同步' }),
          preview,
        };
      } catch (error) {
        const target = await getTarget(sourceTargetId).catch(() => null);
        results[idx] = {
          sourceTargetId,
          projectName: target?.projectName || `#${sourceTargetId}`,
          ok: false,
          error: error?.message || '预检失败',
        };
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return { items: results };
}

/**
 * 根据批次内全部子项状态聚合整体批次状态。
 * @param {Array<Object>} items - 批次子项
 * @returns {'running'|'completed'|'partial_failed'|'failed'} 聚合状态
 */
export function computeBatchOverallStatus(items = []) {
  if (!items.length) return 'completed';
  const hasActive = items.some((item) => item.status === 'queued' || item.status === 'running');
  if (hasActive) return 'running';
  const successCount = items.filter((item) => item.status === 'success').length;
  const failedCount = items.filter((item) => item.status === 'failed' || item.status === 'stopped').length;
  if (failedCount === 0) return 'completed';
  if (successCount === 0) return 'failed';
  return 'partial_failed';
}

/**
 * 发起批量同步任务：每项独立走统一调度器与目录锁，单项失败不阻断其余项，结果持久化可查可重试。
 * @param {number} pipelineId - 编排链路 ID
 * @param {Object} payload - 批量请求参数
 * @param {{ scheduleTargetTask: Function, gitlabToken?: string, onItemSettled?: (itemState: Object, info: { batchId: string, record?: Object, error?: Error }) => (void | Promise<void>) }} deps - 调度器注入依赖
 * @returns {Promise<Object>} 创建后的批次对象
 */
export async function startBatchPromotion(pipelineId, payload = {}, deps = {}) {
  const { scheduleTargetTask, gitlabToken = '', onItemSettled = null } = deps;
  if (typeof scheduleTargetTask !== 'function') {
    throw new Error('缺少批量任务调度器依赖');
  }
  const pipeline = await getPipeline(pipelineId);
  if (!pipeline) {
    const error = new Error('编排链路不存在');
    error.status = 404;
    throw error;
  }
  const { activeTransition } = resolvePipelineTransition(pipeline, {
    toStageId: Number(payload.toStageId || 0),
  });
  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  if (!rawItems.length) {
    const error = new Error('请至少勾选一个应用执行批量同步');
    error.status = 400;
    throw error;
  }

  const operator = String(payload.operator || '').trim() || '未知操作人';
  const batchId = `batch-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const reqCtx = getRequestContext();
  const notifyItemSettled = (itemState, info = {}) => {
    if (typeof onItemSettled !== 'function') return;
    try {
      const maybePromise = onItemSettled({ ...itemState }, { batchId, ...info });
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch {
      // 回调异常绝不影响批量同步主流程
    }
  };

  const preparedEntries = [];
  const precheckFailedSettlements = [];
  const initialItems = [];

  for (const rawItem of rawItems) {
    const sourceTargetId = Number(rawItem?.sourceTargetId || 0);
    if (!sourceTargetId) continue;
    try {
      const prepared = await preparePromotionExecution(pipeline.id, {
        sourceTargetId,
        toStageId: activeTransition.toStage.id,
        expectedSourceRecordId: rawItem.expectedSourceRecordId,
        modeOverride: rawItem.modeOverride,
        operator,
      });
      const itemState = {
        sourceTargetId,
        downstreamTargetId: prepared.downstreamTarget.id,
        projectName: prepared.ctx.sourceTarget.projectName,
        role: prepared.ctx.sourceApp.role,
        syncMode: prepared.ctx.effectiveSyncMode,
        derivedDeployRoot: prepared.downstreamTarget.deployRoot,
        createdManagedTarget: prepared.createdManagedTarget,
        sourceRecordId: prepared.ctx.sourceVersion?.recordId || 0,
        sourceCommitSha: prepared.ctx.sourceVersion?.commitSha || '',
        status: 'queued',
        stage: 'queued',
        percent: 0,
        message: '等待调度执行',
        recordId: 0,
        taskId: null,
        errorCode: '',
        error: '',
        startedAt: new Date().toISOString(),
        finishedAt: '',
      };
      initialItems.push(itemState);
      preparedEntries.push({ prepared, rawItem, itemState });
    } catch (error) {
      const fallbackTarget = await getTarget(sourceTargetId).catch(() => null);
      const failedItem = {
        sourceTargetId,
        downstreamTargetId: 0,
        projectName: fallbackTarget?.projectName || `#${sourceTargetId}`,
        role: 'micro',
        syncMode: normalizePromotionSyncMode(rawItem?.modeOverride || activeTransition.toStage.syncMode),
        derivedDeployRoot: '',
        createdManagedTarget: false,
        sourceRecordId: 0,
        sourceCommitSha: '',
        status: 'failed',
        stage: 'validate',
        percent: 0,
        message: '预检校验失败',
        recordId: 0,
        taskId: null,
        errorCode: String(error?.code || ''),
        error: error?.message || '初始化同步失败',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      };
      initialItems.push(failedItem);
      precheckFailedSettlements.push({ itemState: failedItem, error });
    }
  }

  const overallInitStatus = computeBatchOverallStatus(initialItems);
  await createPromotionBatch({
    id: batchId,
    pipelineId: pipeline.id,
    fromStageId: activeTransition.fromStage.id,
    toStageId: activeTransition.toStage.id,
    status: overallInitStatus,
    operator,
    items: initialItems,
    finishedAt: overallInitStatus === 'running' ? '' : new Date().toISOString(),
  });

  for (const failedEntry of precheckFailedSettlements) {
    notifyItemSettled(failedEntry.itemState, { error: failedEntry.error });
  }

  // 串行写盘更新锁，防止多任务并发 finish 时互相覆盖 items_json
  let persistChain = Promise.resolve();
  const persistBatchSnapshot = () => {
    const status = computeBatchOverallStatus(initialItems);
    const finishedAt = status === 'running' ? '' : new Date().toISOString();
    persistChain = persistChain.then(() =>
      runRequestContext(reqCtx, async () => {
        await updatePromotionBatch(batchId, { status, items: initialItems, finishedAt });
        publishDeployEvent({ domains: ['pipelines', 'targets', 'records'] });
      }).catch(() => {})
    );
    return persistChain;
  };

  const scheduleFailedSettlements = [];

  for (const entry of preparedEntries) {
    const { prepared, rawItem, itemState } = entry;
    const itemAutoSyncNote = String(rawItem?.autoSyncNote || payload.autoSyncNote || '').trim();
    try {
      const { task, promise } = await scheduleTargetTask({
        targetId: prepared.downstreamTarget.id,
        action: prepared.action,
        body: {
          operator,
          extraCleanupNames: rawItem.extraCleanupNames,
          cleanReplaceConfirmed: rawItem.cleanReplaceConfirmed,
          confirmedFingerprint: rawItem.confirmedFingerprint,
        },
        runner: (signal, emit) =>
          runRequestContext(reqCtx, () =>
            executePreparedPromotion(
              prepared,
              {
                operator,
                gitlabToken,
                extraCleanupNames: rawItem.extraCleanupNames,
                cleanReplaceConfirmed: rawItem.cleanReplaceConfirmed,
                confirmedFingerprint: rawItem.confirmedFingerprint,
                ...(itemAutoSyncNote ? { autoSyncNote: itemAutoSyncNote } : {}),
                signal,
              },
              emit
            )
          ),
      });

      itemState.taskId = task?.persistentId ?? null;
      itemState.status = task?.queued ? 'queued' : 'running';
      itemState.stage = task?.currentStage || 'validate';
      itemState.message = task?.queued ? '排队等待执行' : '正在同步';

      promise
        .then((record) => {
          const stopped = record?.status === 'stopped';
          itemState.status = stopped ? 'stopped' : 'success';
          itemState.stage = stopped ? 'cancel' : 'finish';
          itemState.percent = stopped ? itemState.percent : 100;
          itemState.recordId = Number(record?.id || 0);
          itemState.message = stopped ? '任务已停止' : '同步成功';
          itemState.errorCode = stopped ? 'stopped' : '';
          itemState.error = '';
          itemState.finishedAt = new Date().toISOString();
          return persistBatchSnapshot().then(() => {
            notifyItemSettled(itemState, { record });
          });
        })
        .catch((err) => {
          itemState.status = 'failed';
          itemState.stage = 'error';
          itemState.recordId = Number(err?.deployRecord?.id || itemState.recordId || 0);
          itemState.errorCode = String(err?.code || '');
          itemState.error = err?.message || '同步执行失败';
          itemState.message = itemState.error;
          itemState.finishedAt = new Date().toISOString();
          return persistBatchSnapshot().then(() => {
            notifyItemSettled(itemState, { error: err });
          });
        });
    } catch (scheduleErr) {
      itemState.status = 'failed';
      itemState.stage = 'queued';
      itemState.errorCode = String(scheduleErr?.code || '');
      itemState.error = scheduleErr?.message || '任务调度失败';
      itemState.message = itemState.error;
      itemState.finishedAt = new Date().toISOString();
      scheduleFailedSettlements.push({ itemState, error: scheduleErr });
    }
  }

  await persistBatchSnapshot();
  for (const failedEntry of scheduleFailedSettlements) {
    notifyItemSettled(failedEntry.itemState, { error: failedEntry.error });
  }
  return getPromotionBatch(batchId);
}

/**
 * 查询批量同步批次最新状态，合并运行中任务的实时阶段/进度/事件日志。
 * @param {string} batchId - 批次 ID
 * @param {{ getActiveSnapshot?: (targetId: number) => Object|null }} [deps={}] - 实时快照读取函数
 * @returns {Promise<Object|null>} 实时增强后的批次对象
 */
export async function getEnrichedPromotionBatch(batchId, deps = {}) {
  const batch = await getPromotionBatch(batchId);
  if (!batch) return null;
  const getActiveSnapshot = deps.getActiveSnapshot;

  const enrichedItems = await Promise.all(
    (batch.items || []).map(async (item) => {
      if ((item.status === 'queued' || item.status === 'running') && item.downstreamTargetId && typeof getActiveSnapshot === 'function') {
        const snap = getActiveSnapshot(item.downstreamTargetId);
        if (snap) {
          const latestStage = [...(snap.events || [])].reverse().find((ev) => ev.type === 'stage');
          return {
            ...item,
            status: snap.queued ? 'queued' : snap.running ? 'running' : item.status,
            stage: snap.currentStage || item.stage,
            percent: typeof latestStage?.percent === 'number' ? latestStage.percent : item.percent,
            message: latestStage?.message || (snap.queued ? `排队第 ${snap.queuePosition || 1} 位` : item.message),
            liveEvents: snap.events || [],
          };
        }
      }
      if (item.recordId && (item.status === 'success' || item.status === 'failed' || item.status === 'stopped')) {
        const rec = await getRecord(item.recordId).catch(() => null);
        if (rec?.logs?.length) {
          return {
            ...item,
            liveEvents: rec.logs.map((l) => ({
              type: l.level === 'error' ? 'error' : 'log',
              level: l.level,
              stage: l.stage,
              message: l.message,
              timestamp: l.timestamp,
            })),
          };
        }
      }
      return item;
    })
  );

  return {
    ...batch,
    items: enrichedItems,
  };
}

/**
 * 仅对指定批次中的失败/停止项发起新一轮重试批次。
 * @param {string} batchId - 原批次 ID
 * @param {{ operator?: string }} payload - 重试参数
 * @param {{ scheduleTargetTask: Function, gitlabToken?: string }} deps - 调度依赖
 * @returns {Promise<Object>} 新建的重试批次对象
 */
export async function retryBatchPromotionFailed(batchId, payload = {}, deps = {}) {
  const originBatch = await getPromotionBatch(batchId);
  if (!originBatch) {
    const error = new Error('批量同步批次不存在');
    error.status = 404;
    throw error;
  }
  const failedItems = (originBatch.items || []).filter(
    (item) => item.status === 'failed' || item.status === 'stopped'
  );
  if (!failedItems.length) {
    const error = new Error('当前批次没有需要重试的失败项');
    error.status = 400;
    throw error;
  }
  return startBatchPromotion(
    originBatch.pipelineId,
    {
      toStageId: originBatch.toStageId,
      operator: payload.operator || originBatch.operator,
      items: failedItems.map((item) => ({
        sourceTargetId: item.sourceTargetId,
        modeOverride: item.syncMode,
      })),
    },
    deps
  );
}
