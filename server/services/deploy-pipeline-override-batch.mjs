/**
 * 发布编排单应用「自动同步」覆盖规则批量设置编排服务。
 *
 * 自动同步覆盖三态语义：
 * - `''`（跟随流转边）：应用跟随所在流转边的自动同步开关（边开则自动，边关则手动）；
 * - `'on'`（强制开启）：即使流转边开关关闭，该应用仍会自动同步（仅复用产物直推生效；同 Commit 重建模式触发时会跳过并记日志）；
 * - `'off'`（强制关闭）：即使流转边开关开启，该应用也绝不自动同步。
 *
 * 架构分层：本模块协调 deploy-pipeline-store（单事务持久化，不依赖 resolver）与 deploy-pipeline-resolver（源阶段应用发现），避免循环引用。
 */

import { listTargets } from './deploy-store.mjs';
import {
  AUTO_SYNC_OVERRIDE_VALUES,
  batchUpdatePipelineOverrideAutoSync,
  getPipeline,
} from './deploy-pipeline-store.mjs';
import { discoverStageApps } from './deploy-pipeline-resolver.mjs';
import { publishDeployEvent } from './deploy-event-service.mjs';

/** 单次批量设置允许的最大应用数量 */
export const MAX_BATCH_AUTO_SYNC_ITEMS = 200;

const STRICT_AUTO_SYNC_VALUES = new Set([
  AUTO_SYNC_OVERRIDE_VALUES.inherit,
  AUTO_SYNC_OVERRIDE_VALUES.on,
  AUTO_SYNC_OVERRIDE_VALUES.off,
]);

/**
 * 构造带 HTTP 状态码的校验错误。
 * @param {number} status - HTTP 状态码
 * @param {string} message - 中文错误提示
 * @param {string} [code] - 稳定错误码
 * @returns {Error} 错误对象
 */
function createHttpError(status, message, code = '') {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

/**
 * 校验并去重 `sourceTargetIds` 数组（必须为非空正整数数组，去重后不超过 200 项）。
 * @param {unknown} rawList - 原始入参
 * @returns {number[]} 去重且保序的正整数数组
 */
function parseAndDedupeSourceTargetIds(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) {
    throw createHttpError(400, '请至少选择一个需要设置的应用', 'invalid_source_target_ids');
  }
  const seen = new Set();
  const deduped = [];
  for (const item of rawList) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item <= 0) {
      throw createHttpError(400, 'sourceTargetIds 必须为正整数数组', 'invalid_source_target_ids');
    }
    if (!seen.has(item)) {
      seen.add(item);
      deduped.push(item);
    }
  }
  if (deduped.length === 0) {
    throw createHttpError(400, '请至少选择一个需要设置的应用', 'invalid_source_target_ids');
  }
  if (deduped.length > MAX_BATCH_AUTO_SYNC_ITEMS) {
    throw createHttpError(
      400,
      `单次批量设置最多支持 ${MAX_BATCH_AUTO_SYNC_ITEMS} 个应用（当前 ${deduped.length} 个）`,
      'too_many_items'
    );
  }
  return deduped;
}

/**
 * 批量设置指定流转边下多个应用的「自动同步」覆盖规则。
 * - 请求级校验不通过直接抛出 400 / 404；
 * - 单项校验失败（目标不存在或跨团队 / 非前端目标 / 不在当前链路源阶段内）不影响其余项；
 * - 全部有效项在单个数据库事务中原子提交，事务失败时全部有效项回滚并记为 `write_failed`；
 * - 任一项发生实际更新时发布一次 `pipelines` 变更事件。
 * @param {number} pipelineId - 编排链路 ID
 * @param {{ toStageId: number, autoSync: ''|'on'|'off', sourceTargetIds: number[] }} payload - 请求体
 * @param {{ writeBatchOverrides?: Function, onAfterItemWrite?: Function }} [deps={}] - 可选测试注入依赖
 * @returns {Promise<{ pipelineId: number, toStageId: number, autoSync: ''|'on'|'off', total: number, updated: number, unchanged: number, failed: number, results: Array<Object> }>}
 */
export async function batchSetPipelineOverrideAutoSync(pipelineId, payload = {}, deps = {}) {
  const pid = Number(pipelineId);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw createHttpError(400, '编排链路 ID 无效', 'invalid_pipeline_id');
  }

  const toStageId = Number(payload?.toStageId);
  if (!Number.isSafeInteger(toStageId) || toStageId <= 0) {
    throw createHttpError(400, '目标阶段 toStageId 必须为正整数', 'invalid_to_stage_id');
  }

  if (typeof payload?.autoSync !== 'string' || !STRICT_AUTO_SYNC_VALUES.has(payload.autoSync)) {
    throw createHttpError(
      400,
      "autoSync 参数无效，仅支持 ''（跟随流转边）、'on'（强制开启）或 'off'（强制关闭）",
      'invalid_auto_sync'
    );
  }
  const autoSync = payload.autoSync;

  const sourceTargetIds = parseAndDedupeSourceTargetIds(payload?.sourceTargetIds);

  const pipeline = await getPipeline(pid);
  if (!pipeline) {
    throw createHttpError(404, '编排链路不存在', 'pipeline_not_found');
  }

  const stages = (pipeline.stages || []).slice().sort((a, b) => a.stageOrder - b.stageOrder);
  const toStageIndex = stages.findIndex((st) => Number(st.id) === toStageId);
  if (toStageIndex < 0) {
    throw createHttpError(400, '目标阶段不属于当前编排链路', 'invalid_to_stage_id');
  }
  if (toStageIndex === 0) {
    throw createHttpError(400, '首个源环境阶段没有入边，不支持设置自动同步覆盖', 'first_stage_not_allowed');
  }

  const fromStage = stages[toStageIndex - 1];
  const toStage = stages[toStageIndex];

  // listTargets 已按当前请求团队严格隔离，跨团队目标不会被查出，杜绝存在性泄漏
  const allTargets = await listTargets();
  const targetById = new Map(allTargets.map((target) => [Number(target.id), target]));
  const discoveredApps = discoverStageApps({
    stage: fromStage,
    toStageId: toStage.id,
    allTargets,
    overrides: pipeline.overrides || [],
  });
  const stageAppIdSet = new Set(discoveredApps.map((app) => Number(app.target.id)));

  const failedById = new Map();
  const validItems = [];

  for (const sourceTargetId of sourceTargetIds) {
    const target = targetById.get(sourceTargetId) || null;
    if (!target) {
      failedById.set(sourceTargetId, {
        sourceTargetId,
        projectName: '',
        status: 'failed',
        code: 'target_not_found',
        message: '部署目标不存在',
      });
      continue;
    }
    const projectName = String(target.projectName || '');
    if ((target.projectType || 'frontend') !== 'frontend') {
      failedById.set(sourceTargetId, {
        sourceTargetId,
        projectName,
        status: 'failed',
        code: 'not_frontend_target',
        message: '仅前端部署目标支持自动同步设置',
      });
      continue;
    }
    if (!stageAppIdSet.has(sourceTargetId)) {
      failedById.set(sourceTargetId, {
        sourceTargetId,
        projectName,
        status: 'failed',
        code: 'not_in_pipeline',
        message: '该应用不在当前发布编排的源环境范围内',
      });
      continue;
    }
    validItems.push({ sourceTargetId, projectName });
  }

  const writeBatch = typeof deps.writeBatchOverrides === 'function'
    ? deps.writeBatchOverrides
    : batchUpdatePipelineOverrideAutoSync;

  const outcomeById = new Map();
  if (validItems.length > 0) {
    try {
      const written = await writeBatch(pipeline.id, toStage.id, autoSync, validItems, {
        onAfterItemWrite: deps.onAfterItemWrite,
      });
      for (const entry of written) {
        outcomeById.set(Number(entry.sourceTargetId), entry);
      }
    } catch (writeError) {
      const writeMsg =
        writeError?.code === 'stage_changed'
          ? writeError.message
          : writeError?.message
            ? `批量保存失败（已回滚）：${writeError.message}`
            : '批量保存失败，已回滚本次修改';
      for (const item of validItems) {
        outcomeById.set(item.sourceTargetId, {
          sourceTargetId: item.sourceTargetId,
          projectName: item.projectName,
          status: 'failed',
          code: 'write_failed',
          message: writeMsg,
        });
      }
    }
  }

  const results = sourceTargetIds.map(
    (id) =>
      failedById.get(id) ||
      outcomeById.get(id) || {
        sourceTargetId: id,
        projectName: '',
        status: 'failed',
        code: 'write_failed',
        message: '未获取到保存结果',
      }
  );

  let updated = 0;
  let unchanged = 0;
  let failed = 0;
  for (const item of results) {
    if (item.status === 'updated') updated += 1;
    else if (item.status === 'unchanged') unchanged += 1;
    else failed += 1;
  }

  if (updated > 0) {
    publishDeployEvent({ domains: ['pipelines'] });
  }

  return {
    pipelineId: pipeline.id,
    toStageId: toStage.id,
    autoSync,
    total: results.length,
    updated,
    unchanged,
    failed,
    results,
  };
}
