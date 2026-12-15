/**
 * 自动同步执行记录（deploy_auto_sync_runs）持久化存储。
 * @description 提供幂等插入、原子认领、旧 pending 取代、启动对账重认领、对账租约与阶段/应用最近运行查询，全部按 team_id 隔离。
 */

import { randomUUID } from 'node:crypto';
import { getDeployDb } from './deploy-store.mjs';
import { DEPLOY_LEASE_TTL_MS } from './deploy-lease-heartbeat.mjs';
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

/** 自动同步触发来源类型常量（空串为常规触发，reconcile 为服务重启后自动对账补同步） */
export const AUTO_SYNC_TRIGGER_KINDS = Object.freeze({
  normal: '',
  reconcile: 'reconcile',
});

/** 可由重启对账或存活进程内存任务恢复的 interrupted 错误码集合 */
export const RECLAIMABLE_INTERRUPTED_ERROR_CODES = Object.freeze([
  '',
  'service_restarted',
  'target_locked_timeout',
]);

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
 * 规范化自动同步触发来源类型（仅允许 '' 或 'reconcile'）。
 * @param {unknown} value - 原始值
 * @returns {''|'reconcile'} 规范化结果
 */
export function normalizeAutoSyncTriggerKind(value) {
  return String(value || '').trim() === AUTO_SYNC_TRIGGER_KINDS.reconcile
    ? AUTO_SYNC_TRIGGER_KINDS.reconcile
    : AUTO_SYNC_TRIGGER_KINDS.normal;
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
    triggerKind: normalizeAutoSyncTriggerKind(row.trigger_kind),
    priorStatus: String(row.prior_status || ''),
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
 * 转换为对外暴露在 stage.autoSyncLastRun 与矩阵行 row.autoSyncLastRun 上的精简摘要。
 * @param {Object|null} run - 运行记录（映射后对象或数据库行）
 * @returns {{
 *   status: string,
 *   triggerKind: string,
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
    triggerKind: normalizeAutoSyncTriggerKind(run.triggerKind ?? run.trigger_kind),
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
        status, trigger_kind, prior_status, attempts, batch_id, error_code, last_error, trigger_operator,
        created_at, updated_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      teamId,
      pipelineId,
      toStageId,
      sourceTargetId,
      sourceRecordId,
      normalizeOptionalId(payload.downstreamTargetId),
      String(payload.status || AUTO_SYNC_RUN_STATUSES.pending),
      normalizeAutoSyncTriggerKind(payload.triggerKind),
      String(payload.priorStatus || ''),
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
 * 按唯一业务键查询自动同步运行记录（按团队隔离）。
 * @param {{ pipelineId: number, toStageId: number, sourceTargetId: number, sourceRecordId: number }} key - 业务键
 * @returns {Promise<Object|null>} 运行记录对象
 */
export async function getAutoSyncRunByKey({ pipelineId, toStageId, sourceTargetId, sourceRecordId } = {}) {
  const pid = normalizeOptionalId(pipelineId);
  const sid = normalizeOptionalId(toStageId);
  const tid = normalizeOptionalId(sourceTargetId);
  const rid = normalizeOptionalId(sourceRecordId);
  if (!pid || !sid || !tid || !rid) return null;
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const row = db
    .prepare(
      `SELECT * FROM deploy_auto_sync_runs
       WHERE team_id = ? AND pipeline_id = ? AND to_stage_id = ? AND source_target_id = ? AND source_record_id = ?`
    )
    .get(teamId, pid, sid, tid, rid);
  return mapAutoSyncRunRow(row);
}

/**
 * 条件更新自动同步运行记录（按团队隔离），返回是否命中并实际修改。
 * @param {number} runId - 运行记录 ID
 * @param {Object} [patch={}] - 更新字段（支持 onlyIfStatuses 条件守护）
 * @returns {Promise<{ updated: boolean, run: Object|null }>} 更新结果
 */
export async function updateAutoSyncRunConditionally(runId, patch = {}) {
  const id = normalizeOptionalId(runId);
  if (!id) return { updated: false, run: null };
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const current = db
    .prepare('SELECT * FROM deploy_auto_sync_runs WHERE id = ? AND team_id = ?')
    .get(id, teamId);
  if (!current) return { updated: false, run: null };

  const allowedStatuses = Array.isArray(patch.onlyIfStatuses) && patch.onlyIfStatuses.length
    ? patch.onlyIfStatuses.map((s) => String(s))
    : null;
  if (allowedStatuses && !allowedStatuses.includes(String(current.status))) {
    return { updated: false, run: mapAutoSyncRunRow(current) };
  }

  const ts = now();
  const statusGuard = allowedStatuses
    ? ` AND status IN (${allowedStatuses.map(() => '?').join(',')})`
    : '';
  const res = db
    .prepare(
      `UPDATE deploy_auto_sync_runs
       SET downstream_target_id = ?,
           status = ?,
           trigger_kind = ?,
           prior_status = ?,
           attempts = ?,
           batch_id = ?,
           error_code = ?,
           last_error = ?,
           trigger_operator = ?,
           updated_at = ?,
           finished_at = ?
       WHERE id = ? AND team_id = ?${statusGuard}`
    )
    .run(
      patch.downstreamTargetId !== undefined
        ? normalizeOptionalId(patch.downstreamTargetId)
        : normalizeOptionalId(current.downstream_target_id),
      patch.status !== undefined ? String(patch.status) : String(current.status),
      patch.triggerKind !== undefined
        ? normalizeAutoSyncTriggerKind(patch.triggerKind)
        : normalizeAutoSyncTriggerKind(current.trigger_kind),
      patch.priorStatus !== undefined ? String(patch.priorStatus || '') : String(current.prior_status || ''),
      patch.attempts !== undefined ? Math.max(0, Number(patch.attempts || 0)) : Number(current.attempts || 0),
      patch.batchId !== undefined ? String(patch.batchId || '') : String(current.batch_id || ''),
      patch.errorCode !== undefined ? String(patch.errorCode || '') : String(current.error_code || ''),
      patch.lastError !== undefined ? String(patch.lastError || '') : String(current.last_error || ''),
      patch.triggerOperator !== undefined ? String(patch.triggerOperator || '') : String(current.trigger_operator || ''),
      ts,
      patch.finishedAt !== undefined ? String(patch.finishedAt || '') : String(current.finished_at || ''),
      id,
      teamId,
      ...(allowedStatuses || [])
    );

  const updated = db
    .prepare('SELECT * FROM deploy_auto_sync_runs WHERE id = ? AND team_id = ?')
    .get(id, teamId);
  return {
    updated: Number(res.changes || 0) > 0,
    run: mapAutoSyncRunRow(updated),
  };
}

/**
 * 更新自动同步运行记录（按团队隔离）。
 * @param {number} runId - 运行记录 ID
 * @param {Object} [patch={}] - 更新字段
 * @returns {Promise<Object|null>} 更新后的运行记录
 */
export async function updateAutoSyncRun(runId, patch = {}) {
  const { run } = await updateAutoSyncRunConditionally(runId, patch);
  return run;
}

/**
 * 原子认领一条 pending 状态的自动同步运行记录（pending → running），防止并发重复执行。
 * @param {number} runId - 运行记录 ID
 * @param {{ downstreamTargetId?: number|null, triggerOperator?: string }} [options={}] - 认领更新字段
 * @returns {Promise<{ claimed: boolean, run: Object|null }>} 是否认领成功及最新记录
 */
export async function claimPendingAutoSyncRun(runId, options = {}) {
  const id = normalizeOptionalId(runId);
  if (!id) return { claimed: false, run: null };
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const ts = now();
  const hasDownstream = options.downstreamTargetId !== undefined;
  const hasOperator = options.triggerOperator !== undefined;
  const res = db
    .prepare(
      `UPDATE deploy_auto_sync_runs
       SET status = 'running',
           downstream_target_id = CASE WHEN ? THEN ? ELSE downstream_target_id END,
           trigger_operator = CASE WHEN ? THEN ? ELSE trigger_operator END,
           updated_at = ?
       WHERE id = ? AND team_id = ? AND status = 'pending'`
    )
    .run(
      hasDownstream ? 1 : 0,
      hasDownstream ? normalizeOptionalId(options.downstreamTargetId) : null,
      hasOperator ? 1 : 0,
      hasOperator ? String(options.triggerOperator || '') : '',
      ts,
      id,
      teamId
    );
  const row = db
    .prepare('SELECT * FROM deploy_auto_sync_runs WHERE id = ? AND team_id = ?')
    .get(id, teamId);
  return {
    claimed: Number(res.changes || 0) > 0,
    run: mapAutoSyncRunRow(row),
  };
}

/**
 * 原子认领一条 retry_wait 状态的自动同步运行记录（retry_wait → running）。
 * @param {number} runId - 运行记录 ID
 * @returns {Promise<{ claimed: boolean, run: Object|null }>} 是否认领成功
 */
export async function claimRetryWaitAutoSyncRun(runId) {
  const id = normalizeOptionalId(runId);
  if (!id) return { claimed: false, run: null };
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const ts = now();
  const res = db
    .prepare(
      `UPDATE deploy_auto_sync_runs
       SET status = 'running',
           updated_at = ?
       WHERE id = ? AND team_id = ? AND status = 'retry_wait'`
    )
    .run(ts, id, teamId);
  const row = db
    .prepare('SELECT * FROM deploy_auto_sync_runs WHERE id = ? AND team_id = ?')
    .get(id, teamId);
  return {
    claimed: Number(res.changes || 0) > 0,
    run: mapAutoSyncRunRow(row),
  };
}

/**
 * 存活进程内存任务恢复路径：当去抖/pendingRecheck 对应的记录被其他进程启动收口为可恢复的 interrupted 时，
 * 原子条件更新恢复回 pending，保留原始 trigger_kind（不改写为 reconcile）。
 * @param {number} runId - 运行记录 ID
 * @returns {Promise<{ reclaimed: boolean, run: Object|null }>} 是否恢复成功及最新记录
 */
export async function reclaimInterruptedAutoSyncRunToPending(runId) {
  const id = normalizeOptionalId(runId);
  if (!id) return { reclaimed: false, run: null };
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const ts = now();
  const res = db
    .prepare(
      `UPDATE deploy_auto_sync_runs
       SET status = 'pending',
           prior_status = '',
           error_code = '',
           last_error = '',
           finished_at = '',
           updated_at = ?
       WHERE id = ? AND team_id = ?
         AND status = 'interrupted'
         AND error_code IN ('service_restarted', 'target_locked_timeout', '')`
    )
    .run(ts, id, teamId);
  const row = db
    .prepare('SELECT * FROM deploy_auto_sync_runs WHERE id = ? AND team_id = ?')
    .get(id, teamId);
  return {
    reclaimed: Number(res.changes || 0) > 0,
    run: mapAutoSyncRunRow(row),
  };
}

/**
 * 存活进程重试恢复路径：当 retry_wait 记录被其他进程启动收口为可恢复的 interrupted 时，
 * 原子条件更新为 running（interrupted → running），保留原始 trigger_kind 与重试上下文，防止并发双发。
 * @param {number} runId - 运行记录 ID
 * @returns {Promise<{ claimed: boolean, run: Object|null }>} 是否认领成功及最新记录
 */
export async function claimInterruptedAutoSyncRunForRetry(runId) {
  const id = normalizeOptionalId(runId);
  if (!id) return { claimed: false, run: null };
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const ts = now();
  const res = db
    .prepare(
      `UPDATE deploy_auto_sync_runs
       SET status = 'running',
           prior_status = '',
           error_code = '',
           last_error = '',
           finished_at = '',
           updated_at = ?
       WHERE id = ? AND team_id = ?
         AND status = 'interrupted'
         AND error_code IN ('service_restarted', 'target_locked_timeout', '')`
    )
    .run(ts, id, teamId);
  const row = db
    .prepare('SELECT * FROM deploy_auto_sync_runs WHERE id = ? AND team_id = ?')
    .get(id, teamId);
  return {
    claimed: Number(res.changes || 0) > 0,
    run: mapAutoSyncRunRow(row),
  };
}

/**
 * 仅限启动对账路径：将同键 interrupted(service_restarted) 或 superseded 记录原子重新认领为 pending，
 * 并标记 trigger_kind='reconcile'，避免多实例并发重复执行。
 * @param {number} runId - 运行记录 ID
 * @param {{ allowedStatuses?: string[], requireServiceRestarted?: boolean, triggerOperator?: string }} [options={}] - 条件选项
 * @returns {Promise<{ reclaimed: boolean, run: Object|null }>} 是否成功重新认领
 */
export async function reclaimAutoSyncRunForReconcile(runId, options = {}) {
  const id = normalizeOptionalId(runId);
  if (!id) return { reclaimed: false, run: null };
  const allowedStatuses = Array.isArray(options.allowedStatuses) && options.allowedStatuses.length
    ? options.allowedStatuses.map((s) => String(s))
    : [AUTO_SYNC_RUN_STATUSES.interrupted];
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const ts = now();
  const placeholders = allowedStatuses.map(() => '?').join(',');
  const errorGuard = options.requireServiceRestarted
    ? " AND (status <> 'interrupted' OR error_code IN ('service_restarted', 'target_locked_timeout', ''))"
    : '';
  const hasOperator = options.triggerOperator !== undefined;
  const res = db
    .prepare(
      `UPDATE deploy_auto_sync_runs
       SET status = 'pending',
           trigger_kind = 'reconcile',
           attempts = 0,
           batch_id = '',
           error_code = '',
           last_error = '',
           finished_at = '',
           trigger_operator = CASE WHEN ? THEN ? ELSE trigger_operator END,
           updated_at = ?
       WHERE id = ? AND team_id = ? AND status IN (${placeholders})${errorGuard}`
    )
    .run(
      hasOperator ? 1 : 0,
      hasOperator ? String(options.triggerOperator || '') : '',
      ts,
      id,
      teamId,
      ...allowedStatuses
    );
  const row = db
    .prepare('SELECT * FROM deploy_auto_sync_runs WHERE id = ? AND team_id = ?')
    .get(id, teamId);
  return {
    reclaimed: Number(res.changes || 0) > 0,
    run: mapAutoSyncRunRow(row),
  };
}

/**
 * 将同一 (pipeline_id, to_stage_id, source_target_id) 下其他（或更旧）源记录且仍处于 pending 的行原子标记为 superseded。
 * @param {{ pipelineId: number, toStageId: number, sourceTargetId: number, beforeSourceRecordId?: number, keepSourceRecordId?: number, reason?: string, finishedAt?: string }} params - 参数
 * @returns {Promise<{ count: number, supersededRunIds: number[] }>} 被取代的行数与 ID 列表
 */
export async function supersedeOlderPendingAutoSyncRuns({
  pipelineId,
  toStageId,
  sourceTargetId,
  beforeSourceRecordId,
  keepSourceRecordId,
  reason = '已有更新源版本发布，旧版本待执行任务已取代',
  finishedAt = '',
} = {}) {
  const pid = normalizeOptionalId(pipelineId);
  const sid = normalizeOptionalId(toStageId);
  const tid = normalizeOptionalId(sourceTargetId);
  const keepId = normalizeOptionalId(keepSourceRecordId);
  const beforeId = normalizeOptionalId(beforeSourceRecordId);
  if (!pid || !sid || !tid || (!keepId && !beforeId)) return { count: 0, supersededRunIds: [] };

  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const ts = now();
  const fin = String(finishedAt || ts);
  const comparator = keepId ? 'source_record_id <> ?' : 'source_record_id < ?';
  const targetRecordId = keepId || beforeId;

  db.exec('BEGIN IMMEDIATE');
  try {
    const candidates = db
      .prepare(
        `SELECT id FROM deploy_auto_sync_runs
         WHERE team_id = ? AND pipeline_id = ? AND to_stage_id = ? AND source_target_id = ?
           AND ${comparator} AND status = 'pending'`
      )
      .all(teamId, pid, sid, tid, targetRecordId);
    if (!candidates.length) {
      db.exec('COMMIT');
      return { count: 0, supersededRunIds: [] };
    }
    const supersededRunIds = candidates.map((row) => Number(row.id));
    const placeholders = supersededRunIds.map(() => '?').join(',');
    const res = db
      .prepare(
        `UPDATE deploy_auto_sync_runs
         SET status = 'superseded',
             error_code = 'SOURCE_VERSION_CHANGED',
             last_error = ?,
             updated_at = ?,
             finished_at = ?
         WHERE id IN (${placeholders}) AND team_id = ? AND status = 'pending'`
      )
      .run(String(reason || ''), ts, fin, ...supersededRunIds, teamId);
    db.exec('COMMIT');
    return {
      count: Number(res.changes || 0),
      supersededRunIds,
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * 将同一 (pipeline_id, to_stage_id, source_target_id) 下所有仍处于 pending 的行原子收敛至指定终态（防止乱序入队残留 pending）。
 * @param {{ pipelineId: number, toStageId: number, sourceTargetId: number, status: string, errorCode?: string, lastError?: string, finishedAt?: string }} params - 参数
 * @returns {Promise<{ count: number, finalizedRunIds: number[] }>} 收敛结果
 */
export async function finalizePendingRunsForChainTarget({
  pipelineId,
  toStageId,
  sourceTargetId,
  status,
  errorCode = '',
  lastError = '',
  finishedAt = '',
} = {}) {
  const pid = normalizeOptionalId(pipelineId);
  const sid = normalizeOptionalId(toStageId);
  const tid = normalizeOptionalId(sourceTargetId);
  if (!pid || !sid || !tid || !status) return { count: 0, finalizedRunIds: [] };

  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const ts = now();
  const fin = String(finishedAt || ts);

  db.exec('BEGIN IMMEDIATE');
  try {
    const candidates = db
      .prepare(
        `SELECT id FROM deploy_auto_sync_runs
         WHERE team_id = ? AND pipeline_id = ? AND to_stage_id = ? AND source_target_id = ?
           AND status = 'pending'`
      )
      .all(teamId, pid, sid, tid);
    if (!candidates.length) {
      db.exec('COMMIT');
      return { count: 0, finalizedRunIds: [] };
    }
    const finalizedRunIds = candidates.map((row) => Number(row.id));
    const placeholders = finalizedRunIds.map(() => '?').join(',');
    const res = db
      .prepare(
        `UPDATE deploy_auto_sync_runs
         SET status = ?,
             error_code = ?,
             last_error = ?,
             updated_at = ?,
             finished_at = ?
         WHERE id IN (${placeholders}) AND team_id = ? AND status = 'pending'`
      )
      .run(String(status), String(errorCode || ''), String(lastError || ''), ts, fin, ...finalizedRunIds, teamId);
    db.exec('COMMIT');
    return {
      count: Number(res.changes || 0),
      finalizedRunIds,
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * 判断同一链路源应用是否存在尚未恢复的 interrupted 自动同步记录（用于对账跳过日志去噪）。
 * @param {{ pipelineId: number, toStageId: number, sourceTargetId: number }} key - 链路目标键
 * @returns {Promise<boolean>} 是否存在 interrupted 行
 */
export async function hasInterruptedAutoSyncRunForChainTarget({ pipelineId, toStageId, sourceTargetId } = {}) {
  const pid = normalizeOptionalId(pipelineId);
  const sid = normalizeOptionalId(toStageId);
  const tid = normalizeOptionalId(sourceTargetId);
  if (!pid || !sid || !tid) return false;
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const row = db
    .prepare(
      `SELECT 1 FROM deploy_auto_sync_runs
       WHERE team_id = ? AND pipeline_id = ? AND to_stage_id = ? AND source_target_id = ?
         AND status = 'interrupted'
       LIMIT 1`
    )
    .get(teamId, pid, sid, tid);
  return Boolean(row);
}

/**
 * 批量读取多条编排链路每个目标阶段最近一次自动同步运行记录（供 hydratePipelines 复用）。
 * 排序口径与单应用最近记录保持统一：created_at DESC, id DESC。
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
 * 批量读取单条编排流转边下每个源应用（source_target_id）最近一次自动同步运行记录（供 buildPipelineMatrix 复用）。
 * @param {import('node:sqlite').DatabaseSync} db - 数据库实例
 * @param {number} pipelineId - 编排链路 ID
 * @param {number} toStageId - 下游阶段 ID
 * @param {string} teamId - 团队 ID
 * @returns {Map<number, Object>} Map<sourceTargetId, mappedRun>
 */
export function queryLatestAutoSyncRunsBySourceTargetSync(db, pipelineId, toStageId, teamId) {
  const result = new Map();
  const pid = normalizeOptionalId(pipelineId);
  const sid = normalizeOptionalId(toStageId);
  if (!pid || !sid) return result;
  const rows = db
    .prepare(
      `SELECT *
       FROM (
         SELECT r.*,
                ROW_NUMBER() OVER (PARTITION BY r.source_target_id ORDER BY r.created_at DESC, r.id DESC) AS rn
         FROM deploy_auto_sync_runs r
         WHERE r.team_id = ? AND r.pipeline_id = ? AND r.to_stage_id = ?
       )
       WHERE rn = 1`
    )
    .all(teamId, pid, sid);
  for (const row of rows) {
    const mapped = mapAutoSyncRunRow(row);
    if (mapped) result.set(mapped.sourceTargetId, mapped);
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
 * 将所有非终态（pending / running / retry_wait）的自动同步运行标记为 interrupted（error_code=service_restarted），
 * 同时保留原状态到 prior_status。默认按当前请求 team_id 隔离；传入 allTeams=true 时用于服务启动全局收口。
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
         SET prior_status = status,
             status = 'interrupted',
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
       SET prior_status = status,
           status = 'interrupted',
           error_code = 'service_restarted',
           last_error = CASE WHEN last_error <> '' THEN last_error ELSE '雨燕服务重启，自动同步任务已中断' END,
           updated_at = ?,
           finished_at = ?
       WHERE team_id = ? AND status IN ('pending', 'running', 'retry_wait')`
    )
    .run(ts, ts, teamId);
  return Number(res.changes || 0);
}

/**
 * 查询存在启用编排链路的全部 team_id（供启动对账跨工作区安全扫描）。
 * @returns {Promise<string[]>} 去重后的 team_id 列表
 */
export async function listEnabledPipelineTeamIds() {
  const db = await getDeployDb();
  const rows = db
    .prepare('SELECT DISTINCT team_id FROM deploy_pipelines WHERE enabled = 1 ORDER BY team_id ASC')
    .all();
  return rows.map((row) => String(row.team_id || '')).filter(Boolean);
}

/**
 * 获取跨进程启动对账租约（确保多实例同时启动时同一时刻仅一个进程执行对账扫描）。
 * 未拿到租约时同时返回当前持有者的 expiresAt，便于调用方安排到期后延迟重试。
 * @param {{ lockKey?: string, ttlMs?: number, nowMs?: number }} [options={}] - 租约参数
 * @returns {Promise<{ acquired: boolean, expiresAt: string, release: () => void }>} 获取结果、到期时间与释放句柄
 */
export async function acquireAutoSyncReconcileLease({
  lockKey = 'global',
  ttlMs = 60_000,
  nowMs = Date.now(),
} = {}) {
  const db = await getDeployDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS deploy_auto_sync_reconcile_leases (
      lock_key TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  const key = String(lockKey || 'global');
  const ownerId = randomUUID();
  const startMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const createdAt = new Date(startMs).toISOString();
  const expiresAt = new Date(startMs + Math.max(5_000, Number(ttlMs || 60_000))).toISOString();
  const res = db
    .prepare(
      `INSERT INTO deploy_auto_sync_reconcile_leases (lock_key, owner_id, expires_at, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(lock_key) DO UPDATE SET
         owner_id = excluded.owner_id,
         expires_at = excluded.expires_at,
         created_at = excluded.created_at
       WHERE deploy_auto_sync_reconcile_leases.expires_at <= excluded.created_at`
    )
    .run(key, ownerId, expiresAt, createdAt);

  const acquired = Number(res.changes || 0) > 0;
  let currentExpiresAt = expiresAt;
  if (!acquired) {
    const holder = db
      .prepare('SELECT expires_at FROM deploy_auto_sync_reconcile_leases WHERE lock_key = ?')
      .get(key);
    currentExpiresAt = String(holder?.expires_at || '');
  }
  let released = false;
  const release = () => {
    if (!acquired || released) return;
    released = true;
    try {
      db.prepare('DELETE FROM deploy_auto_sync_reconcile_leases WHERE lock_key = ? AND owner_id = ?')
        .run(key, ownerId);
    } catch {
      // 忽略关闭过程中的释放异常
    }
  };
  return { acquired, expiresAt: currentExpiresAt, release };
}

/**
 * 探测下游部署目标是否存在跨进程活跃执行（central_target_locks 未过期租约，或 deploy_tasks 中 queued/running 且心跳新鲜的任务）。
 * 兼容非中央模式（central_target_locks 表可能不存在）。
 * @param {number} targetId - 下游部署目标 ID
 * @param {{ nowMs?: number, staleTaskWindowMs?: number }} [options={}] - 探测时间参数
 * @returns {Promise<{ active: boolean, reason: ''|'target_lease'|'active_deploy_task', expiresAt: string }>} 活跃状态与预计结束时间
 */
export async function inspectDownstreamTargetActivity(
  targetId,
  { nowMs = Date.now(), staleTaskWindowMs = DEPLOY_LEASE_TTL_MS } = {}
) {
  const tid = normalizeOptionalId(targetId);
  if (!tid) return { active: false, reason: '', expiresAt: '' };
  const db = await getDeployDb();
  const currentMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const currentIso = new Date(currentMs).toISOString();

  const hasLocksTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'central_target_locks'")
    .get();
  if (hasLocksTable) {
    const leaseRow = db
      .prepare('SELECT expires_at FROM central_target_locks WHERE target_id = ? AND expires_at > ? LIMIT 1')
      .get(tid, currentIso);
    if (leaseRow) {
      return {
        active: true,
        reason: 'target_lease',
        expiresAt: String(leaseRow.expires_at || ''),
      };
    }
  }

  const hasTasksTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deploy_tasks'")
    .get();
  if (hasTasksTable) {
    const windowMs = Math.max(10_000, Number(staleTaskWindowMs || DEPLOY_LEASE_TTL_MS));
    const freshCutoffIso = new Date(currentMs - windowMs).toISOString();
    const taskRow = db
      .prepare(
        `SELECT heartbeat_at FROM deploy_tasks
         WHERE target_id = ? AND status IN ('queued', 'running') AND heartbeat_at > ?
         ORDER BY heartbeat_at DESC LIMIT 1`
      )
      .get(tid, freshCutoffIso);
    if (taskRow) {
      const hbMs = Date.parse(String(taskRow.heartbeat_at || ''));
      const estimatedExpiresAt = Number.isFinite(hbMs)
        ? new Date(hbMs + windowMs).toISOString()
        : new Date(currentMs + windowMs).toISOString();
      return {
        active: true,
        reason: 'active_deploy_task',
        expiresAt: estimatedExpiresAt,
      };
    }
  }

  return { active: false, reason: '', expiresAt: '' };
}

/**
 * 检查指定下游部署目标在 central_target_locks 中是否存在未过期的跨进程租约。
 * @param {number} targetId - 下游部署目标 ID
 * @param {string} [nowIsoStr] - 当前 ISO 时间戳
 * @returns {Promise<boolean>} 是否持有未过期租约
 */
export async function hasActiveDownstreamTargetLease(targetId, nowIsoStr = now()) {
  const tid = normalizeOptionalId(targetId);
  if (!tid) return false;
  const db = await getDeployDb();
  const hasTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'central_target_locks'")
    .get();
  if (!hasTable) return false;
  const row = db
    .prepare('SELECT 1 FROM central_target_locks WHERE target_id = ? AND expires_at > ? LIMIT 1')
    .get(tid, String(nowIsoStr || now()));
  return Boolean(row);
}
