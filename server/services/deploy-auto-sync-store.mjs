/**
 * 自动同步执行记录（deploy_auto_sync_runs）持久化存储。
 * @description 提供幂等插入、状态更新、按阶段查询最近一次运行及重启中断收口能力，全部按 team_id 隔离。
 */

import { getDeployDb } from './deploy-store.mjs';
import { getRequestTeamId } from './request-context.mjs';

/** 自动同步运行状态常量 */
export const AUTO_SYNC_RUN_STATUSES = Object.freeze({
  pending: 'pending',
  running: 'running',
  retryWait: 'retry_wait',
  success: 'success',
  failed: 'failed',
  needsConfirmation: 'needs_confirmation',
  skipped: 'skipped',
  superseded: 'superseded',
  interrupted: 'interrupted',
});

/**
 * 生成当前 ISO 时间戳。
 * @returns {string} ISO 字符串
 */
function now() {
  return new Date().toISOString();
}

/**
 * 规范化可选正整数 ID。
 * @param {unknown} value - 原始值
 * @returns {number|null} 正整数或 null
 */
function normalizeOptionalId(value) {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

/**
 * 映射自动同步运行记录数据库行。
 * @param {Object|null} row - 数据库行
 * @returns {Object|null} 运行记录对象
 */
export function mapAutoSyncRunRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    teamId: String(row.team_id || ''),
    pipelineId: Number(row.pipeline_id),
    toStageId: Number(row.to_stage_id),
    sourceTargetId: Number(row.source_target_id),
    sourceRecordId: Number(row.source_record_id),
    downstreamTargetId: normalizeOptionalId(row.downstream_target_id),
    status: String(row.status || AUTO_SYNC_RUN_STATUSES.pending),
    attempts: Number(row.attempts || 0),
    batchId: String(row.batch_id || ''),
    errorCode: String(row.error_code || ''),
    lastError: String(row.last_error || ''),
    triggerOperator: String(row.trigger_operator || ''),
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || ''),
    finishedAt: String(row.finished_at || ''),
  };
}

/**
 * 转换为对外暴露在 stage.autoSyncLastRun 上的精简摘要。
 * @param {Object|null} run - 运行记录（映射后对象或数据库行）
 * @returns {{
 *   status: string,
 *   sourceRecordId: number,
 *   batchId: string,
 *   errorCode: string,
 *   lastError: string,
 *   attempts: number,
 *   updatedAt: string,
 * }|null} 摘要对象
 */
export function toStageAutoSyncLastRunSummary(run) {
  if (!run) return null;
  return {
    status: String(run.status || ''),
    sourceRecordId: Number(run.sourceRecordId ?? run.source_record_id ?? 0),
    batchId: String(run.batchId ?? run.batch_id ?? ''),
    errorCode: String(run.errorCode ?? run.error_code ?? ''),
    lastError: String(run.lastError ?? run.last_error ?? ''),
    attempts: Number(run.attempts || 0),
    updatedAt: String(run.updatedAt ?? run.updated_at ?? ''),
  };
}

/**
 * 幂等插入一条自动同步运行记录（基于 UNIQUE(pipeline_id, to_stage_id, source_target_id, source_record_id)）。
 * @param {Object} payload - 运行记录字段
 * @returns {Promise<{ inserted: boolean, run: Object|null }>} 是否为本次新插入及对应记录
 */
export async function insertAutoSyncRunIfAbsent(payload = {}) {
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const pipelineId = Number(payload.pipelineId || 0);
  const toStageId = Number(payload.toStageId || 0);
  const sourceTargetId = Number(payload.sourceTargetId || 0);
  const sourceRecordId = Number(payload.sourceRecordId || 0);
  if (!pipelineId || !toStageId || !sourceTargetId || !sourceRecordId) {
    throw new Error('insertAutoSyncRunIfAbsent 缺少必填关联 ID');
  }
  const ts = now();
  const res = db
    .prepare(
      `INSERT OR IGNORE INTO deploy_auto_sync_runs
       (team_id, pipeline_id, to_stage_id, source_target_id, source_record_id, downstream_target_id,
        status, attempts, batch_id, error_code, last_error, trigger_operator, created_at, updated_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      teamId,
      pipelineId,
      toStageId,
      sourceTargetId,
      sourceRecordId,
      normalizeOptionalId(payload.downstreamTargetId),
      String(payload.status || AUTO_SYNC_RUN_STATUSES.pending),
      Math.max(0, Number(payload.attempts || 0)),
      String(payload.batchId || ''),
      String(payload.errorCode || ''),
      String(payload.lastError || ''),
      String(payload.triggerOperator || ''),
      ts,
      ts,
      String(payload.finishedAt || '')
    );

  const row = db
    .prepare(
      `SELECT * FROM deploy_auto_sync_runs
       WHERE team_id = ? AND pipeline_id = ? AND to_stage_id = ? AND source_target_id = ? AND source_record_id = ?`
    )
    .get(teamId, pipelineId, toStageId, sourceTargetId, sourceRecordId);

  return {
    inserted: Number(res.changes || 0) > 0,
    run: mapAutoSyncRunRow(row),
  };
}

/**
 * 查询单条自动同步运行记录（按团队隔离）。
 * @param {number} runId - 运行记录 ID
 * @returns {Promise<Object|null>} 运行记录对象
 */
export async function getAutoSyncRun(runId) {
  const id = normalizeOptionalId(runId);
  if (!id) return null;
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const row = db
    .prepare('SELECT * FROM deploy_auto_sync_runs WHERE id = ? AND team_id = ?')
    .get(id, teamId);
  return mapAutoSyncRunRow(row);
}

/**
 * 更新自动同步运行记录（按团队隔离）。
 * @param {number} runId - 运行记录 ID
 * @param {Object} [patch={}] - 更新字段
 * @returns {Promise<Object|null>} 更新后的运行记录
 */
export async function updateAutoSyncRun(runId, patch = {}) {
  const id = normalizeOptionalId(runId);
  if (!id) return null;
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const current = db
    .prepare('SELECT * FROM deploy_auto_sync_runs WHERE id = ? AND team_id = ?')
    .get(id, teamId);
  if (!current) return null;

  const allowedStatuses = Array.isArray(patch.onlyIfStatuses) && patch.onlyIfStatuses.length
    ? patch.onlyIfStatuses.map((s) => String(s))
    : null;
  if (allowedStatuses && !allowedStatuses.includes(String(current.status))) {
    return mapAutoSyncRunRow(current);
  }

  const ts = now();
  const statusGuard = allowedStatuses
    ? ` AND status IN (${allowedStatuses.map(() => '?').join(',')})`
    : '';
  db.prepare(
    `UPDATE deploy_auto_sync_runs
     SET downstream_target_id = ?,
         status = ?,
         attempts = ?,
         batch_id = ?,
         error_code = ?,
         last_error = ?,
         updated_at = ?,
         finished_at = ?
     WHERE id = ? AND team_id = ?${statusGuard}`
  ).run(
    patch.downstreamTargetId !== undefined
      ? normalizeOptionalId(patch.downstreamTargetId)
      : normalizeOptionalId(current.downstream_target_id),
    patch.status !== undefined ? String(patch.status) : String(current.status),
    patch.attempts !== undefined ? Math.max(0, Number(patch.attempts || 0)) : Number(current.attempts || 0),
    patch.batchId !== undefined ? String(patch.batchId || '') : String(current.batch_id || ''),
    patch.errorCode !== undefined ? String(patch.errorCode || '') : String(current.error_code || ''),
    patch.lastError !== undefined ? String(patch.lastError || '') : String(current.last_error || ''),
    ts,
    patch.finishedAt !== undefined ? String(patch.finishedAt || '') : String(current.finished_at || ''),
    id,
    teamId,
    ...(allowedStatuses || [])
  );

  const updated = db
    .prepare('SELECT * FROM deploy_auto_sync_runs WHERE id = ? AND team_id = ?')
    .get(id, teamId);
  return mapAutoSyncRunRow(updated);
}

/**
 * 批量读取多条编排链路每个目标阶段最近一次自动同步运行记录（供 hydratePipelines 复用）。
 * @param {import('node:sqlite').DatabaseSync} db - 数据库实例
 * @param {number[]} pipelineIds - 编排链路 ID 列表
 * @param {string} teamId - 团队 ID
 * @returns {Map<number, Object>} Map<toStageId, mappedRun>
 */
export function queryLatestAutoSyncRunsByPipelinesSync(db, pipelineIds, teamId) {
  const result = new Map();
  const ids = Array.from(new Set((pipelineIds || []).map(normalizeOptionalId).filter(Boolean)));
  if (!ids.length) return result;
  const placeholders = ids.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT *
       FROM (
         SELECT r.*,
                ROW_NUMBER() OVER (PARTITION BY r.to_stage_id ORDER BY r.created_at DESC, r.id DESC) AS rn
         FROM deploy_auto_sync_runs r
         WHERE r.team_id = ? AND r.pipeline_id IN (${placeholders})
       )
       WHERE rn = 1`
    )
    .all(teamId, ...ids);
  for (const row of rows) {
    const mapped = mapAutoSyncRunRow(row);
    if (mapped) result.set(mapped.toStageId, mapped);
  }
  return result;
}

/**
 * 获取指定编排链路中每个下游阶段最近一次自动同步运行记录（按团队隔离）。
 * @param {number} pipelineId - 编排链路 ID
 * @returns {Promise<Map<number, Object>>} Map<toStageId, mappedRun>
 */
export async function getLatestAutoSyncRunsByStage(pipelineId) {
  const pid = normalizeOptionalId(pipelineId);
  if (!pid) return new Map();
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  return queryLatestAutoSyncRunsByPipelinesSync(db, [pid], teamId);
}

/**
 * 列出指定编排链路（或阶段）的自动同步运行记录（按创建时间倒序，团队隔离）。
 * @param {number} pipelineId - 编排链路 ID
 * @param {{ toStageId?: number, limit?: number }} [options={}] - 过滤选项
 * @returns {Promise<Array<Object>>} 运行记录列表
 */
export async function listAutoSyncRuns(pipelineId, options = {}) {
  const pid = normalizeOptionalId(pipelineId);
  if (!pid) return [];
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const toStageId = normalizeOptionalId(options.toStageId);
  const limit = Math.min(Math.max(1, Number(options.limit || 50)), 200);
  const rows = toStageId
    ? db
        .prepare(
          `SELECT * FROM deploy_auto_sync_runs
           WHERE team_id = ? AND pipeline_id = ? AND to_stage_id = ?
           ORDER BY created_at DESC, id DESC LIMIT ?`
        )
        .all(teamId, pid, toStageId, limit)
    : db
        .prepare(
          `SELECT * FROM deploy_auto_sync_runs
           WHERE team_id = ? AND pipeline_id = ?
           ORDER BY created_at DESC, id DESC LIMIT ?`
        )
        .all(teamId, pid, limit);
  return rows.map(mapAutoSyncRunRow).filter(Boolean);
}

/**
 * 将所有非终态（pending / running / retry_wait）的自动同步运行标记为 interrupted（error_code=service_restarted）。
 * 默认按当前请求 team_id 隔离；传入 allTeams=true 时用于服务启动全局收口。
 * @param {{ allTeams?: boolean }} [options={}] - 选项
 * @returns {Promise<number>} 更新行数
 */
export async function markInterruptedAutoSyncRuns(options = {}) {
  const db = await getDeployDb();
  const ts = now();
  if (options.allTeams) {
    const res = db
      .prepare(
        `UPDATE deploy_auto_sync_runs
         SET status = 'interrupted',
             error_code = 'service_restarted',
             last_error = CASE WHEN last_error <> '' THEN last_error ELSE '雨燕服务重启，自动同步任务已中断' END,
             updated_at = ?,
             finished_at = ?
         WHERE status IN ('pending', 'running', 'retry_wait')`
      )
      .run(ts, ts);
    return Number(res.changes || 0);
  }
  const teamId = getRequestTeamId();
  const res = db
    .prepare(
      `UPDATE deploy_auto_sync_runs
       SET status = 'interrupted',
           error_code = 'service_restarted',
           last_error = CASE WHEN last_error <> '' THEN last_error ELSE '雨燕服务重启，自动同步任务已中断' END,
           updated_at = ?,
           finished_at = ?
       WHERE team_id = ? AND status IN ('pending', 'running', 'retry_wait')`
    )
    .run(ts, ts, teamId);
  return Number(res.changes || 0);
}
