/**
 * 独立服务器部署数据存储服务
 * @description 基于 Node 内置 SQLite 保存服务器、部署目标和发布记录
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execSync } from 'node:child_process';
import { DEPLOY_DATA_DIR, DEPLOY_DB_PATH, DEPLOY_LOG_DIR, DEPLOY_RECORD_KEEP_PER_PROJECT, DEPLOY_SECRET_KEY, SQLITE_JOURNAL_MODE } from '../config/constants.mjs';
import { enqueueCommitMetaHydration, hasChineseText, resolveGitlabToken } from './commit-meta-service.mjs';
import { normalizeBackendConfig, normalizeBackendServiceName, normalizeHealthCheckPath, parseJavaMajorVersion, validateBackendDeployRoot } from './backend-domain.mjs';
import { getRequestContext, getRequestTeamId, SHARED_DEPLOY_WORKSPACE_ID } from './request-context.mjs';
import { isSshConnectionError, normalizeHostKeyFingerprint, SSH_CONNECTION_STATUS_CODES } from './ssh-errors.mjs';
import { setSshConnectionHooks } from './ssh-service.mjs';
import { getDeployLeaseSignal } from './deploy-lease-heartbeat.mjs';
import {
  classifyDeployRootPathRelation,
  evaluateDeployRootOverlap,
  getDeployRootConflictPriority,
  normalizeApplicationKind,
  normalizeDeployRootPath,
  resolveEffectiveTargetIdentity,
} from './deploy-cleanup-policy.mjs';
import { backupPathBelongsToDeployRoot, normalizeHashedAssetDirsInput } from './deploy-state-layout.mjs';
import { parseErrorSummary, serializeErrorSummary, summarizeFailedRecordLogs } from './deploy-error-summary.mjs';

/** 兼容旧调用方：提交元信息查询已迁移到独立服务（带超时、缓存与并发合并） */
export { fetchGitlabCommitMeta } from './commit-meta-service.mjs';

let dbInstance = null;

/** 服务重启后写入遗留发布记录的说明日志 */
const DEPLOY_INTERRUPTED_LOG_MESSAGE = '雨燕服务重启，上一次发布任务未正常结束，已自动标记为停止';
/** 发布记录的生效分界状态（deploy_records.release_state）。 */
export const RECORD_RELEASE_STATES = Object.freeze({
  /** Nginx reload（或无需 reload 时上传）已成功，线上已是本次版本 */
  effective: 'effective',
  /** 已生效但成功状态未能由任务本身落库，由接管 / 中断恢复补记为成功 */
  reconciled: 'reconciled',
  /** reload 执行期间租约丢失，reload 是否生效未知，需要人工确认线上版本 */
  reloadUnknown: 'reload_unknown',
});
const DEPLOY_RECONCILED_LOG_MESSAGE = '本次操作在 Nginx reload 成功后已生效，但成功状态未能由任务本身落库；已按「已生效」补记为成功，请核对线上版本与收尾日志';

/** 服务重启后写入遗留中央任务的错误信息 */
const CENTRAL_DEPLOY_INTERRUPTED_ERROR = JSON.stringify({
  code: 'service_restarted',
  message: '雨燕服务重启，中央部署任务已中断，请重新发布',
  retryable: true,
});

/** 需要并入共享中央部署工作区的业务表，不包含设备 JDK 和 OpenAPI 缓存。 */
const SHARED_DEPLOY_WORKSPACE_TABLES = [
  'deploy_servers',
  'nginx_runtimes',
  'nginx_instances',
  'deploy_targets',
  'deploy_records',
  'backend_target_configs',
  'server_java_runtimes',
  'deploy_environments',
  'backend_releases',
  'deploy_tasks',
  'nginx_config_snapshots',
  'deploy_pipelines',
  'deploy_pipeline_stages',
  'deploy_pipeline_overrides',
  'deploy_promotion_batches',
  'deploy_auto_sync_runs',
];

/**
 * 生成当前 ISO 时间
 * @returns {string} ISO 时间字符串
 */
function now() {
  return new Date().toISOString();
}

/**
 * 获取加密密钥
 * @returns {Buffer} AES-256-GCM 密钥
 */
function getCipherKey() {
  return crypto.createHash('sha256').update(String(DEPLOY_SECRET_KEY)).digest();
}

/**
 * 加密部署凭据
 * @param {Object} credential - 凭据信息
 * @returns {string} 加密后的 JSON 字符串
 */
function encryptCredential(credential, teamId = getRequestTeamId()) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getCipherKey(), iv);
  cipher.setAAD(Buffer.from(`yuyan-team:${teamId}`, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(credential), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    schemaVersion: 2,
    teamId,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  });
}

/**
 * 解密部署凭据
 * @param {string} raw - 加密后的 JSON 字符串
 * @returns {Object} 凭据信息
 */
function decryptCredential(raw, expectedTeamId = getRequestTeamId()) {
  try {
    if (!raw) return {};
    const payload = JSON.parse(raw);
    const decipher = crypto.createDecipheriv('aes-256-gcm', getCipherKey(), Buffer.from(payload.iv, 'base64'));
    if (payload.schemaVersion >= 2) {
      if (payload.teamId !== expectedTeamId) throw new Error('凭据不属于当前账号');
      decipher.setAAD(Buffer.from(`yuyan-team:${expectedTeamId}`, 'utf8'));
    }
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    const decrypted = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]);
    return JSON.parse(decrypted.toString('utf8'));
  } catch {
    throw new Error('服务器凭据解密失败：当前 DEPLOY_SECRET_KEY 与保存该服务器时使用的值不一致。请使用原来的 DEPLOY_SECRET_KEY 启动服务，或删除该服务器后重新新增。');
  }
}

/**
 * 解析 JSON 字段
 * @param {string} value - JSON 字符串
 * @param {*} fallback - 解析失败兜底值
 * @returns {*} 解析后的值
 */
function parseJson(value, fallback) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

/** 默认 Nginx 运行时根目录 */
export const DEFAULT_NGINX_RUNTIME_BASE_ROOT = '/opt/yuyan';

/** Nginx 实例类型 */
const NGINX_INSTANCE_TYPES = new Set(['external', 'managed']);

/** 默认外部 Nginx 实例名称 */
const DEFAULT_EXTERNAL_NGINX_INSTANCE_NAME = '系统 Nginx';

/** 默认托管 Nginx 实例名称 */
const DEFAULT_MANAGED_NGINX_INSTANCE_NAME = 'yuyan托管';

/**
 * 标准化远程绝对目录。
 * @param {string} value - 原始目录
 * @param {string} fallback - 兜底目录
 * @returns {string} 标准目录
 */
function normalizeRemoteRoot(value, fallback) {
  const normalized = path.posix.normalize(String(value || fallback).trim().replace(/\\/g, '/'));
  return normalized === '/' ? '/' : normalized.replace(/\/+$/, '');
}

/**
 * 标准化 Nginx 配置来源路径，用于手动接入兜底查重。
 * @param {string} value - 原始配置路径
 * @returns {string} 可比较路径
 */
function normalizeNginxConfigIdentity(value) {
  const source = String(value || '').trim().replace(/\\/g, '/');
  if (!source) return '';
  return source.startsWith('/') ? path.posix.normalize(source) : source;
}

/**
 * 标准化扫描返回的运行时指纹。
 * @param {string} value - 原始指纹
 * @returns {string} 合法 SHA-256 指纹或空字符串
 */
function normalizeNginxRuntimeFingerprint(value) {
  const fingerprint = String(value || '').trim().toLowerCase();
  return /^[a-f\d]{64}$/.test(fingerprint) ? fingerprint : '';
}

/**
 * 创建已接入运行时冲突错误。
 * @param {Object} row - 已存在实例行
 * @returns {Error} HTTP 409 业务错误
 */
function createNginxRuntimeConflictError(row) {
  const error = new Error(`该 Nginx 运行实例已由“${row.name}”接入`);
  error.status = 409;
  error.code = 'nginx_runtime_already_connected';
  error.details = { existingInstance: { id: Number(row.id), name: row.name } };
  return error;
}

/**
 * 查询服务器内重复的外部 Nginx 运行实例。
 * @param {DatabaseSync} db - 数据库实例
 * @param {number} serverId - 服务器 ID
 * @param {Object} payload - 待保存参数
 * @param {number} excludeId - 排除的实例 ID
 * @returns {Object|null} 冲突实例
 */
function findDuplicateExternalNginxInstance(db, serverId, payload, excludeId = 0) {
  const fingerprint = normalizeNginxRuntimeFingerprint(payload.runtimeFingerprint);
  if (fingerprint) {
    return db.prepare(
      `SELECT id, name FROM nginx_instances
       WHERE server_id = ? AND runtime_fingerprint = ? AND id <> ?
       LIMIT 1`
    ).get(Number(serverId), fingerprint, Number(excludeId)) || null;
  }
  const configIdentity = normalizeNginxConfigIdentity(payload.defaultNginxConfPath);
  if (!configIdentity) return null;
  return db.prepare(
    `SELECT id, name, default_nginx_conf_path FROM nginx_instances
     WHERE server_id = ? AND instance_type = 'external' AND id <> ?`
  ).all(Number(serverId), Number(excludeId))
    .find((row) => normalizeNginxConfigIdentity(row.default_nginx_conf_path) === configIdentity) || null;
}

/**
 * 按根目录派生托管 Nginx 运行时路径。
 * @param {string} baseRoot - 运行时根目录
 * @returns {Object} 派生路径
 */
function deriveNginxRuntimePaths(baseRoot = DEFAULT_NGINX_RUNTIME_BASE_ROOT) {
  const root = normalizeRemoteRoot(baseRoot, DEFAULT_NGINX_RUNTIME_BASE_ROOT);
  const nginxRoot = path.posix.join(root, 'nginx');
  return {
    baseRoot: root,
    nginxRoot,
    htmlRoot: path.posix.join(root, 'html'),
    sitesDir: path.posix.join(nginxRoot, 'conf', 'conf.d'),
    logsDir: path.posix.join(nginxRoot, 'logs'),
    scriptPath: path.posix.join(nginxRoot, 'yuyan-nginx.sh'),
  };
}

/**
 * 获取托管 Nginx 主配置路径。
 * @param {Object} paths - 托管路径集合
 * @returns {string} 主配置路径
 */
function getManagedMainConfPath(paths) {
  return path.posix.join(paths.nginxRoot, 'conf', 'nginx.conf');
}

/**
 * 判断命令是否为系统 Nginx 的通用默认命令。
 * @param {string} command - 命令文本
 * @param {'test'|'reload'} type - 命令类型
 * @returns {boolean} 是否通用默认命令
 */
function isGenericNginxCommand(command, type) {
  const normalized = String(command || '').trim();
  if (!normalized) return true;
  return type === 'reload' ? normalized === 'nginx -s reload' : normalized === 'nginx -t';
}

/**
 * 获取托管 Nginx 实例管理脚本路径。
 * @param {Object} row - 实例数据库行
 * @returns {string} 管理脚本路径
 */
function getManagedInstanceScriptPath(row) {
  const baseRoot = row.base_root || DEFAULT_NGINX_RUNTIME_BASE_ROOT;
  const nginxRoot = row.nginx_root || path.posix.join(baseRoot, 'nginx');
  return row.script_path || path.posix.join(nginxRoot, 'yuyan-nginx.sh');
}

/**
 * 解析实例命令，托管实例的历史裸命令自动切换为管理脚本。
 * @param {Object} row - 实例数据库行
 * @param {'test'|'reload'} type - 命令类型
 * @returns {string} 命令文本
 */
function resolveNginxInstanceCommand(row, type) {
  const field = type === 'reload' ? row.nginx_reload_command : row.nginx_test_command;
  if (row.instance_type === 'managed') {
    if (isGenericNginxCommand(field, type)) return `${getManagedInstanceScriptPath(row)} ${type}`;
    return String(field || '').trim();
  }
  return String(field || (type === 'reload' ? 'nginx -s reload' : 'nginx -t')).trim();
}

/**
 * 读取数据表字段名。
 * @param {DatabaseSync} db - 数据库实例
 * @param {string} tableName - 表名
 * @returns {string[]} 字段名列表
 */
function getTableColumns(db, tableName) {
  return db.prepare(`PRAGMA table_info(${tableName})`).all().map((item) => item.name);
}

/**
 * 判断数据表是否存在。
 * @param {DatabaseSync} db 数据库实例
 * @param {string} tableName 表名
 * @returns {boolean} 是否存在
 */
function hasTable(db, tableName) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName));
}

/**
 * 标准化发布记录 ID。
 * @param {number|string|null|undefined} value - 原始记录 ID
 * @returns {number} 有效记录 ID，无效时返回 0
 */
function normalizeRecordId(value) {
  const id = Number(value || 0);
  return Number.isFinite(id) && id > 0 ? id : 0;
}

/**
 * 根据历史字段推断发布记录操作类型。
 * @param {Object} row - 发布记录数据库行
 * @returns {'deploy'|'promote'|'rollback'|'undoRollback'} 操作类型
 */
function resolveRecordAction(row) {
  const action = String(row?.action || '').trim();
  if (['deploy', 'promote', 'rollback', 'undoRollback'].includes(action)) return action;
  const branch = String(row?.branch || '');
  if (branch.startsWith('undo-rollback-')) return 'undoRollback';
  return branch.startsWith('rollback-') ? 'rollback' : 'deploy';
}

/**
 * 从回滚分支名中提取来源记录 ID。
 * @param {string} branch - 发布记录分支字段
 * @returns {number} 来源记录 ID
 */
function parseRollbackSourceRecordId(branch) {
  const matched = String(branch || '').match(/^(?:undo-)?rollback-(\d+)$/);
  return matched ? normalizeRecordId(matched[1]) : 0;
}

/**
 * 判断发布记录是否需要后台补全提交元信息。
 * @description 已探测过（commit_meta_checked_at 非空）的记录不再重复请求 GitLab，
 * 避免英文名提交人每次查询都触发多次串行搜索。
 * @param {Object} record - 发布记录
 * @returns {boolean} 是否需要补全
 */
function needsCommitMetaHydration(record) {
  if (!record?.commitSha || record.commitMetaCheckedAt) return false;
  const missingMessage = !String(record.commitMessage || '').trim();
  const shouldImproveAuthor = !String(record.commitAuthor || '').trim() || !hasChineseText(record.commitAuthor);
  return missingMessage || shouldImproveAuthor;
}

/**
 * 将后台解析到的提交元信息回写数据库。
 * @description 以数据库最新值为准合并，只补空缺字段；临时失败不写探测时间，退避期过后可再次补全。
 * @param {number} recordId - 发布记录 ID
 * @param {{ message: string, author: string, transient: boolean }} meta - 提交元信息
 * @returns {Promise<void>}
 */
async function persistRecordCommitMeta(recordId, meta) {
  const db = await getDeployDb();
  const row = db.prepare('SELECT commit_message, commit_author FROM deploy_records WHERE id = ?').get(Number(recordId));
  if (!row) return;
  const currentMessage = String(row.commit_message || '').trim();
  const currentAuthor = String(row.commit_author || '').trim();
  const nextMessage = currentMessage || meta?.message || '';
  const nextAuthor = hasChineseText(currentAuthor) ? currentAuthor : meta?.author || currentAuthor;
  const checkedAt = meta?.transient ? null : now();
  db.prepare(
    `UPDATE deploy_records
     SET commit_message = ?, commit_author = ?, commit_meta_checked_at = COALESCE(?, commit_meta_checked_at)
     WHERE id = ?`
  ).run(nextMessage, nextAuthor, checkedAt, Number(recordId));
}

/**
 * 异步补全发布记录缺失的提交元信息，立即返回不阻塞读接口。
 * @description 任务进入进程级限流队列，同一记录不会重复入队，同一提交的并发请求会被合并；
 * 本次响应使用数据库现有值，补全结果在下次查询时可见。
 * @param {Object[]} records - 发布记录列表
 * @param {{ gitlabToken?: string, gitlabHost?: string }} options - 补全选项
 * @returns {number} 入队任务数
 */
function scheduleRecordCommitHydration(records, options = {}) {
  const token = resolveGitlabToken(options.gitlabToken);
  if (!token) return 0;
  const jobs = (Array.isArray(records) ? records : []).filter(needsCommitMetaHydration).map((record) => ({
    key: `record:${record.id}`,
    projectId: record.projectId,
    commitSha: record.commitSha,
    gitlabToken: token,
    gitlabHost: options.gitlabHost || record.repositoryUrl || '',
    onResolved: (meta) => persistRecordCommitMeta(record.id, meta),
  }));
  return enqueueCommitMetaHydration(jobs);
}

/**
 * 补齐旧发布记录的操作类型和版本引用字段。
 * @param {DatabaseSync} db - SQLite 数据库实例
 * @param {Object} options - 迁移选项
 */
function normalizeDeployRecordVersionFields(db, options = {}) {
  const rows = db
    .prepare(
      `SELECT id, target_id, branch, status, backup_path, action, source_record_id, restored_record_id, backup_record_id
       FROM deploy_records
       ORDER BY target_id ASC, started_at ASC, id ASC`
    )
    .all();
  if (!rows.length) return;

  const normalizedById = new Map();
  const currentSuccessByTarget = new Map();
  const updates = [];

  rows.forEach((row) => {
    const id = normalizeRecordId(row.id);
    const targetId = normalizeRecordId(row.target_id);
    let action = resolveRecordAction(row);
    const branch = String(row.branch || '');
    const looksLikeLegacyRollback = options.inferLegacyAction && (branch.startsWith('rollback-') || branch.startsWith('undo-rollback-')) && !normalizeRecordId(row.source_record_id);
    if (looksLikeLegacyRollback) {
      action = branch.startsWith('undo-rollback-') ? 'undoRollback' : 'rollback';
    }
    let sourceRecordId = normalizeRecordId(row.source_record_id);
    let restoredRecordId = normalizeRecordId(row.restored_record_id);
    let backupRecordId = normalizeRecordId(row.backup_record_id);

    if (!sourceRecordId && (action === 'rollback' || action === 'undoRollback')) {
      sourceRecordId = parseRollbackSourceRecordId(row.branch);
    }

    const previousSuccessId = normalizeRecordId(currentSuccessByTarget.get(targetId));
    if (!backupRecordId && row.backup_path) {
      backupRecordId = action === 'rollback' || action === 'undoRollback' ? previousSuccessId || sourceRecordId : previousSuccessId;
    }

    if (!restoredRecordId && row.status === 'success') {
      if (action === 'deploy') {
        restoredRecordId = id;
      } else if (sourceRecordId) {
        const sourceRecord = normalizedById.get(sourceRecordId);
        restoredRecordId = normalizeRecordId(sourceRecord?.backupRecordId);
      }
    }

    if (
      action !== String(row.action || '') ||
      sourceRecordId !== normalizeRecordId(row.source_record_id) ||
      restoredRecordId !== normalizeRecordId(row.restored_record_id) ||
      backupRecordId !== normalizeRecordId(row.backup_record_id)
    ) {
      updates.push({ action, sourceRecordId, restoredRecordId, backupRecordId, id });
    }

    normalizedById.set(id, { action, sourceRecordId, restoredRecordId, backupRecordId });
    if (row.status === 'success') currentSuccessByTarget.set(targetId, id);
  });

  if (!updates.length) return;
  db.exec('BEGIN');
  try {
    const stmt = db.prepare('UPDATE deploy_records SET action = ?, source_record_id = ?, restored_record_id = ?, backup_record_id = ? WHERE id = ?');
    updates.forEach((item) => {
      stmt.run(item.action, item.sourceRecordId || null, item.restoredRecordId || null, item.backupRecordId || null, item.id);
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * 获取每个部署目标当前生效的成功记录 ID。
 * @description 用 ROW_NUMBER 窗口函数批量查询替代逐 target 查询（N+1），排序口径与原实现一致：
 * started_at DESC, id DESC；只按传入的 target_id 过滤（与原实现相同），IN 列表按批分块防御 SQLite 变量上限。
 * @param {DatabaseSync} db - SQLite 数据库实例
 * @param {number[]} targetIds - 部署目标 ID 列表
 * @returns {Map<number, number>} 部署目标 ID 与当前成功记录 ID 映射
 */
export function getCurrentRecordIdsByTarget(db, targetIds) {
  const result = new Map();
  const ids = Array.from(new Set((targetIds || []).map(normalizeRecordId).filter(Boolean)));
  if (!ids.length) return result;

  const BATCH_SIZE = 500;
  let stmt = null;
  let stmtSize = 0;
  for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
    const chunk = ids.slice(offset, offset + BATCH_SIZE);
    if (!stmt || stmtSize !== chunk.length) {
      stmt = db.prepare(
        `SELECT target_id, id
         FROM (
           SELECT target_id, id,
                  ROW_NUMBER() OVER (PARTITION BY target_id ORDER BY started_at DESC, id DESC) AS rn
           FROM deploy_records
           WHERE status = 'success' AND target_id IN (${chunk.map(() => '?').join(',')})
         )
         WHERE rn = 1`
      );
      stmtSize = chunk.length;
    }
    stmt.all(...chunk).forEach((row) => {
      if (row?.id) result.set(Number(row.target_id), Number(row.id));
    });
  }
  return result;
}

/**
 * 批量获取部署目标当前线上成功版本的摘要信息。
 * @param {DatabaseSync} db - SQLite 数据库实例
 * @param {number[]} targetIds - 部署目标 ID 列表
 * @returns {Map<number, {recordId: number, commitSha: string, commitMessage: string, branch: string, action: string, operator: string, finishedAt: string, verifyStatus: string|null}>} 目标当前版本映射
 */
export function getCurrentVersionsByTarget(db, targetIds) {
  const result = new Map();
  const ids = Array.from(new Set((targetIds || []).map(normalizeRecordId).filter(Boolean)));
  if (!ids.length) return result;

  const BATCH_SIZE = 500;
  let stmt = null;
  let stmtSize = 0;
  for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
    const chunk = ids.slice(offset, offset + BATCH_SIZE);
    if (!stmt || stmtSize !== chunk.length) {
      stmt = db.prepare(
        `SELECT *
         FROM (
           SELECT r.*,
                  ROW_NUMBER() OVER (PARTITION BY r.target_id ORDER BY r.started_at DESC, r.id DESC) AS rn
           FROM deploy_records r
           WHERE r.status = 'success' AND r.target_id IN (${chunk.map(() => '?').join(',')})
         )
         WHERE rn = 1`
      );
      stmtSize = chunk.length;
    }
    stmt.all(...chunk).forEach((row) => {
      const mapped = mapRecord(row, { includeLogs: false });
      if (!mapped?.id) return;
      const effective = resolveEffectiveCommitSnapshot(db, mapped);
      result.set(Number(row.target_id), {
        recordId: Number(mapped.id),
        commitSha: effective.commitSha || mapped.commitSha || '',
        commitMessage: mapped.commitMessage || effective.commitMessage || '',
        branch: mapped.branch || '',
        action: mapped.action || 'deploy',
        operator: mapped.operator || '',
        finishedAt: mapped.finishedAt || mapped.startedAt || '',
        releaseState: mapped.releaseState || '',
        verifyStatus: mapped.verifyStatus ?? null,
      });
    });
  }
  return result;
}

/**
 * 获取存在的发布记录 ID 集合。
 * @param {DatabaseSync} db - SQLite 数据库实例
 * @param {number[]} recordIds - 发布记录 ID 列表
 * @returns {Set<number>} 存在的发布记录 ID 集合
 */
function getExistingRecordIds(db, recordIds) {
  const ids = Array.from(new Set((recordIds || []).map(normalizeRecordId).filter(Boolean)));
  if (!ids.length) return new Set();
  const rows = db.prepare(`SELECT id FROM deploy_records WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  return new Set(rows.map((row) => Number(row.id)));
}

/**
 * 解析发布记录完成后实际生效的提交信息。
 * @param {DatabaseSync} db - SQLite 数据库实例
 * @param {Object} record - 发布记录
 * @param {Set<number>} visited - 已访问记录 ID，避免异常链路循环
 * @returns {{commitSha: string, commitMessage: string, commitAuthor: string}} 生效提交快照
 */
function resolveEffectiveCommitSnapshot(db, record, visited = new Set()) {
  const recordId = normalizeRecordId(record?.id);
  if (!record || (recordId && visited.has(recordId))) {
    return { commitSha: '', commitMessage: '', commitAuthor: '' };
  }
  if (recordId) visited.add(recordId);

  const commitSha = String(record.commitSha || '').trim();
  if (commitSha) {
    return {
      commitSha,
      commitMessage: record.commitMessage || '',
      commitAuthor: record.commitAuthor || '',
    };
  }

  const restoredRecordId = normalizeRecordId(record.restoredRecordId);
  if (restoredRecordId && restoredRecordId !== recordId) {
    const row = db.prepare('SELECT * FROM deploy_records WHERE id = ?').get(restoredRecordId);
    const restoredRecord = mapRecord(row, { includeLogs: false });
    const snapshot = resolveEffectiveCommitSnapshot(db, restoredRecord, visited);
    if (snapshot.commitSha) return snapshot;
  }

  const sourceRecordId = normalizeRecordId(record.sourceRecordId);
  if (sourceRecordId && sourceRecordId !== recordId) {
    const sourceRow = db.prepare('SELECT * FROM deploy_records WHERE id = ?').get(sourceRecordId);
    const sourceRecord = mapRecord(sourceRow, { includeLogs: false });
    const sourceBackupRecordId = normalizeRecordId(sourceRecord?.backupRecordId);
    if (sourceBackupRecordId && !visited.has(sourceBackupRecordId)) {
      const backupRow = db.prepare('SELECT * FROM deploy_records WHERE id = ?').get(sourceBackupRecordId);
      const backupRecord = mapRecord(backupRow, { includeLogs: false });
      const snapshot = resolveEffectiveCommitSnapshot(db, backupRecord, visited);
      if (snapshot.commitSha) return snapshot;
    }
  }

  return { commitSha: '', commitMessage: '', commitAuthor: '' };
}

/**
 * 补充发布记录当前状态和可执行操作。
 * @param {DatabaseSync} db - SQLite 数据库实例
 * @param {Object[]} records - 发布记录列表
 * @returns {Object[]} 补充后的发布记录列表
 */
function decorateRecordState(db, records) {
  const list = Array.isArray(records) ? records.filter(Boolean) : [];
  if (!list.length) return list;
  const currentIds = getCurrentRecordIdsByTarget(db, list.map((record) => record.targetId));
  const existingBackupIds = getExistingRecordIds(db, list.map((record) => record.backupRecordId));
  list.forEach((record) => {
    const effectiveCommit = resolveEffectiveCommitSnapshot(db, record);
    if (effectiveCommit.commitSha) {
      record.commitSha = effectiveCommit.commitSha;
      record.commitMessage = record.commitMessage || effectiveCommit.commitMessage;
      record.commitAuthor = record.commitAuthor || effectiveCommit.commitAuthor;
    }
    const backupRecordId = normalizeRecordId(record.backupRecordId);
    const hasRecoverableBackup = Boolean(record.backupPath && backupRecordId && existingBackupIds.has(backupRecordId));
    record.isCurrentVersion = record.status === 'success' && currentIds.get(Number(record.targetId)) === Number(record.id);
    record.canUndoRollback = record.isCurrentVersion && record.action === 'rollback' && hasRecoverableBackup;
    record.canRollback = record.isCurrentVersion && record.action !== 'rollback' && hasRecoverableBackup;
  });
  return list;
}

/**
 * 获取发布记录日志文件路径
 * @param {number} recordId - 发布记录 ID
 * @returns {string} 日志文件路径
 */
function getRecordLogPath(recordId) {
  return path.join(DEPLOY_LOG_DIR, `record-${Number(recordId)}.json`);
}

/**
 * 写入发布记录日志文件
 * @param {number} recordId - 发布记录 ID
 * @param {Array<Object>} logs - 日志列表
 * @returns {Promise<string>} 日志文件路径
 */
async function writeRecordLogs(recordId, logs = []) {
  await fs.mkdir(DEPLOY_LOG_DIR, { recursive: true });
  const logPath = getRecordLogPath(recordId);
  await fs.writeFile(logPath, JSON.stringify(logs || []), 'utf8');
  return logPath;
}

/**
 * 读取发布记录日志
 * @param {Object} row - 数据库行
 * @returns {Promise<Array<Object>>} 日志列表
 */
async function readRecordLogs(row) {
  if (row?.log_path) {
    const content = await fs.readFile(row.log_path, 'utf8').catch(() => '');
    if (content) return parseJson(content, []);
  }
  return parseJson(row?.logs, []);
}

/**
 * 删除本地发布记录日志文件
 * @param {string} logPath - 日志文件路径
 */
async function deleteRecordLogFile(logPath) {
  if (!logPath) return;
  await fs.rm(logPath, { force: true }).catch(() => {});
}

/**
 * 转换服务器数据，默认不回传敏感凭据
 * @param {Object} row - 数据库行
 * @returns {Object} 服务器数据
 */
function mapServer(row) {
  if (!row) return null;
  return {
    id: row.id,
    teamId: row.team_id || 'legacy-team',
    sortOrder: Number(row.sort_order || 0),
    name: row.name,
    host: row.host,
    port: row.port,
    username: row.username,
    authType: row.auth_type,
    useSudo: Boolean(row.use_sudo),
    defaultDeployRoot: row.default_deploy_root || '',
    defaultBackendRoot: row.default_backend_root || '',
    defaultNginxConfPath: row.default_nginx_conf_path || '',
    nginxWorkDir: row.nginx_work_dir || '',
    nginxTestCommand: row.nginx_test_command || 'nginx -t',
    nginxReloadCommand: row.nginx_reload_command || 'nginx -s reload',
    remark: row.remark || '',
    createdBy: row.created_by || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    hasCredential: Boolean(row.encrypted_secret),
    hostKeySha256: row.host_key_sha256 || '',
    connectionStatus: row.connection_status || 'unknown',
    connectionCheckedAt: row.connection_checked_at || '',
    connectionError: row.connection_error || '',
    defaultNginxInstanceId: Number(row.default_nginx_instance_id || 0),
    nginxInstances: row.nginx_instances || [],
    nginxRuntime: row.nginx_runtime_id
      ? mapNginxRuntime({
          id: row.nginx_runtime_id,
          server_id: row.id,
          base_root: row.nginx_runtime_base_root,
          nginx_root: row.nginx_runtime_nginx_root,
          html_root: row.nginx_runtime_html_root,
          sites_dir: row.nginx_runtime_sites_dir,
          logs_dir: row.nginx_runtime_logs_dir,
          script_path: row.nginx_runtime_script_path,
          port_start: row.nginx_runtime_port_start,
          use_sudo: row.nginx_runtime_use_sudo,
          runtime_version: row.nginx_runtime_version,
          package_sha256: row.nginx_runtime_package_sha256,
          package_variant: row.nginx_runtime_package_variant,
          status: row.nginx_runtime_status,
          status_output: row.nginx_runtime_status_output,
          initialized_at: row.nginx_runtime_initialized_at,
          created_at: row.nginx_runtime_created_at,
          updated_at: row.nginx_runtime_updated_at,
        })
      : null,
  };
}

/**
 * 转换 Nginx 实例数据。
 * @param {Object} row - 数据库行
 * @returns {Object|null} Nginx 实例
 */
function mapNginxInstance(row) {
  if (!row) return null;
  const instanceType = NGINX_INSTANCE_TYPES.has(row.instance_type) ? row.instance_type : 'external';
  const scriptPath = instanceType === 'managed' ? getManagedInstanceScriptPath(row) : row.script_path || '';
  return {
    id: row.id,
    teamId: row.team_id || 'legacy-team',
    serverId: row.server_id,
    name: row.name,
    instanceType,
    runtimeFingerprint: row.runtime_fingerprint || '',
    defaultDeployRoot: row.default_deploy_root || '',
    defaultNginxConfPath: row.default_nginx_conf_path || '',
    nginxWorkDir: row.nginx_work_dir || '',
    nginxTestCommand: resolveNginxInstanceCommand(row, 'test'),
    nginxReloadCommand: resolveNginxInstanceCommand(row, 'reload'),
    baseRoot: row.base_root || '',
    nginxRoot: row.nginx_root || '',
    htmlRoot: row.html_root || '',
    sitesDir: row.sites_dir || '',
    logsDir: row.logs_dir || '',
    scriptPath,
    portStart: Number(row.port_start || 8080),
    useSudo: Boolean(row.use_sudo),
    runtimeVersion: row.runtime_version || '',
    packageSha256: row.package_sha256 || '',
    packageVariant: row.package_variant || '',
    status: row.status || 'unknown',
    statusOutput: row.status_output || '',
    initializedAt: row.initialized_at || '',
    targetCount: Number(row.target_count || 0),
    configCheckStatus: row.config_check_status || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 转换托管 Nginx 运行时数据。
 * @param {Object} row - 数据库行
 * @returns {Object|null} 运行时数据
 */
function mapNginxRuntime(row) {
  if (!row) return null;
  return {
    id: row.id,
    teamId: row.team_id || 'legacy-team',
    serverId: row.server_id,
    baseRoot: row.base_root,
    nginxRoot: row.nginx_root,
    htmlRoot: row.html_root,
    sitesDir: row.sites_dir,
    logsDir: row.logs_dir,
    scriptPath: row.script_path,
    portStart: Number(row.port_start || 8080),
    useSudo: Boolean(row.use_sudo),
    runtimeVersion: row.runtime_version || '',
    packageSha256: row.package_sha256 || '',
    packageVariant: row.package_variant || '',
    status: row.status || 'unknown',
    statusOutput: row.status_output || '',
    initializedAt: row.initialized_at || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 将 Nginx 实例转换为旧托管运行时结构。
 * @param {Object|null} instance - Nginx 实例
 * @returns {Object|null} 旧运行时结构
 */
function mapRuntimeFromInstance(instance) {
  if (!instance || instance.instanceType !== 'managed') return null;
  return {
    id: instance.id,
    serverId: instance.serverId,
    baseRoot: instance.baseRoot,
    nginxRoot: instance.nginxRoot,
    htmlRoot: instance.htmlRoot,
    sitesDir: instance.sitesDir,
    logsDir: instance.logsDir,
    scriptPath: instance.scriptPath,
    portStart: instance.portStart,
    useSudo: instance.useSudo,
    runtimeVersion: instance.runtimeVersion,
    packageSha256: instance.packageSha256,
    packageVariant: instance.packageVariant,
    status: instance.status,
    statusOutput: instance.statusOutput,
    initializedAt: instance.initializedAt,
    createdAt: instance.createdAt,
    updatedAt: instance.updatedAt,
  };
}

/**
 * 读取服务器下的 Nginx 实例。
 * @param {DatabaseSync} db - 数据库实例
 * @param {number} serverId - 服务器 ID
 * @returns {Object[]} Nginx 实例列表
 */
function listNginxInstancesByServerId(db, serverId) {
  return db
    .prepare(
      `SELECT i.*, COUNT(t.id) AS target_count
       FROM nginx_instances i
       LEFT JOIN deploy_targets t ON t.nginx_instance_id = i.id
       WHERE i.server_id = ?
       GROUP BY i.id
       ORDER BY i.instance_type = 'managed' DESC, i.updated_at DESC, i.id DESC`
    )
    .all(Number(serverId))
    .map(mapNginxInstance);
}

/**
 * 批量读取多台服务器下的 Nginx 实例并按 server_id 分组（消除 listServers N+1 查询）。
 * @param {DatabaseSync} db - 数据库实例
 * @param {number[]} serverIds - 服务器 ID 列表
 * @returns {Map<number, Object[]>} serverId -> Nginx 实例列表
 */
function listNginxInstancesByServerIds(db, serverIds) {
  const grouped = new Map();
  const normalizedIds = Array.from(new Set((serverIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0)));
  if (!normalizedIds.length) return grouped;
  const placeholders = normalizedIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT i.*, COUNT(t.id) AS target_count
       FROM nginx_instances i
       LEFT JOIN deploy_targets t ON t.nginx_instance_id = i.id
       WHERE i.server_id IN (${placeholders})
       GROUP BY i.id
       ORDER BY i.instance_type = 'managed' DESC, i.updated_at DESC, i.id DESC`
    )
    .all(...normalizedIds);
  for (const row of rows) {
    const instance = mapNginxInstance(row);
    const sid = Number(instance.serverId);
    let bucket = grouped.get(sid);
    if (!bucket) {
      bucket = [];
      grouped.set(sid, bucket);
    }
    bucket.push(instance);
  }
  return grouped;
}

/**
 * 为服务器附加 Nginx 实例集合与过渡兼容运行时字段。
 * @param {DatabaseSync} db - 数据库实例
 * @param {Object} row - 服务器行
 * @param {Object[]} [preloadedInstances] - 可选已批量加载的实例列表
 * @returns {Object|null} 服务器对象
 */
function hydrateServer(db, row, preloadedInstances) {
  const server = mapServer(row);
  if (!server) return null;
  const instances = Array.isArray(preloadedInstances) ? preloadedInstances : listNginxInstancesByServerId(db, server.id);
  server.nginxInstances = instances;
  const managedRuntime = instances.find((item) => item.instanceType === 'managed' && item.initializedAt) || instances.find((item) => item.instanceType === 'managed');
  server.nginxRuntime = mapRuntimeFromInstance(managedRuntime);
  server.defaultNginxInstanceId = managedRuntime?.id || server.defaultNginxInstanceId || instances[0]?.id || 0;
  return server;
}

/**
 * 转换部署目标数据
 * @param {Object} row - 数据库行
 * @returns {Object} 部署目标数据
 */
function mapTarget(row) {
  if (!row) return null;
  const serverHost = row.deploy_server_host || '';
  const backendPort = Number(row.server_port || 0);
  return {
    id: row.id,
    teamId: row.team_id || 'legacy-team',
    projectId: row.project_id,
    projectSource: row.project_source || 'ops',
    projectName: row.project_name,
    projectDescription: row.project_description || '',
    projectPath: row.project_path,
    repositoryUrl: row.repository_url,
    defaultBranch: row.default_branch || '',
    envName: row.env_name,
    serverId: row.server_id,
    serverName: row.deploy_server_name || '',
    serverHost,
    deployRoot: row.deploy_root,
    nginxConfPath: row.nginx_conf_path,
    nginxSiteManaged: Boolean(row.nginx_site_managed),
    nginxInstanceId: Number(row.nginx_instance_id || 0),
    nginxInstanceName: row.nginx_instance_name || '',
    nginxInstanceType: row.nginx_instance_type || '',
    applicationKind: row.application_kind === 'main' || row.application_kind === 'micro' ? row.application_kind : '',
    listenPort: Number(row.listen_port || 0),
    nginxServerName: row.server_name || '',
    enableNginxTest: Boolean(row.enable_nginx_test),
    enableNginxReload: Boolean(row.enable_nginx_reload),
    installCommand: row.install_command,
    buildCommand: row.build_command,
    buildMemoryMb: Math.max(0, Number(row.build_memory_mb || 0)),
    buildPeakMb: Math.max(0, Number(row.build_peak_mb || 0)),
    artifactDir: row.artifact_dir,
    preserveSubDirs: row.preserve_sub_dirs || '',
    uploadStrategy: row.upload_strategy || 'overlayKeepAssets',
    backupKeepCount: row.backup_keep_count === null || row.backup_keep_count === undefined ? null : Number(row.backup_keep_count),
    backupMaxSizeMb: row.backup_max_size_mb === null || row.backup_max_size_mb === undefined ? null : Number(row.backup_max_size_mb),
    backupTtlDays: row.backup_ttl_days === null || row.backup_ttl_days === undefined ? null : Number(row.backup_ttl_days),
    hashedAssetDirs: row.hashed_asset_dirs || '',
    stateRoot: row.state_root || '',
    visitUrl: row.visit_url || '',
    remark: row.remark || '',
    createdBy: row.created_by || '',
    createdAt: row.target_created_at,
    updatedAt: row.target_updated_at,
    projectType: row.project_type || 'frontend',
    jdkId: Number(row.jdk_id || 0),
    stopCommand: row.stop_command || '',
    startCommand: row.start_command || '',
    healthCheckUrl: row.health_check_url || '',
    serviceRole: row.service_role || 'application',
    environmentId: Number(row.environment_id || 0),
    environmentName: row.environment_name || '',
    serviceName: row.service_name || normalizeBackendServiceName(row.project_name),
    buildJdkId: Number(row.build_jdk_id || row.jdk_id || 0),
    requiredJdkAlias: row.required_jdk_alias || '',
    serverJavaRuntimeId: Number(row.server_java_runtime_id || 0),
    runtimeJavaHome: row.runtime_java_home || '',
    runtimeJavaVersion: row.runtime_java_version || '',
    serverPort: backendPort,
    springProfiles: row.spring_profiles || '',
    externalConfigPath: row.external_config_path || '',
    jvmOptions: row.jvm_options || '',
    appArgs: row.app_args || '',
    processMode: row.process_mode || 'pid',
    stopTimeoutSeconds: Number(row.stop_timeout_seconds || 30),
    startupTimeoutSeconds: Number(row.startup_timeout_seconds || 120),
    healthCheckPath: row.health_check_path || normalizeHealthCheckPath(row.health_check_url || '/actuator/health'),
    nacosServerAddr: row.nacos_server_addr || row.environment_nacos_server_addr || '',
    nacosConsoleUrl: row.nacos_console_url || row.environment_nacos_console_url || '',
    nacosNamespace: row.nacos_namespace || row.environment_nacos_namespace || '',
    nacosGroup: row.nacos_group || row.environment_nacos_group || '',
    nacosStatus: row.environment_status || (row.nacos_server_addr ? 'unknown' : 'unconfigured'),
    requireNacosRegistration: Boolean(row.require_nacos_registration),
    gatewayUrl: row.gateway_url || row.environment_gateway_public_url || '',
    gatewayProbePath: row.gateway_probe_path || '',
    artifactPattern: row.artifact_pattern || row.artifact_dir || '',
    openapiCommand: row.openapi_command || '',
    openapiOutputPath: row.openapi_output_path || '',
    legacyStartCommand: row.legacy_start_command || row.start_command || '',
    legacyStopCommand: row.legacy_stop_command || row.stop_command || '',
    needsReview: Boolean(row.needs_review),
    serviceStatus: row.service_status || 'unknown',
    serviceStatusOutput: row.last_status_output || '',
    serviceStatusAt: row.last_status_at || '',
    directUrl: serverHost && backendPort ? `http://${serverHost}:${backendPort}` : '',
    cleanupConfirmedFingerprint: row.cleanup_confirmed_fingerprint || '',
    cleanupConfirmedAt: row.cleanup_confirmed_at || '',
    cleanupConfirmedBy: row.cleanup_confirmed_by || '',
    cleanupConfirmedScope: row.cleanup_confirmed_scope || '',
    managedByPipelineId: row.managed_by_pipeline_id ? Number(row.managed_by_pipeline_id) : null,
    originTargetId: row.origin_target_id ? Number(row.origin_target_id) : null,
  };
}

/**
 * 转换发布记录数据
 * @param {Object} row - 数据库行
 * @param {Object} options - 转换选项
 * @returns {Object} 发布记录数据
 */
function mapRecord(row, options = {}) {
  if (!row) return null;
  const includeLogs = options.includeLogs !== false;
  const action = resolveRecordAction(row);
  const target = parseJson(row.target_snapshot_json, null) || row;
  return {
    id: row.id,
    teamId: row.team_id || 'legacy-team',
    targetId: row.target_id,
    projectId: row.project_id,
    projectName: row.project_name,
    projectDescription: target.project_description || '',
    projectType: target.project_type || 'frontend',
    projectPath: target.project_path || '',
    repositoryUrl: target.repository_url || '',
    serverId: Number(target.server_id || 0),
    serverName: target.server_name || '',
    serverHost: target.server_host || '',
    envName: row.env_name,
    branch: row.branch,
    commitSha: row.commit_sha || '',
    commitMessage: row.commit_message || '',
    commitAuthor: row.commit_author || '',
    commitMetaCheckedAt: row.commit_meta_checked_at || '',
    status: row.status,
    releaseState: String(row.release_state || ''),
    releaseStateAt: row.release_state_at || '',
    releasePath: row.release_path || '',
    backupPath: row.backup_path || '',
    action,
    sourceRecordId: normalizeRecordId(row.source_record_id),
    restoredRecordId: normalizeRecordId(row.restored_record_id),
    backupRecordId: normalizeRecordId(row.backup_record_id),
    promotionPipelineId: normalizeRecordId(row.promotion_pipeline_id),
    promotionFromRecordId: normalizeRecordId(row.promotion_from_record_id),
    promotionFromTargetId: normalizeRecordId(row.promotion_from_target_id),
    promotionMode: String(row.promotion_mode || ''),
    isCurrentVersion: false,
    canRollback: false,
    canUndoRollback: false,
    errorSummary: parseErrorSummary(row.error_summary),
    logs: includeLogs ? parseJson(row.logs, []) : [],
    logPath: row.log_path || '',
    operator: row.operator || '',
    startedAt: row.started_at,
    finishedAt: row.finished_at || '',
    createdAt: row.created_at,
  };
}

/**
 * 构建外部 Nginx 实例保存字段。
 * @param {Object} server - 服务器行
 * @returns {Object} 实例字段
 */
function createExternalInstanceFromServer(server) {
  return {
    name: DEFAULT_EXTERNAL_NGINX_INSTANCE_NAME,
    instanceType: 'external',
    defaultDeployRoot: server.default_deploy_root || '/data/webapps/{appName}',
    defaultNginxConfPath: server.default_nginx_conf_path || '/etc/nginx/conf.d/{appName}.conf',
    nginxWorkDir: server.nginx_work_dir || '',
    nginxTestCommand: server.nginx_test_command || 'nginx -t',
    nginxReloadCommand: server.nginx_reload_command || 'nginx -s reload',
    baseRoot: '',
    nginxRoot: '',
    htmlRoot: '',
    sitesDir: '',
    logsDir: '',
    scriptPath: '',
    portStart: 8080,
    useSudo: Boolean(server.use_sudo),
    status: 'unknown',
  };
}

/**
 * 构建托管 Nginx 实例保存字段。
 * @param {Object} runtime - 旧托管运行时行
 * @returns {Object} 实例字段
 */
function createManagedInstanceFromRuntime(runtime) {
  const paths = deriveNginxRuntimePaths(runtime.base_root || DEFAULT_NGINX_RUNTIME_BASE_ROOT);
  const scriptPath = runtime.script_path || paths.scriptPath;
  const htmlRoot = runtime.html_root || paths.htmlRoot;
  return {
    name: DEFAULT_MANAGED_NGINX_INSTANCE_NAME,
    instanceType: 'managed',
    defaultDeployRoot: htmlRoot,
    defaultNginxConfPath: getManagedMainConfPath({ ...paths, nginxRoot: runtime.nginx_root || paths.nginxRoot }),
    nginxWorkDir: '',
    nginxTestCommand: `${scriptPath} test`,
    nginxReloadCommand: `${scriptPath} reload`,
    baseRoot: runtime.base_root || paths.baseRoot,
    nginxRoot: runtime.nginx_root || paths.nginxRoot,
    htmlRoot,
    sitesDir: runtime.sites_dir || paths.sitesDir,
    logsDir: runtime.logs_dir || paths.logsDir,
    scriptPath,
    portStart: Number(runtime.port_start || 8080),
    useSudo: Boolean(runtime.use_sudo),
    runtimeVersion: runtime.runtime_version || '',
    packageSha256: runtime.package_sha256 || '',
    packageVariant: runtime.package_variant || '',
    status: runtime.status || 'unknown',
    statusOutput: runtime.status_output || '',
    initializedAt: runtime.initialized_at || '',
  };
}

/**
 * 插入 Nginx 实例。
 * @param {DatabaseSync} db - 数据库实例
 * @param {number} serverId - 服务器 ID
 * @param {Object} payload - 实例参数
 * @returns {number} 实例 ID
 */
function insertNginxInstance(db, serverId, payload) {
  const ts = now();
  const result = db
    .prepare(
      `INSERT INTO nginx_instances
       (server_id, name, instance_type, runtime_fingerprint, default_deploy_root, default_nginx_conf_path, nginx_work_dir,
        nginx_test_command, nginx_reload_command, base_root, nginx_root, html_root, sites_dir, logs_dir,
        script_path, port_start, use_sudo, runtime_version, package_sha256, package_variant, status,
        status_output, initialized_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      Number(serverId),
      payload.name || DEFAULT_EXTERNAL_NGINX_INSTANCE_NAME,
      NGINX_INSTANCE_TYPES.has(payload.instanceType) ? payload.instanceType : 'external',
      payload.instanceType === 'managed' ? null : normalizeNginxRuntimeFingerprint(payload.runtimeFingerprint) || null,
      payload.defaultDeployRoot || '',
      payload.defaultNginxConfPath || '',
      payload.nginxWorkDir || '',
      payload.nginxTestCommand || 'nginx -t',
      payload.nginxReloadCommand || 'nginx -s reload',
      payload.baseRoot || '',
      payload.nginxRoot || '',
      payload.htmlRoot || '',
      payload.sitesDir || '',
      payload.logsDir || '',
      payload.scriptPath || '',
      Number(payload.portStart || 8080),
      payload.useSudo ? 1 : 0,
      payload.runtimeVersion || '',
      payload.packageSha256 || '',
      payload.packageVariant || '',
      payload.status || 'unknown',
      payload.statusOutput || '',
      payload.initializedAt || null,
      ts,
      ts
    );
  return Number(result.lastInsertRowid);
}

/**
 * 将旧服务器级 Nginx 配置迁移为实例模型，并补齐目标绑定。
 * @param {DatabaseSync} db - 数据库实例
 */
function migrateLegacyNginxInstances(db) {
  const servers = db.prepare('SELECT * FROM deploy_servers').all();
  for (const server of servers) {
    const externalInstance =
      db
        .prepare("SELECT * FROM nginx_instances WHERE server_id = ? AND instance_type = 'external' AND name = ? LIMIT 1")
        .get(server.id, DEFAULT_EXTERNAL_NGINX_INSTANCE_NAME) || null;

    const runtime = db.prepare('SELECT * FROM nginx_runtimes WHERE server_id = ? LIMIT 1').get(server.id);
    let managedInstance = null;
    if (runtime) {
      managedInstance =
        db
          .prepare("SELECT * FROM nginx_instances WHERE server_id = ? AND instance_type = 'managed' AND base_root = ? LIMIT 1")
          .get(server.id, runtime.base_root || DEFAULT_NGINX_RUNTIME_BASE_ROOT) ||
        (() => {
          const id = insertNginxInstance(db, server.id, createManagedInstanceFromRuntime(runtime));
          return db.prepare('SELECT * FROM nginx_instances WHERE id = ?').get(id);
        })();
    }

    const defaultInstanceId = managedInstance?.id || externalInstance?.id || 0;
    if ((managedInstance?.id && Number(server.default_nginx_instance_id || 0) !== Number(managedInstance.id)) || (!Number(server.default_nginx_instance_id || 0) && defaultInstanceId)) {
      db.prepare('UPDATE deploy_servers SET default_nginx_instance_id = ? WHERE id = ?').run(defaultInstanceId, server.id);
    }

    const targets = db.prepare('SELECT id, nginx_site_managed FROM deploy_targets WHERE server_id = ? AND COALESCE(nginx_instance_id, 0) = 0').all(server.id);
    for (const target of targets) {
      const instanceId = target.nginx_site_managed && managedInstance?.id ? managedInstance.id : externalInstance?.id || managedInstance?.id || 0;
      if (instanceId) {
        db.prepare('UPDATE deploy_targets SET nginx_instance_id = ? WHERE id = ?').run(instanceId, target.id);
      }
    }
  }
}

/**
 * 使用 VACUUM INTO 生成一致性数据库快照。
 * @description WAL 模式下尚未检查点的数据位于 -wal 文件，直接复制主库文件会丢数据；
 * VACUUM INTO 通过 SQLite 引擎导出完整、事务一致的独立数据库文件。
 * @param {DatabaseSync} db 数据库实例
 * @param {string} backupPath 备份文件路径（必须不存在）
 */
function backupDeployDbFile(db, backupPath) {
  db.exec(`VACUUM INTO '${String(backupPath).replace(/'/g, "''")}'`);
}

/**
 * 应用 SQLite 并发相关配置。
 * @description 在全部建表与迁移完成后切换 WAL，避免影响迁移前「空库不备份」的判定；
 * WAL 下读写互不阻塞，配合 synchronous=NORMAL 减少每次提交的 fsync 次数。
 * @param {DatabaseSync} db 数据库实例
 */
function applySqliteJournalMode(db) {
  if (SQLITE_JOURNAL_MODE !== 'wal') {
    console.warn(`[deploy-store] YUYAN_SQLITE_JOURNAL_MODE=${SQLITE_JOURNAL_MODE}，未启用 WAL：发布写库期间列表读取可能被阻塞`);
    return;
  }
  try {
    const row = db.prepare('PRAGMA journal_mode = WAL').get();
    if (String(row?.journal_mode || '').toLowerCase() === 'wal') {
      db.exec('PRAGMA synchronous = NORMAL');
    } else {
      console.warn(`[deploy-store] 当前文件系统不支持 WAL，保持 ${row?.journal_mode || 'unknown'} 日志模式`);
    }
  } catch (error) {
    console.warn('[deploy-store] 切换 WAL 日志模式失败，保持默认模式:', error?.message || error);
  }
}

/**
 * 在首次后端架构迁移前备份 SQLite 文件。
 * @param {DatabaseSync} db 数据库实例
 * @returns {Promise<string>} 备份文件路径，无需备份时为空
 */
async function backupDeployDbBeforeBackendMigration(db) {
  const migrated = hasTable(db, 'schema_migrations')
    ? Boolean(db.prepare("SELECT version FROM schema_migrations WHERE version = 3").get())
    : false;
  if (migrated) return '';
  const stat = await fs.stat(DEPLOY_DB_PATH).catch(() => null);
  if (!stat?.isFile() || stat.size === 0) return '';
  const timestamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const backupPath = `${DEPLOY_DB_PATH}.pre-backend-v3-${timestamp}.bak`;
  backupDeployDbFile(db, backupPath);
  return backupPath;
}

/**
 * 在首次多租户迁移前备份中央 SQLite，重复启动不会重复备份。
 * @param {DatabaseSync} db 数据库实例
 * @returns {Promise<string>} 备份文件路径，无需备份时为空
 */
async function backupDeployDbBeforeMultiTenantMigration(db) {
  const migrated = hasTable(db, 'schema_migrations')
    ? Boolean(db.prepare('SELECT version FROM schema_migrations WHERE version = 5').get())
    : false;
  if (migrated) return '';
  const stat = await fs.stat(DEPLOY_DB_PATH).catch(() => null);
  if (!stat?.isFile() || stat.size === 0) return '';
  const existing = (await fs.readdir(path.dirname(DEPLOY_DB_PATH)).catch(() => []))
    .find((name) => name.startsWith(`${path.basename(DEPLOY_DB_PATH)}.pre-multitenant-v5-`) && name.endsWith('.bak'));
  if (existing) return path.join(path.dirname(DEPLOY_DB_PATH), existing);
  const timestamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const backupPath = `${DEPLOY_DB_PATH}.pre-multitenant-v5-${timestamp}.bak`;
  backupDeployDbFile(db, backupPath);
  return backupPath;
}

/**
 * 在首次共享中央部署工作区迁移前备份 SQLite，重复启动复用已有备份。
 * @param {DatabaseSync} db 数据库实例
 * @returns {Promise<string>} 备份文件路径，无需备份时为空
 */
async function backupDeployDbBeforeSharedWorkspaceMigration(db) {
  const migrated = hasTable(db, 'schema_migrations')
    ? Boolean(db.prepare('SELECT version FROM schema_migrations WHERE version = 6').get())
    : false;
  if (migrated) return '';
  const stat = await fs.stat(DEPLOY_DB_PATH).catch(() => null);
  if (!stat?.isFile() || stat.size === 0) return '';
  const existing = (await fs.readdir(path.dirname(DEPLOY_DB_PATH)).catch(() => []))
    .find((name) => name.startsWith(`${path.basename(DEPLOY_DB_PATH)}.pre-shared-workspace-v6-`) && name.endsWith('.bak'));
  if (existing) return path.join(path.dirname(DEPLOY_DB_PATH), existing);
  const timestamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const backupPath = `${DEPLOY_DB_PATH}.pre-shared-workspace-v6-${timestamp}.bak`;
  backupDeployDbFile(db, backupPath);
  return backupPath;
}

/**
 * 将已存在的后端部署目标迁入一对一配置表。
 * @param {DatabaseSync} db 数据库实例
 */
function migrateLegacyBackendTargets(db) {
  const targets = db.prepare("SELECT * FROM deploy_targets WHERE project_type = 'backend'").all();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO backend_target_configs
     (target_id, service_role, service_name, build_jdk_id, runtime_java_home, runtime_java_version, server_port,
      spring_profiles, external_config_path, jvm_options, app_args, process_mode, stop_timeout_seconds,
      startup_timeout_seconds, health_check_path, nacos_server_addr, nacos_console_url, nacos_namespace,
      nacos_group, gateway_url, gateway_probe_path, artifact_pattern, openapi_command, openapi_output_path,
      legacy_start_command, legacy_stop_command, needs_review, service_status, last_status_output,
      last_status_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const target of targets) {
    let port = 0;
    try {
      port = Number(new URL(String(target.health_check_url || '')).port || 0);
    } catch {}
    const legacyStart = String(target.start_command || '').trim();
    const legacyStop = String(target.stop_command || '').trim();
    const ts = target.updated_at || target.created_at || now();
    insert.run(
      target.id,
      'application',
      normalizeBackendServiceName(target.project_name),
      Number(target.jdk_id || 0) || null,
      '',
      '',
      port || null,
      '',
      '',
      '',
      '',
      legacyStart || legacyStop ? 'legacy' : 'pid',
      30,
      120,
      normalizeHealthCheckPath(target.health_check_url || '/actuator/health'),
      '',
      '',
      '',
      '',
      '',
      '',
      target.artifact_dir || '',
      '',
      '',
      legacyStart,
      legacyStop,
      legacyStart || legacyStop ? 1 : 0,
      'unknown',
      '',
      '',
      ts,
      ts
    );
  }
}

/**
 * 应用后端部署架构 v1 数据迁移。
 * @param {DatabaseSync} db 数据库实例
 */
function applyBackendSchemaMigration(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS backend_target_configs (
      target_id INTEGER PRIMARY KEY,
      environment_id INTEGER,
      service_role TEXT NOT NULL DEFAULT 'application',
      service_name TEXT NOT NULL,
      build_jdk_id INTEGER,
      server_java_runtime_id INTEGER,
      runtime_java_home TEXT,
      runtime_java_version TEXT,
      server_port INTEGER,
      spring_profiles TEXT,
      external_config_path TEXT,
      jvm_options TEXT,
      app_args TEXT,
      process_mode TEXT NOT NULL DEFAULT 'pid',
      stop_timeout_seconds INTEGER NOT NULL DEFAULT 30,
      startup_timeout_seconds INTEGER NOT NULL DEFAULT 120,
      health_check_path TEXT NOT NULL DEFAULT '/actuator/health',
      nacos_server_addr TEXT,
      nacos_console_url TEXT,
      nacos_namespace TEXT,
      nacos_group TEXT,
      require_nacos_registration INTEGER NOT NULL DEFAULT 0,
      gateway_url TEXT,
      gateway_probe_path TEXT,
      artifact_pattern TEXT NOT NULL,
      openapi_command TEXT,
      openapi_output_path TEXT,
      legacy_start_command TEXT,
      legacy_stop_command TEXT,
      needs_review INTEGER NOT NULL DEFAULT 0,
      service_status TEXT NOT NULL DEFAULT 'unknown',
      last_status_output TEXT,
      last_status_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(target_id) REFERENCES deploy_targets(id),
      FOREIGN KEY(server_java_runtime_id) REFERENCES server_java_runtimes(id)
    );

    CREATE TABLE IF NOT EXISTS server_java_runtimes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      home_path TEXT NOT NULL,
      java_version TEXT,
      major_version INTEGER,
      vendor TEXT,
      arch TEXT,
      status TEXT NOT NULL DEFAULT 'unknown',
      status_output TEXT,
      last_checked_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(server_id, home_path),
      FOREIGN KEY(server_id) REFERENCES deploy_servers(id)
    );

    CREATE TABLE IF NOT EXISTS deploy_environments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      nacos_server_addr TEXT,
      nacos_console_url TEXT,
      nacos_namespace TEXT,
      nacos_group TEXT,
      encrypted_nacos_secret TEXT,
      gateway_target_id INTEGER,
      gateway_public_url TEXT,
      status TEXT NOT NULL DEFAULT 'unknown',
      status_output TEXT,
      last_checked_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS backend_releases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_id INTEGER NOT NULL,
      record_id INTEGER,
      release_name TEXT NOT NULL,
      release_dir TEXT NOT NULL,
      jar_name TEXT NOT NULL,
      artifact_sha256 TEXT NOT NULL,
      commit_sha TEXT,
      status TEXT NOT NULL DEFAULT 'uploaded',
      is_current INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      activated_at TEXT,
      FOREIGN KEY(target_id) REFERENCES deploy_targets(id),
      FOREIGN KEY(record_id) REFERENCES deploy_records(id)
    );

    CREATE TABLE IF NOT EXISTS openapi_artifacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_id INTEGER NOT NULL,
      branch TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'success',
      generated_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(target_id) REFERENCES deploy_targets(id)
    );

    CREATE TABLE IF NOT EXISTS deploy_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      stage TEXT,
      percent INTEGER NOT NULL DEFAULT 0,
      operator TEXT,
      log_path TEXT,
      result_ref TEXT,
      error TEXT,
      started_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL,
      finished_at TEXT,
      FOREIGN KEY(target_id) REFERENCES deploy_targets(id)
    );

    CREATE INDEX IF NOT EXISTS idx_backend_releases_target_created ON backend_releases(target_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_openapi_target_commit ON openapi_artifacts(target_id, branch, commit_sha, generated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_deploy_tasks_target_started ON deploy_tasks(target_id, started_at DESC, id DESC);
  `);

  const taskColumns = getTableColumns(db, 'deploy_tasks');
  if (!taskColumns.includes('result_json')) db.exec('ALTER TABLE deploy_tasks ADD COLUMN result_json TEXT');
  if (!taskColumns.includes('failure_code')) db.exec('ALTER TABLE deploy_tasks ADD COLUMN failure_code TEXT');

  const jdkColumns = getTableColumns(db, 'build_jdks');
  if (!jdkColumns.includes('java_version')) db.exec('ALTER TABLE build_jdks ADD COLUMN java_version TEXT');
  if (!jdkColumns.includes('major_version')) db.exec('ALTER TABLE build_jdks ADD COLUMN major_version INTEGER');
  if (!jdkColumns.includes('vendor')) db.exec('ALTER TABLE build_jdks ADD COLUMN vendor TEXT');
  if (!jdkColumns.includes('arch')) db.exec('ALTER TABLE build_jdks ADD COLUMN arch TEXT');
  if (!jdkColumns.includes('status')) db.exec("ALTER TABLE build_jdks ADD COLUMN status TEXT NOT NULL DEFAULT 'unknown'");
  if (!jdkColumns.includes('status_output')) db.exec('ALTER TABLE build_jdks ADD COLUMN status_output TEXT');
  if (!jdkColumns.includes('last_checked_at')) db.exec('ALTER TABLE build_jdks ADD COLUMN last_checked_at TEXT');

  const backendColumns = getTableColumns(db, 'backend_target_configs');
  if (!backendColumns.includes('environment_id')) db.exec('ALTER TABLE backend_target_configs ADD COLUMN environment_id INTEGER');
  if (!backendColumns.includes('require_nacos_registration')) db.exec('ALTER TABLE backend_target_configs ADD COLUMN require_nacos_registration INTEGER NOT NULL DEFAULT 0');
  if (!backendColumns.includes('server_java_runtime_id')) db.exec('ALTER TABLE backend_target_configs ADD COLUMN server_java_runtime_id INTEGER');
  if (!backendColumns.includes('required_jdk_alias')) {
    db.exec('ALTER TABLE backend_target_configs ADD COLUMN required_jdk_alias TEXT');
    try {
      db.exec(`
        UPDATE backend_target_configs
        SET required_jdk_alias = (
          SELECT name FROM build_jdks WHERE build_jdks.id = backend_target_configs.build_jdk_id
        )
        WHERE build_jdk_id IS NOT NULL AND required_jdk_alias IS NULL
      `);
    } catch (e) {
      console.warn('[Migration] 升级 required_jdk_alias 初始数据失败:', e);
    }
  }

  migrateLegacyBackendTargets(db);
  db.prepare('INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (1, ?, ?)').run('backend-deployment-v1', now());
  db.prepare('INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (2, ?, ?)').run('backend-environments-and-server-root-v2', now());
  db.prepare('INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (3, ?, ?)').run('backend-runtime-jdk-reference-v3', now());
  db.prepare('INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (4, ?, ?)').run('backend-logical-jdk-alias-v4', now());
}

/**
 * 应用 Nginx 外部运行时指纹迁移。
 * @description 保留旧实例为空指纹；若存在半完成迁移产生的重复值，仅保留最早记录的指纹。
 * @param {DatabaseSync} db - 数据库实例
 */
function applyNginxRuntimeFingerprintMigration(db) {
  const columns = getTableColumns(db, 'nginx_instances');
  if (!columns.includes('runtime_fingerprint')) {
    db.exec('ALTER TABLE nginx_instances ADD COLUMN runtime_fingerprint TEXT');
  }
  const duplicates = db.prepare(
    `SELECT server_id, runtime_fingerprint, MIN(id) AS keep_id
     FROM nginx_instances
     WHERE runtime_fingerprint IS NOT NULL AND runtime_fingerprint <> ''
     GROUP BY server_id, runtime_fingerprint
     HAVING COUNT(*) > 1`
  ).all();
  const clearDuplicate = db.prepare(
    `UPDATE nginx_instances SET runtime_fingerprint = NULL
     WHERE server_id = ? AND runtime_fingerprint = ? AND id <> ?`
  );
  duplicates.forEach((item) => clearDuplicate.run(item.server_id, item.runtime_fingerprint, item.keep_id));
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_nginx_instances_server_runtime_fingerprint
     ON nginx_instances(server_id, runtime_fingerprint)
     WHERE runtime_fingerprint IS NOT NULL AND runtime_fingerprint <> ''`
  );
  db.prepare('INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (7, ?, ?)')
    .run('nginx-runtime-fingerprint-v7', now());
}

/**
 * 为全部部署领域表增加账号隔离边界，并使用当前请求上下文填充新记录。
 * @param {DatabaseSync} db 数据库实例
 */
function applyMultiTenantSchemaMigration(db) {
  const tables = [
    'deploy_servers',
    'nginx_runtimes',
    'nginx_instances',
    'build_jdks',
    'deploy_targets',
    'deploy_records',
    'backend_target_configs',
    'server_java_runtimes',
    'deploy_environments',
    'backend_releases',
    'openapi_artifacts',
    'deploy_tasks',
  ];
  for (const tableName of tables) {
    if (!hasTable(db, tableName)) continue;
    if (!getTableColumns(db, tableName).includes('team_id')) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN team_id TEXT NOT NULL DEFAULT 'legacy-team'`);
    }
    const primaryColumn = tableName === 'backend_target_configs' ? 'target_id' : 'id';
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${tableName}_team ON ${tableName}(team_id, ${primaryColumn})`);
    db.exec(`DROP TRIGGER IF EXISTS trg_${tableName}_assign_team`);
  }
  const inheritedTeamTriggers = [
    ['nginx_runtimes', 'id', 'server_id', 'deploy_servers'],
    ['nginx_instances', 'id', 'server_id', 'deploy_servers'],
    ['deploy_targets', 'id', 'server_id', 'deploy_servers'],
    ['server_java_runtimes', 'id', 'server_id', 'deploy_servers'],
    ['deploy_records', 'id', 'target_id', 'deploy_targets'],
    ['backend_target_configs', 'target_id', 'target_id', 'deploy_targets'],
    ['backend_releases', 'id', 'target_id', 'deploy_targets'],
    ['openapi_artifacts', 'id', 'target_id', 'deploy_targets'],
    ['deploy_tasks', 'id', 'target_id', 'deploy_targets'],
  ];
  for (const [tableName, primaryColumn, foreignColumn, parentTable] of inheritedTeamTriggers) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_${tableName}_inherit_team
      AFTER INSERT ON ${tableName}
      BEGIN
        UPDATE ${tableName}
        SET team_id = (SELECT team_id FROM ${parentTable} WHERE id = NEW.${foreignColumn})
        WHERE ${primaryColumn} = NEW.${primaryColumn};
      END
    `);
  }
  db.prepare('INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (5, ?, ?)')
    .run('multi-user-team-boundary-v5', now());
}

/**
 * 应用灾备一期数据迁移：中央库异地备份配置表与 Nginx 配置中央快照表（幂等）。
 * @param {DatabaseSync} db 数据库实例
 */
function applyDisasterRecoverySchemaMigration(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS central_backup_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      server_id INTEGER,
      remote_dir TEXT NOT NULL DEFAULT '/bak/wangyancong-yuyan',
      enabled INTEGER NOT NULL DEFAULT 0,
      last_run_at TEXT,
      last_status TEXT NOT NULL DEFAULT '',
      last_trigger TEXT,
      last_file_name TEXT,
      last_file_size INTEGER,
      last_sha256 TEXT,
      last_error TEXT,
      last_duration_ms INTEGER,
      last_success_at TEXT,
      last_patrol_json TEXT,
      last_operator TEXT,
      updated_by TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS nginx_config_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER NOT NULL,
      instance_id INTEGER,
      target_id INTEGER,
      file_path TEXT NOT NULL,
      content TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL,
      source TEXT NOT NULL,
      cert_info_json TEXT,
      team_id TEXT NOT NULL DEFAULT 'legacy-team',
      updated_at TEXT NOT NULL,
      updated_by TEXT,
      UNIQUE(server_id, file_path)
    );
  `);

  const backupColumns = getTableColumns(db, 'central_backup_settings');
  const backupExtraColumns = [
    ['server_id', 'INTEGER'],
    ['remote_dir', "TEXT NOT NULL DEFAULT '/bak/wangyancong-yuyan'"],
    ['enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_run_at', 'TEXT'],
    ['last_status', "TEXT NOT NULL DEFAULT ''"],
    ['last_trigger', 'TEXT'],
    ['last_file_name', 'TEXT'],
    ['last_file_size', 'INTEGER'],
    ['last_sha256', 'TEXT'],
    ['last_error', 'TEXT'],
    ['last_duration_ms', 'INTEGER'],
    ['last_success_at', 'TEXT'],
    ['last_success_destination_json', 'TEXT'],
    ['last_run_id', 'TEXT'],
    ['last_patrol_json', 'TEXT'],
    ['last_operator', 'TEXT'],
    ['updated_by', 'TEXT'],
    ['updated_at', 'TEXT'],
  ];
  for (const [colName, colType] of backupExtraColumns) {
    if (!backupColumns.includes(colName)) {
      db.exec(`ALTER TABLE central_backup_settings ADD COLUMN ${colName} ${colType}`);
    }
  }
  db.prepare(
    `INSERT OR IGNORE INTO central_backup_settings (id, remote_dir, enabled, last_status)
     VALUES (1, '/bak/wangyancong-yuyan', 0, '')`
  ).run();

  const snapshotColumns = getTableColumns(db, 'nginx_config_snapshots');
  const snapshotExtraColumns = [
    ['instance_id', 'INTEGER'],
    ['target_id', 'INTEGER'],
    ['cert_info_json', 'TEXT'],
    ['revision', 'INTEGER NOT NULL DEFAULT 0'],
    ['team_id', "TEXT NOT NULL DEFAULT 'legacy-team'"],
    ['updated_by', 'TEXT'],
  ];
  for (const [colName, colType] of snapshotExtraColumns) {
    if (!snapshotColumns.includes(colName)) {
      db.exec(`ALTER TABLE nginx_config_snapshots ADD COLUMN ${colName} ${colType}`);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_nginx_config_snapshots_team_server ON nginx_config_snapshots(team_id, server_id)');
}

/**
 * 应用前端多环境发布编排数据迁移（v8，幂等）。
 * @description 创建编排链路表、阶段节点表、单项目例外覆盖表、批量晋级批次表，
 * 并为 deploy_targets / deploy_records 增量扩展托管与晋级追溯字段。
 * @param {DatabaseSync} db 数据库实例
 */
function applyPromotionPipelineSchemaMigration(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS deploy_pipelines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id TEXT NOT NULL DEFAULT 'legacy-team',
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_deploy_pipelines_team ON deploy_pipelines(team_id, id DESC);

    CREATE TABLE IF NOT EXISTS deploy_pipeline_stages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id TEXT NOT NULL DEFAULT 'legacy-team',
      pipeline_id INTEGER NOT NULL,
      stage_order INTEGER NOT NULL,
      env_label TEXT NOT NULL,
      server_id INTEGER NOT NULL,
      anchor_target_id INTEGER NOT NULL,
      sync_mode TEXT NOT NULL DEFAULT 'artifactSync',
      auto_sync INTEGER NOT NULL DEFAULT 0,
      pos_x REAL,
      pos_y REAL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(pipeline_id, stage_order),
      FOREIGN KEY(pipeline_id) REFERENCES deploy_pipelines(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_deploy_pipeline_stages_team_pipeline ON deploy_pipeline_stages(team_id, pipeline_id, stage_order ASC);
    CREATE INDEX IF NOT EXISTS idx_deploy_pipeline_stages_anchor ON deploy_pipeline_stages(team_id, anchor_target_id);
    CREATE INDEX IF NOT EXISTS idx_deploy_pipeline_stages_server ON deploy_pipeline_stages(team_id, server_id);

    CREATE TABLE IF NOT EXISTS deploy_pipeline_overrides (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id TEXT NOT NULL DEFAULT 'legacy-team',
      pipeline_id INTEGER NOT NULL,
      source_target_id INTEGER NOT NULL,
      to_stage_id INTEGER NOT NULL,
      target_id INTEGER,
      sync_mode TEXT NOT NULL DEFAULT '',
      auto_sync TEXT NOT NULL DEFAULT '',
      excluded INTEGER NOT NULL DEFAULT 0,
      custom_relative_path TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(pipeline_id, source_target_id, to_stage_id),
      FOREIGN KEY(pipeline_id) REFERENCES deploy_pipelines(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_deploy_pipeline_overrides_team_pipeline ON deploy_pipeline_overrides(team_id, pipeline_id);

    CREATE TABLE IF NOT EXISTS deploy_promotion_batches (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL DEFAULT 'legacy-team',
      pipeline_id INTEGER NOT NULL,
      from_stage_id INTEGER NOT NULL,
      to_stage_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      operator TEXT NOT NULL DEFAULT '',
      items_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_deploy_promotion_batches_team_pipeline ON deploy_promotion_batches(team_id, pipeline_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS deploy_auto_sync_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id TEXT NOT NULL DEFAULT 'legacy-team',
      pipeline_id INTEGER NOT NULL,
      to_stage_id INTEGER NOT NULL,
      source_target_id INTEGER NOT NULL,
      source_record_id INTEGER NOT NULL,
      downstream_target_id INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      trigger_kind TEXT NOT NULL DEFAULT '',
      prior_status TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      batch_id TEXT NOT NULL DEFAULT '',
      error_code TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      trigger_operator TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT NOT NULL DEFAULT '',
      UNIQUE(pipeline_id, to_stage_id, source_target_id, source_record_id)
    );
    CREATE INDEX IF NOT EXISTS idx_deploy_auto_sync_runs_team_stage ON deploy_auto_sync_runs(team_id, pipeline_id, to_stage_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_deploy_auto_sync_runs_team_target ON deploy_auto_sync_runs(team_id, pipeline_id, to_stage_id, source_target_id, created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS deploy_auto_sync_reconcile_leases (
      lock_key TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  const autoSyncRunColumns = getTableColumns(db, 'deploy_auto_sync_runs');
  if (!autoSyncRunColumns.includes('trigger_kind')) {
    db.exec("ALTER TABLE deploy_auto_sync_runs ADD COLUMN trigger_kind TEXT NOT NULL DEFAULT ''");
  }
  if (!autoSyncRunColumns.includes('prior_status')) {
    db.exec("ALTER TABLE deploy_auto_sync_runs ADD COLUMN prior_status TEXT NOT NULL DEFAULT ''");
  }

  const stageColumns = getTableColumns(db, 'deploy_pipeline_stages');
  if (!stageColumns.includes('pos_x')) {
    db.exec('ALTER TABLE deploy_pipeline_stages ADD COLUMN pos_x REAL');
  }
  if (!stageColumns.includes('pos_y')) {
    db.exec('ALTER TABLE deploy_pipeline_stages ADD COLUMN pos_y REAL');
  }
  if (!stageColumns.includes('scope_mode')) {
    db.exec("ALTER TABLE deploy_pipeline_stages ADD COLUMN scope_mode TEXT NOT NULL DEFAULT 'anchor'");
  }
  if (!stageColumns.includes('base_deploy_root')) {
    db.exec("ALTER TABLE deploy_pipeline_stages ADD COLUMN base_deploy_root TEXT NOT NULL DEFAULT ''");
  }
  if (!stageColumns.includes('nginx_instance_id')) {
    db.exec('ALTER TABLE deploy_pipeline_stages ADD COLUMN nginx_instance_id INTEGER');
  }
  if (!stageColumns.includes('auto_sync')) {
    db.exec('ALTER TABLE deploy_pipeline_stages ADD COLUMN auto_sync INTEGER NOT NULL DEFAULT 0');
  }

  const overrideColumns = getTableColumns(db, 'deploy_pipeline_overrides');
  if (!overrideColumns.includes('custom_deploy_root')) {
    db.exec("ALTER TABLE deploy_pipeline_overrides ADD COLUMN custom_deploy_root TEXT NOT NULL DEFAULT ''");
  }
  if (!overrideColumns.includes('auto_sync')) {
    db.exec("ALTER TABLE deploy_pipeline_overrides ADD COLUMN auto_sync TEXT NOT NULL DEFAULT ''");
  }

  const targetColumns = getTableColumns(db, 'deploy_targets');
  if (!targetColumns.includes('managed_by_pipeline_id')) {
    db.exec('ALTER TABLE deploy_targets ADD COLUMN managed_by_pipeline_id INTEGER');
  }
  if (!targetColumns.includes('origin_target_id')) {
    db.exec('ALTER TABLE deploy_targets ADD COLUMN origin_target_id INTEGER');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_deploy_targets_managed_pipeline ON deploy_targets(team_id, managed_by_pipeline_id)');

  const recordColumns = getTableColumns(db, 'deploy_records');
  if (!recordColumns.includes('promotion_pipeline_id')) {
    db.exec('ALTER TABLE deploy_records ADD COLUMN promotion_pipeline_id INTEGER');
  }
  if (!recordColumns.includes('promotion_from_record_id')) {
    db.exec('ALTER TABLE deploy_records ADD COLUMN promotion_from_record_id INTEGER');
  }
  if (!recordColumns.includes('promotion_from_target_id')) {
    db.exec('ALTER TABLE deploy_records ADD COLUMN promotion_from_target_id INTEGER');
  }
  if (!recordColumns.includes('promotion_mode')) {
    db.exec("ALTER TABLE deploy_records ADD COLUMN promotion_mode TEXT NOT NULL DEFAULT ''");
  }

  db.prepare('INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (8, ?, ?)')
    .run('deploy-promotion-pipelines-v8', now());
}

/**
 * 为发布历史高频查询补齐复合索引（幂等，可重复执行）。
 * @description
 * - team_started：覆盖「共享工作区 + 时间倒序分页」的默认列表查询，避免全表扫描后排序；
 * - target_status_started：覆盖每页逐目标查询「当前生效成功版本」的子查询。
 * @param {DatabaseSync} db 数据库实例
 */
function ensureDeployRecordQueryIndexes(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_deploy_records_team_started ON deploy_records(team_id, started_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_deploy_records_target_status_started ON deploy_records(target_id, status, started_at DESC, id DESC);
  `);
}

/**
 * 规范化每个团队的服务器排序值，兼容升级前没有排序字段的历史数据。
 * @param {DatabaseSync} db 数据库实例
 * @param {boolean} manageTransaction 是否由当前方法管理事务
 */
function normalizeServerSortOrder(db, manageTransaction = true) {
  const rows = db
    .prepare(
      `SELECT id, team_id
       FROM deploy_servers
       ORDER BY team_id ASC,
                CASE WHEN sort_order > 0 THEN 0 ELSE 1 END ASC,
                sort_order ASC,
                updated_at DESC,
                id DESC`
    )
    .all();
  if (!rows.length) return;

  const update = db.prepare('UPDATE deploy_servers SET sort_order = ? WHERE id = ? AND team_id = ?');
  let activeTeamId = '';
  let sortOrder = 0;
  if (manageTransaction) db.exec('BEGIN');
  try {
    rows.forEach((row) => {
      if (row.team_id !== activeTeamId) {
        activeTeamId = row.team_id;
        sortOrder = 0;
      }
      sortOrder += 1;
      update.run(sortOrder, Number(row.id), row.team_id);
    });
    if (manageTransaction) db.exec('COMMIT');
  } catch (error) {
    if (manageTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * 原子合并历史账号部署空间，并将绑定 teamId 的凭据换绑到共享工作区。
 * @param {DatabaseSync} db 数据库实例
 * @returns {{ migratedRows: Record<string, number>; reencryptedCredentials: number }} 迁移统计
 */
function applySharedDeployWorkspaceMigration(db) {
  const migratedRows = {};
  let reencryptedCredentials = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const serverRows = db
      .prepare('SELECT id, team_id, encrypted_secret FROM deploy_servers WHERE team_id <> ?')
      .all(SHARED_DEPLOY_WORKSPACE_ID);
    const updateServerCredential = db.prepare(
      'UPDATE deploy_servers SET encrypted_secret = ? WHERE id = ? AND team_id = ?',
    );
    for (const row of serverRows) {
      const credential = decryptCredential(row.encrypted_secret, row.team_id);
      updateServerCredential.run(
        encryptCredential(credential, SHARED_DEPLOY_WORKSPACE_ID),
        Number(row.id),
        row.team_id,
      );
      reencryptedCredentials += 1;
    }

    const environmentRows = db
      .prepare('SELECT id, team_id, encrypted_nacos_secret FROM deploy_environments WHERE team_id <> ?')
      .all(SHARED_DEPLOY_WORKSPACE_ID);
    const updateEnvironmentCredential = db.prepare(
      'UPDATE deploy_environments SET encrypted_nacos_secret = ? WHERE id = ? AND team_id = ?',
    );
    for (const row of environmentRows) {
      if (!row.encrypted_nacos_secret) continue;
      const credential = decryptCredential(row.encrypted_nacos_secret, row.team_id);
      updateEnvironmentCredential.run(
        encryptCredential(credential, SHARED_DEPLOY_WORKSPACE_ID),
        Number(row.id),
        row.team_id,
      );
      reencryptedCredentials += 1;
    }

    if (hasTable(db, 'backend_target_configs')) {
      db.exec(`
        UPDATE backend_target_configs
        SET required_jdk_alias = COALESCE(
              NULLIF(required_jdk_alias, ''),
              (SELECT name FROM build_jdks WHERE build_jdks.id = backend_target_configs.build_jdk_id),
              ''
            ),
            build_jdk_id = NULL
        WHERE build_jdk_id IS NOT NULL
      `);
    }
    if (hasTable(db, 'deploy_targets') && getTableColumns(db, 'deploy_targets').includes('jdk_id')) {
      db.prepare('UPDATE deploy_targets SET jdk_id = NULL WHERE jdk_id IS NOT NULL').run();
    }

    for (const tableName of SHARED_DEPLOY_WORKSPACE_TABLES) {
      if (!hasTable(db, tableName) || !getTableColumns(db, tableName).includes('team_id')) continue;
      const result = db.prepare(`UPDATE ${tableName} SET team_id = ? WHERE team_id <> ?`)
        .run(SHARED_DEPLOY_WORKSPACE_ID, SHARED_DEPLOY_WORKSPACE_ID);
      migratedRows[tableName] = Number(result.changes || 0);
    }
    if (hasTable(db, 'central_target_locks')) {
      db.prepare('DELETE FROM central_target_locks').run();
    }
    normalizeServerSortOrder(db, false);
    db.prepare('INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (6, ?, ?)')
      .run('shared-central-deploy-workspace-v6', now());
    db.exec('COMMIT');
    return { migratedRows, reencryptedCredentials };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * 收口上一个服务进程遗留的运行态任务和发布记录。
 * @description 进程退出后内存任务无法恢复，若不主动收口，发布历史和中央操作会永久显示执行中。
 * @param {DatabaseSync} db 数据库实例
 * @returns {Promise<void>}
 */
async function reconcileInterruptedDeployExecutions(db) {
  const interruptedAt = now();
  const hasTargetLeases = hasTable(db, 'central_target_locks');
  const withoutLiveLease = (targetId) => hasTargetLeases
    ? ` AND NOT EXISTS (SELECT 1 FROM central_target_locks lease WHERE lease.target_id = ${targetId} AND lease.expires_at > '${interruptedAt}')`
    : '';
  const runningRecords = db
    .prepare(`SELECT id, logs, log_path, release_state FROM deploy_records WHERE status = 'running'${withoutLiveLease('deploy_records.target_id')}`)
    .all();

  for (const row of runningRecords) {
    const storedLogs = await readRecordLogs(row);
    const logs = Array.isArray(storedLogs) ? storedLogs : [];
    const alreadyEffective = row.release_state === RECORD_RELEASE_STATES.effective;
    logs.push({
      level: 'warn',
      message: alreadyEffective ? DEPLOY_RECONCILED_LOG_MESSAGE : DEPLOY_INTERRUPTED_LOG_MESSAGE,
      stage: 'interrupted',
      timestamp: interruptedAt,
    });

    let logPath = row.log_path || '';
    let inlineLogs = JSON.stringify(logs);
    try {
      logPath = await writeRecordLogs(row.id, logs);
      inlineLogs = '[]';
    } catch (error) {
      console.warn(`[deploy-store] 写入中断发布记录 #${row.id} 的恢复日志失败:`, error);
    }

    if (alreadyEffective) {
      db.prepare(
        `UPDATE deploy_records
         SET status = 'success', release_state = ?, release_state_at = ?, logs = ?, log_path = ?, finished_at = ?, error_summary = NULL
         WHERE id = ? AND status = 'running' AND release_state = ?`
      ).run(RECORD_RELEASE_STATES.reconciled, interruptedAt, inlineLogs, logPath, interruptedAt, Number(row.id), RECORD_RELEASE_STATES.effective);
      continue;
    }
    db.prepare(
      `UPDATE deploy_records
       SET status = 'stopped', logs = ?, log_path = ?, finished_at = ?
       WHERE id = ? AND status = 'running'`
    ).run(inlineLogs, logPath, interruptedAt, Number(row.id));
  }

  db.prepare(
    `UPDATE deploy_tasks
     SET status = 'interrupted', error = ?, heartbeat_at = ?, finished_at = ?
     WHERE status IN ('queued', 'running')${withoutLiveLease('deploy_tasks.target_id')}`
  ).run(DEPLOY_INTERRUPTED_LOG_MESSAGE, interruptedAt, interruptedAt);

  if (hasTargetLeases) {
    db.prepare('DELETE FROM central_target_locks WHERE expires_at <= ?').run(interruptedAt);
  }

  db.prepare(
    `UPDATE backend_target_configs
     SET service_status = 'unknown', last_status_output = ?, last_status_at = ?, updated_at = ?
     WHERE service_status IN ('deploying', 'starting', 'stopping')${withoutLiveLease('backend_target_configs.target_id')}`
  ).run(DEPLOY_INTERRUPTED_LOG_MESSAGE, interruptedAt, interruptedAt);

  if (hasTable(db, 'artifact_jobs')) {
    if (hasTable(db, 'central_agent_operations')) {
      db.prepare(
        `UPDATE central_agent_operations
         SET status = 'failed', error_json = ?, updated_at = ?
         WHERE id IN (
           SELECT operation_id FROM artifact_jobs WHERE status IN ('queued', 'running')${withoutLiveLease('artifact_jobs.target_id')}
         ) AND status IN ('queued', 'running')`
      ).run(CENTRAL_DEPLOY_INTERRUPTED_ERROR, interruptedAt);
    }

    db.prepare(
      `UPDATE artifact_jobs
       SET status = 'failed', error_json = ?, updated_at = ?
       WHERE status IN ('queued', 'running')${withoutLiveLease('artifact_jobs.target_id')}`
    ).run(CENTRAL_DEPLOY_INTERRUPTED_ERROR, interruptedAt);
  }

  // 服务重启时收口残留的中央库备份运行态，避免界面长期卡在「执行中」（不动配置 updated_at）
  if (hasTable(db, 'central_backup_settings')) {
    db.prepare(
      `UPDATE central_backup_settings
       SET last_status = 'failed', last_error = '服务重启中断'
       WHERE last_status = 'running'`
    ).run();
  }

  // 服务重启时将未到达终态的自动同步记录收口为 interrupted，并保留中断前状态（prior_status）供启动对账区分恢复策略
  if (hasTable(db, 'deploy_auto_sync_runs')) {
    const hasPriorStatus = getTableColumns(db, 'deploy_auto_sync_runs').includes('prior_status');
    db.prepare(
      `UPDATE deploy_auto_sync_runs
       SET ${hasPriorStatus ? 'prior_status = status,' : ''}
           status = 'interrupted',
           error_code = 'service_restarted',
           last_error = CASE WHEN last_error <> '' THEN last_error ELSE '雨燕服务重启，自动同步任务已中断' END,
           updated_at = ?,
           finished_at = ?
       WHERE status IN ('pending', 'running', 'retry_wait')`
    ).run(interruptedAt, interruptedAt);
  }

  if (hasTable(db, 'deploy_auto_sync_reconcile_leases')) {
    db.prepare('DELETE FROM deploy_auto_sync_reconcile_leases WHERE expires_at <= ?').run(interruptedAt);
  }
}

/**
 * 获取数据库实例
 * @returns {DatabaseSync} SQLite 数据库实例
 */
export async function getDeployDb() {
  if (dbInstance) return dbInstance;
  await fs.mkdir(DEPLOY_DATA_DIR, { recursive: true });
  dbInstance = new DatabaseSync(DEPLOY_DB_PATH);
  /** 锁竞争时最多等待 5 秒，避免 MCP、脚本等其他连接短暂写入时直接报 SQLITE_BUSY */
  dbInstance.exec('PRAGMA busy_timeout = 5000');
  await backupDeployDbBeforeBackendMigration(dbInstance);
  dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS deploy_servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 22,
      username TEXT NOT NULL,
      auth_type TEXT NOT NULL,
      encrypted_secret TEXT NOT NULL,
      use_sudo INTEGER NOT NULL DEFAULT 0,
      default_deploy_root TEXT,
      default_backend_root TEXT,
      default_nginx_conf_path TEXT,
      nginx_work_dir TEXT,
      nginx_test_command TEXT,
      nginx_reload_command TEXT,
      default_nginx_instance_id INTEGER,
      remark TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS nginx_runtimes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER NOT NULL UNIQUE,
      base_root TEXT NOT NULL,
      nginx_root TEXT NOT NULL,
      html_root TEXT NOT NULL,
      sites_dir TEXT NOT NULL,
      logs_dir TEXT NOT NULL,
      script_path TEXT NOT NULL,
      port_start INTEGER NOT NULL DEFAULT 8080,
      use_sudo INTEGER NOT NULL DEFAULT 0,
      runtime_version TEXT,
      package_sha256 TEXT,
      status TEXT NOT NULL DEFAULT 'unknown',
      status_output TEXT,
      initialized_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(server_id) REFERENCES deploy_servers(id)
    );

    CREATE TABLE IF NOT EXISTS nginx_instances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      instance_type TEXT NOT NULL DEFAULT 'external',
      runtime_fingerprint TEXT,
      default_deploy_root TEXT,
      default_nginx_conf_path TEXT,
      nginx_work_dir TEXT,
      nginx_test_command TEXT,
      nginx_reload_command TEXT,
      base_root TEXT,
      nginx_root TEXT,
      html_root TEXT,
      sites_dir TEXT,
      logs_dir TEXT,
      script_path TEXT,
      port_start INTEGER NOT NULL DEFAULT 8080,
      use_sudo INTEGER NOT NULL DEFAULT 0,
      runtime_version TEXT,
      package_sha256 TEXT,
      package_variant TEXT,
      status TEXT NOT NULL DEFAULT 'unknown',
      status_output TEXT,
      initialized_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(server_id) REFERENCES deploy_servers(id)
    );

    CREATE TABLE IF NOT EXISTS build_jdks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      home_path TEXT NOT NULL,
      java_version TEXT,
      major_version INTEGER,
      vendor TEXT,
      arch TEXT,
      status TEXT NOT NULL DEFAULT 'unknown',
      status_output TEXT,
      last_checked_at TEXT,
      remark TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deploy_targets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      project_source TEXT NOT NULL DEFAULT 'ops',
      project_name TEXT NOT NULL,
      project_description TEXT,
      project_path TEXT NOT NULL,
      repository_url TEXT NOT NULL,
      default_branch TEXT NOT NULL DEFAULT '',
      env_name TEXT NOT NULL,
      application_kind TEXT NOT NULL DEFAULT '',
      server_id INTEGER NOT NULL,
      nginx_instance_id INTEGER,
      deploy_root TEXT NOT NULL,
      nginx_conf_path TEXT NOT NULL,
      nginx_site_managed INTEGER NOT NULL DEFAULT 0,
      listen_port INTEGER,
      server_name TEXT,
      enable_nginx_test INTEGER NOT NULL DEFAULT 0,
      enable_nginx_reload INTEGER NOT NULL DEFAULT 0,
      install_command TEXT NOT NULL,
      build_command TEXT NOT NULL,
      build_memory_mb INTEGER NOT NULL DEFAULT 0,
      build_peak_mb INTEGER NOT NULL DEFAULT 0,
      artifact_dir TEXT NOT NULL DEFAULT 'dist',
      preserve_sub_dirs TEXT NOT NULL DEFAULT '',
      upload_strategy TEXT NOT NULL DEFAULT 'overlayKeepAssets',
      backup_keep_count INTEGER,
      backup_max_size_mb INTEGER,
      backup_ttl_days INTEGER,
      hashed_asset_dirs TEXT,
      state_root TEXT NOT NULL DEFAULT '',
      visit_url TEXT,
      remark TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      project_type TEXT NOT NULL DEFAULT 'frontend',
      jdk_id INTEGER,
      stop_command TEXT,
      start_command TEXT,
      health_check_url TEXT,
      cleanup_confirmed_fingerprint TEXT,
      cleanup_confirmed_at TEXT,
      cleanup_confirmed_by TEXT,
      cleanup_confirmed_scope TEXT,
      FOREIGN KEY(server_id) REFERENCES deploy_servers(id)
    );

    CREATE TABLE IF NOT EXISTS deploy_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_id INTEGER NOT NULL,
      project_id INTEGER NOT NULL,
      project_name TEXT NOT NULL,
      env_name TEXT NOT NULL,
      branch TEXT NOT NULL,
      commit_sha TEXT,
      commit_message TEXT,
      commit_author TEXT,
      status TEXT NOT NULL,
      release_path TEXT,
      backup_path TEXT,
      action TEXT NOT NULL DEFAULT 'deploy',
      source_record_id INTEGER,
      restored_record_id INTEGER,
      backup_record_id INTEGER,
      logs TEXT NOT NULL DEFAULT '[]',
      log_path TEXT,
      operator TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(target_id) REFERENCES deploy_targets(id)
    );

    CREATE INDEX IF NOT EXISTS idx_deploy_records_project_started ON deploy_records(project_id, started_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_deploy_records_target_started ON deploy_records(target_id, started_at DESC, id DESC);
  `);
  const serverColumns = getTableColumns(dbInstance, 'deploy_servers');
  if (!serverColumns.includes('default_deploy_root')) {
    dbInstance.exec('ALTER TABLE deploy_servers ADD COLUMN default_deploy_root TEXT');
  }
  if (!serverColumns.includes('default_backend_root')) {
    dbInstance.exec('ALTER TABLE deploy_servers ADD COLUMN default_backend_root TEXT');
  }
  if (!serverColumns.includes('default_nginx_conf_path')) {
    dbInstance.exec('ALTER TABLE deploy_servers ADD COLUMN default_nginx_conf_path TEXT');
  }
  if (!serverColumns.includes('nginx_work_dir')) {
    dbInstance.exec('ALTER TABLE deploy_servers ADD COLUMN nginx_work_dir TEXT');
  }
  if (!serverColumns.includes('nginx_test_command')) {
    dbInstance.exec("ALTER TABLE deploy_servers ADD COLUMN nginx_test_command TEXT DEFAULT 'nginx -t'");
  }
  if (!serverColumns.includes('nginx_reload_command')) {
    dbInstance.exec("ALTER TABLE deploy_servers ADD COLUMN nginx_reload_command TEXT DEFAULT 'nginx -s reload'");
  }
  if (!serverColumns.includes('default_nginx_instance_id')) {
    dbInstance.exec('ALTER TABLE deploy_servers ADD COLUMN default_nginx_instance_id INTEGER');
  }
  if (!serverColumns.includes('sort_order')) {
    dbInstance.exec('ALTER TABLE deploy_servers ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
  }
  // #47：SSH 主机指纹（只记录、变化时自动更新）与连接状态。
  if (!serverColumns.includes('host_key_sha256')) {
    dbInstance.exec('ALTER TABLE deploy_servers ADD COLUMN host_key_sha256 TEXT');
  }
  if (!serverColumns.includes('connection_status')) {
    dbInstance.exec("ALTER TABLE deploy_servers ADD COLUMN connection_status TEXT NOT NULL DEFAULT 'unknown'");
  }
  if (!serverColumns.includes('connection_checked_at')) {
    dbInstance.exec('ALTER TABLE deploy_servers ADD COLUMN connection_checked_at TEXT');
  }
  if (!serverColumns.includes('connection_error')) {
    dbInstance.exec('ALTER TABLE deploy_servers ADD COLUMN connection_error TEXT');
  }
  dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS server_host_key_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id TEXT,
      server_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      previous_sha256 TEXT,
      next_sha256 TEXT,
      operator TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_server_host_key_events_server ON server_host_key_events(server_id, id DESC);
  `);
  const targetColumns = getTableColumns(dbInstance, 'deploy_targets');
  if (!targetColumns.includes('project_description')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN project_description TEXT');
  }
  if (!targetColumns.includes('project_source')) {
    dbInstance.exec("ALTER TABLE deploy_targets ADD COLUMN project_source TEXT NOT NULL DEFAULT 'ops'");
  }
  if (!targetColumns.includes('enable_nginx_test')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN enable_nginx_test INTEGER NOT NULL DEFAULT 0');
  }
  if (!targetColumns.includes('enable_nginx_reload')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN enable_nginx_reload INTEGER NOT NULL DEFAULT 0');
  }
  if (!targetColumns.includes('preserve_sub_dirs')) {
    dbInstance.exec("ALTER TABLE deploy_targets ADD COLUMN preserve_sub_dirs TEXT NOT NULL DEFAULT ''");
  }
  if (!targetColumns.includes('application_kind')) {
    dbInstance.exec("ALTER TABLE deploy_targets ADD COLUMN application_kind TEXT NOT NULL DEFAULT ''");
  }
  if (!targetColumns.includes('upload_strategy')) {
    dbInstance.exec("ALTER TABLE deploy_targets ADD COLUMN upload_strategy TEXT NOT NULL DEFAULT 'overlayKeepAssets'");
  }
  if (!targetColumns.includes('nginx_site_managed')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN nginx_site_managed INTEGER NOT NULL DEFAULT 0');
  }
  if (!targetColumns.includes('listen_port')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN listen_port INTEGER');
  }
  if (!targetColumns.includes('server_name')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN server_name TEXT');
  }
  if (!targetColumns.includes('nginx_instance_id')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN nginx_instance_id INTEGER');
  }
  if (!targetColumns.includes('remark')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN remark TEXT');
  }
  if (!targetColumns.includes('project_type')) {
    dbInstance.exec("ALTER TABLE deploy_targets ADD COLUMN project_type TEXT NOT NULL DEFAULT 'frontend'");
  }
  if (!targetColumns.includes('jdk_id')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN jdk_id INTEGER');
  }
  if (!targetColumns.includes('stop_command')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN stop_command TEXT');
  }
  if (!targetColumns.includes('start_command')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN start_command TEXT');
  }
  if (!targetColumns.includes('health_check_url')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN health_check_url TEXT');
  }
  if (!targetColumns.includes('build_memory_mb')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN build_memory_mb INTEGER NOT NULL DEFAULT 0');
  }
  if (!targetColumns.includes('build_peak_mb')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN build_peak_mb INTEGER NOT NULL DEFAULT 0');
  }
  if (!targetColumns.includes('cleanup_confirmed_fingerprint')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN cleanup_confirmed_fingerprint TEXT');
  }
  if (!targetColumns.includes('cleanup_confirmed_at')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN cleanup_confirmed_at TEXT');
  }
  if (!targetColumns.includes('cleanup_confirmed_by')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN cleanup_confirmed_by TEXT');
  }
  if (!targetColumns.includes('cleanup_confirmed_scope')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN cleanup_confirmed_scope TEXT');
  }
  if (!targetColumns.includes('backup_keep_count')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN backup_keep_count INTEGER');
  }
  if (!targetColumns.includes('backup_max_size_mb')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN backup_max_size_mb INTEGER');
  }
  if (!targetColumns.includes('backup_ttl_days')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN backup_ttl_days INTEGER');
  }
  if (!targetColumns.includes('hashed_asset_dirs')) {
    dbInstance.exec('ALTER TABLE deploy_targets ADD COLUMN hashed_asset_dirs TEXT');
  }
  if (!targetColumns.includes('state_root')) {
    dbInstance.exec("ALTER TABLE deploy_targets ADD COLUMN state_root TEXT NOT NULL DEFAULT ''");
  }
  const runtimeColumns = getTableColumns(dbInstance, 'nginx_runtimes');
  if (!runtimeColumns.includes('package_variant')) {
    dbInstance.exec('ALTER TABLE nginx_runtimes ADD COLUMN package_variant TEXT');
  }
  const nginxInstanceColumns = getTableColumns(dbInstance, 'nginx_instances');
  if (!nginxInstanceColumns.includes('runtime_fingerprint')) {
    dbInstance.exec('ALTER TABLE nginx_instances ADD COLUMN runtime_fingerprint TEXT');
  }
  if (!nginxInstanceColumns.includes('config_check_status')) {
    dbInstance.exec("ALTER TABLE nginx_instances ADD COLUMN config_check_status TEXT NOT NULL DEFAULT ''");
  }
  migrateLegacyNginxInstances(dbInstance);
  const recordColumns = getTableColumns(dbInstance, 'deploy_records');
  if (!recordColumns.includes('log_path')) {
    dbInstance.exec('ALTER TABLE deploy_records ADD COLUMN log_path TEXT');
  }
  if (!recordColumns.includes('commit_message')) {
    dbInstance.exec('ALTER TABLE deploy_records ADD COLUMN commit_message TEXT');
  }
  if (!recordColumns.includes('commit_author')) {
    dbInstance.exec('ALTER TABLE deploy_records ADD COLUMN commit_author TEXT');
  }
  if (!recordColumns.includes('commit_meta_checked_at')) {
    dbInstance.exec('ALTER TABLE deploy_records ADD COLUMN commit_meta_checked_at TEXT');
  }
  // 发布 / 回滚的「不可逆分界点」标记：reload 成功即记 effective，接管或中断恢复时据此补记为成功；
  // reload 执行中丢失租约记 reload_unknown。旧数据默认为空字符串，语义与以前完全一致（幂等：列已存在则跳过）。
  if (!recordColumns.includes('release_state')) {
    dbInstance.exec("ALTER TABLE deploy_records ADD COLUMN release_state TEXT NOT NULL DEFAULT ''");
  }
  if (!recordColumns.includes('release_state_at')) {
    dbInstance.exec('ALTER TABLE deploy_records ADD COLUMN release_state_at TEXT');
  }
  const hadRecordActionColumn = recordColumns.includes('action');
  if (!hadRecordActionColumn) {
    dbInstance.exec("ALTER TABLE deploy_records ADD COLUMN action TEXT NOT NULL DEFAULT 'deploy'");
  }
  if (!recordColumns.includes('source_record_id')) {
    dbInstance.exec('ALTER TABLE deploy_records ADD COLUMN source_record_id INTEGER');
  }
  if (!recordColumns.includes('restored_record_id')) {
    dbInstance.exec('ALTER TABLE deploy_records ADD COLUMN restored_record_id INTEGER');
  }
  if (!recordColumns.includes('backup_record_id')) {
    dbInstance.exec('ALTER TABLE deploy_records ADD COLUMN backup_record_id INTEGER');
  }
  if (!recordColumns.includes('target_snapshot_json')) {
    dbInstance.exec('ALTER TABLE deploy_records ADD COLUMN target_snapshot_json TEXT');
  }
  if (!recordColumns.includes('error_summary')) {
    // #43 P2-2：失败根因（精简 JSON），发布记录列表直接展示
    dbInstance.exec('ALTER TABLE deploy_records ADD COLUMN error_summary TEXT');
  }
  normalizeDeployRecordVersionFields(dbInstance, { inferLegacyAction: !hadRecordActionColumn });
  applyBackendSchemaMigration(dbInstance);
  applyNginxRuntimeFingerprintMigration(dbInstance);
  await backupDeployDbBeforeMultiTenantMigration(dbInstance);
  applyMultiTenantSchemaMigration(dbInstance);
  applyDisasterRecoverySchemaMigration(dbInstance);
  applyPromotionPipelineSchemaMigration(dbInstance);
  ensureDeployRecordQueryIndexes(dbInstance);
  normalizeServerSortOrder(dbInstance);
  migrateExternalNginxSiteManagedTargets(dbInstance);
  await reconcileInterruptedDeployExecutions(dbInstance);
  initializeDefaultJdks(dbInstance);
  applySqliteJournalMode(dbInstance);
  return dbInstance;
}

/**
 * 迁移历史数据：已有 Nginx 实例上的部署目标关闭托管开关，保留访问链接。
 * @param {DatabaseSync} dbInstance - 数据库实例
 */
function migrateExternalNginxSiteManagedTargets(dbInstance) {
  try {
    const invalidTargets = dbInstance
      .prepare(
        `SELECT t.id, t.project_name, t.visit_url, i.name as instance_name
         FROM deploy_targets t
         INNER JOIN nginx_instances i ON t.nginx_instance_id = i.id
         WHERE i.instance_type = 'external' AND t.nginx_site_managed = 1`
      )
      .all();
    if (invalidTargets.length > 0) {
      dbInstance
        .prepare(
          `UPDATE deploy_targets
           SET nginx_site_managed = 0
           WHERE id IN (
             SELECT t.id
             FROM deploy_targets t
             INNER JOIN nginx_instances i ON t.nginx_instance_id = i.id
             WHERE i.instance_type = 'external' AND t.nginx_site_managed = 1
           )`
        )
        .run();
      console.log(`[Migration] 成功清洗已有 Nginx 实例上的错误托管配置，共 ${invalidTargets.length} 个目标：`);
      for (const target of invalidTargets) {
        console.log(`  - Target #${target.id} (${target.project_name}): 已关闭托管开关，保留 visit_url="${target.visit_url || ''}" (实例: ${target.instance_name})`);
      }
    }
  } catch (error) {
    console.warn('[Migration] 清洗已有 Nginx 实例托管配置警告:', error?.message);
  }
}

/**
 * 将中央数据库升级为全员共享部署工作区。
 * @description 该方法必须只由独立中央服务启动流程调用；Tauri 本地辅助数据库不得执行。
 * @returns {Promise<{ migrated: boolean; backupPath: string; migratedRows: Record<string, number>; reencryptedCredentials: number }>} 迁移结果
 */
export async function migrateCentralDeployWorkspace() {
  const db = await getDeployDb();
  const migrated = Boolean(db.prepare('SELECT version FROM schema_migrations WHERE version = 6').get());
  if (migrated) {
    return { migrated: false, backupPath: '', migratedRows: {}, reencryptedCredentials: 0 };
  }
  const backupPath = await backupDeployDbBeforeSharedWorkspaceMigration(db);
  try {
    const result = applySharedDeployWorkspaceMigration(db);
    return { migrated: true, backupPath, ...result };
  } catch (cause) {
    const error = new Error(`中央共享部署数据迁移失败，已回滚且禁止启动：${cause instanceof Error ? cause.message : String(cause)}`);
    error.cause = cause;
    throw error;
  }
}

/**
 * 在 JDK 表为空时，自动扫描并填充当前操作系统的 JDK 配置
 * @param {any} db - 数据库实例
 */
function initializeDefaultJdks(db) {
  try {
    const jdksCount = db.prepare('SELECT count(*) as count FROM build_jdks').get().count;
    if (jdksCount > 0) return;

    const paths = [];
    if (process.platform === 'darwin') {
      try {
        const output = execSync('/usr/libexec/java_home -V 2>&1', { encoding: 'utf8' });
        const lines = output.split('\n');
        const seen = new Set();
        for (const line of lines) {
          const trimmed = line.trim();
          const homeMatch = trimmed.match(/(\/[^\s]+\/Contents\/Home)$/);
          const homePath = homeMatch?.[1] || '';
          if (!homePath || seen.has(homePath)) continue;
          seen.add(homePath);
          const versionText = trimmed.match(/^(\d+(?:[._]\d+)*)/)?.[1] || '';
          const majorVersion = parseJavaMajorVersion(versionText);
          const vendor = trimmed.match(/"([^"]+)"/)?.[1] || '';
          paths.push({
            name: `${vendor || 'JDK'}${majorVersion ? ` ${majorVersion}` : ''}`,
            homePath,
            javaVersion: versionText,
            majorVersion,
            vendor,
          });
        }
      } catch (err) {
        // 忽略执行错误
      }
    }

    if (!paths.length && process.env.JAVA_HOME) {
      paths.push({
        name: 'Default JAVA_HOME',
        homePath: process.env.JAVA_HOME,
        javaVersion: '',
        majorVersion: 0,
        vendor: '',
      });
    }

    const nowStr = new Date().toISOString();
    const insertStmt = db.prepare(
      `INSERT INTO build_jdks
       (name, home_path, java_version, major_version, vendor, arch, status, status_output, last_checked_at, remark, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const item of paths) {
      insertStmt.run(
        item.name,
        item.homePath,
        item.javaVersion || '',
        item.majorVersion || null,
        item.vendor || '',
        process.arch,
        item.majorVersion ? 'available' : 'unknown',
        '',
        item.majorVersion ? nowStr : '',
        '自动探测',
        nowStr,
        nowStr
      );
    }
  } catch (err) {
    console.error('Failed to initialize default JDKs:', err);
  }
}

/**
 * 生成项目过滤条件
 * @param {Object} query - 查询参数
 * @param {string} alias - 表别名
 * @returns {{conditions: string[], params: Array<string|number>}} 查询条件和参数
 */
function createProjectFilters(query = {}, alias = '') {
  const prefix = alias ? `${alias}.` : '';
  const conditions = [];
  const params = [];
  const projectId = Number(query.projectId || 0);
  const projectPath = String(query.projectPath || '').trim();
  const projectName = String(query.projectName || '').trim();
  if (projectId) {
    conditions.push(`${prefix}project_id = ?`);
    params.push(projectId);
  }
  if (projectPath) {
    conditions.push(`${prefix}project_path = ?`);
    params.push(projectPath);
  }
  if (projectName) {
    conditions.push(`${prefix}project_name = ?`);
    params.push(projectName);
  }
  return { conditions, params };
}

/**
 * 判断部署服务器是否存在
 * @param {DatabaseSync} db - 数据库实例
 * @param {number} serverId - 服务器 ID
 * @returns {boolean} 是否存在
 */
function hasServer(db, serverId) {
  return Boolean(db.prepare('SELECT id FROM deploy_servers WHERE id = ? AND team_id = ?').get(Number(serverId), getRequestTeamId()));
}

/**
 * 获取重复部署目标
 * @param {DatabaseSync} db - 数据库实例
 * @param {Object} payload - 部署目标参数
 * @param {number} excludeId - 排除的部署目标 ID
 * @returns {Object|null} 重复目标
 */
function getDuplicateTarget(db, payload, excludeId = 0) {
  const { conditions, params } = createProjectFilters(payload, 't');
  if (!conditions.length) return null;
  const sql = `
    SELECT t.id, t.project_name
    FROM deploy_targets t
    WHERE t.team_id = ?
      AND (${conditions.join(' OR ')})
      AND t.env_name = ?
      AND t.server_id = ?
      AND t.deploy_root = ?
      ${excludeId ? 'AND t.id != ?' : ''}
    LIMIT 1
  `;
  const queryParams = [
    getRequestTeamId(),
    ...params,
    payload.envName || '测试',
    Number(payload.serverId),
    String(payload.deployRoot || '').trim(),
  ];
  if (excludeId) queryParams.push(Number(excludeId));
  return db.prepare(sql).get(...queryParams);
}

/**
 * 规范化用于路径包含关系比较的部署根目录。
 * @param {string} raw - 原始路径
 * @returns {string} 规范化路径
 */
function normalizeComparableRootPath(raw) {
  try {
    return normalizeDeployRootPath(raw);
  } catch {
    const trimmed = String(raw || '').trim().replace(/\\/g, '/');
    if (!trimmed) return '';
    const normalized = path.posix.normalize(trimmed);
    return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
  }
}

/**
 * 校验前端部署目标的部署根目录是否与同物理服务器下的其他目标存在非法重叠。
 * 规则：
 * - 同路径一律拒绝；
 * - 与后端目标任何重叠（同路径或嵌套）一律拒绝；
 * - 两个前端目标嵌套且 requireIndependentRoot 为 true 时，仅祖先一方为主应用时允许，否则拒绝；
 * - requireIndependentRoot 为 false（流水线托管创建）时，仅拒绝同路径及与后端重叠。
 * @param {DatabaseSync} db - 数据库实例
 * @param {Object} payload - 部署目标参数（需已写入本次生效的 applicationKind/projectName/projectDescription）
 * @param {number} [excludeId=0] - 排除的目标 ID
 * @param {boolean} [requireIndependentRoot=false] - 是否校验前端嵌套规则
 * @returns {void}
 * @throws {Error} 若存在冲突抛出 409 业务错误
 */
function assertFrontendDeployRootAvailable(db, payload, excludeId = 0, requireIndependentRoot = false) {
  if (payload.projectType === 'backend') return;
  const teamId = getRequestTeamId();
  const serverId = Number(payload.serverId);
  const targetNormalized = normalizeComparableRootPath(payload.deployRoot);
  if (!targetNormalized) return;

  const sql = `
    SELECT t.id, t.team_id, t.project_name, t.project_description, t.project_type, t.application_kind, t.deploy_root
    FROM deploy_targets t
    JOIN deploy_servers candidate ON candidate.id = t.server_id
    JOIN deploy_servers selected ON selected.id = ?
    WHERE t.team_id = candidate.team_id
      AND LOWER(candidate.host) = LOWER(selected.host)
      AND candidate.port = selected.port
      ${excludeId ? 'AND t.id != ?' : ''}
  `;
  const queryParams = [serverId];
  if (excludeId) queryParams.push(Number(excludeId));

  const rows = db.prepare(sql).all(...queryParams);
  const conflicts = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const rowNormalized = normalizeComparableRootPath(row.deploy_root);
    const relation = classifyDeployRootPathRelation(targetNormalized, rowNormalized);
    const verdict = evaluateDeployRootOverlap({
      target: payload,
      other: {
        projectType: row.project_type || 'frontend',
        applicationKind: row.application_kind || '',
        projectName: row.project_name || '',
        projectDescription: row.project_description || '',
      },
      relation,
      requireIndependentRoot,
    });
    if (verdict.conflict) {
      conflicts.push({ index, row, verdict });
    }
  }

  if (!conflicts.length) return;
  conflicts.sort((a, b) => getDeployRootConflictPriority(a.verdict) - getDeployRootConflictPriority(b.verdict) || a.index - b.index);
  const { row, verdict } = conflicts[0];
  const sameWorkspace = row.team_id === teamId;
  if (verdict.backendConflict) {
    const message = sameWorkspace
      ? `部署目录与后端目标「${row.project_name}」冲突，请使用独立目录`
      : '部署目录与同服务器其他工作区的后端目标冲突，请使用独立目录';
    throw Object.assign(new Error(message), {
      status: 409,
      code: 'backend_deploy_root_conflict',
    });
  }
  const error = new Error(
    sameWorkspace
      ? `当前服务器的部署根目录 ${targetNormalized} 已被项目「${row.project_name}」占用，请更换独立的部署根目录`
      : `当前服务器的部署根目录 ${targetNormalized} 已被同服务器其他工作区的部署目标占用，请更换独立的部署根目录`
  );
  error.code = 'deploy_root_occupied';
  error.status = 409;
  error.details = sameWorkspace
    ? {
        occupiedTargetId: Number(row.id),
        occupiedProjectName: row.project_name,
      }
    : { crossWorkspace: true };
  throw error;
}

/**
 * 获取重复监听端口的托管站点。
 * @param {DatabaseSync} db - 数据库实例
 * @param {Object} payload - 部署目标参数
 * @param {number} excludeId - 排除的部署目标 ID
 * @returns {Object|null} 重复目标
 */
function getDuplicateListenPortTarget(db, payload, excludeId = 0) {
  const listenPort = Number(payload.listenPort || 0);
  if (!payload.nginxSiteManaged || !listenPort) return null;
  const params = [getRequestTeamId(), Number(payload.serverId), listenPort];
  if (excludeId) params.push(Number(excludeId));
  return db
    .prepare(
      `SELECT id
       FROM deploy_targets
       WHERE team_id = ?
         AND server_id = ?
         AND nginx_site_managed = 1
         AND listen_port = ?
         ${excludeId ? 'AND id != ?' : ''}
      LIMIT 1`
    )
    .get(...params);
}

/**
 * 判断部署目标是否为主应用。
 * @param {Object} payload - 部署目标参数
 * @returns {boolean} 是否主应用
 */
function isMainDeployProject(payload = {}) {
  return `${payload.projectName || ''} ${payload.projectDescription || ''}`.includes('主应用');
}

/**
 * 判断端口是否已被托管 Nginx 主配置默认 server 占用。
 * @param {DatabaseSync} db - 数据库实例
 * @param {Object} payload - 部署目标参数
 * @returns {boolean} 是否占用默认 server 端口
 */
function isRuntimeDefaultListenPort(db, payload) {
  const listenPort = Number(payload.listenPort || 0);
  if (!payload.nginxSiteManaged || !listenPort) return false;
  if (isMainDeployProject(payload)) return false;
  const runtime = db.prepare("SELECT id FROM nginx_instances WHERE server_id = ? AND instance_type = 'managed' AND port_start = ?").get(Number(payload.serverId), listenPort);
  return Boolean(runtime);
}

/**
 * 获取服务器列表
 * @returns {Promise<Object[]>} 服务器列表
 */
export async function listServers() {
  const db = await getDeployDb();
  const rows = db
    .prepare('SELECT * FROM deploy_servers WHERE team_id = ? ORDER BY sort_order ASC, updated_at DESC, id DESC')
    .all(getRequestTeamId());
  if (!rows.length) return [];
  const instancesByServerId = listNginxInstancesByServerIds(
    db,
    rows.map((row) => Number(row.id))
  );
  return rows.map((row) => hydrateServer(db, row, instancesByServerId.get(Number(row.id)) || []));
}

/**
 * 按完整服务器 ID 列表保存当前团队的展示顺序。
 * @param {number[]} serverIds 排序后的服务器 ID
 * @returns {Promise<Object[]>} 排序后的服务器列表
 */
export async function reorderServers(serverIds) {
  const normalizedIds = Array.isArray(serverIds) ? serverIds.map(Number) : [];
  if (!normalizedIds.length || normalizedIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw new Error('服务器排序数据无效，请刷新后重试');
  }
  if (new Set(normalizedIds).size !== normalizedIds.length) {
    throw new Error('服务器排序数据存在重复项，请刷新后重试');
  }

  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const currentIds = db
    .prepare('SELECT id FROM deploy_servers WHERE team_id = ?')
    .all(teamId)
    .map((row) => Number(row.id));
  const currentIdSet = new Set(currentIds);
  const matchesCurrentServers =
    currentIds.length === normalizedIds.length && normalizedIds.every((id) => currentIdSet.has(id));
  if (!matchesCurrentServers) {
    throw new Error('服务器列表已发生变化，请刷新后重新排序');
  }

  const update = db.prepare('UPDATE deploy_servers SET sort_order = ? WHERE id = ? AND team_id = ?');
  db.exec('BEGIN');
  try {
    normalizedIds.forEach((id, index) => {
      update.run(index + 1, id, teamId);
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return listServers();
}

// 所有 SSH 入口统一经过 ssh-service.connectSsh：首次连接记录指纹，指纹变化（已登录成功）自动更新并留审计，
// 失败与恢复回写连接状态（#47）。
setSshConnectionHooks({
  onHostKeyFirstSeen: (server, fingerprint) => recordServerHostKeyFirstSeen(server.id, fingerprint),
  onHostKeyChanged: (server, previous, next) => recordServerHostKeyAutoUpdated(server.id, previous, next),
  onConnectionResult: async (server, result) => {
    if (result.ok) {
      await recordServerConnectionResult(server.id, { ok: true });
      return;
    }
    const error = result.error;
    if (!isSshConnectionError(error) || !SSH_CONNECTION_STATUS_CODES.has(error.code)) return;
    await recordServerConnectionResult(server.id, { ok: false, code: error.code, message: error.message });
  },
});

/**
 * 规范化服务器凭据：密码与私钥口令去掉首尾空格（#47），私钥原样保存。
 * @param {Object} payload - 服务器参数
 * @returns {{password: string, privateKey: string, passphrase: string}} 凭据
 */
export function normalizeServerCredentialPayload(payload = {}) {
  return {
    password: String(payload.password ?? '').trim(),
    privateKey: String(payload.privateKey ?? '').trim() ? String(payload.privateKey) : '',
    passphrase: String(payload.passphrase ?? '').trim(),
  };
}

/**
 * 判断本次保存是否重新填写了登录凭据。
 * @param {Object} payload - 服务器参数
 * @returns {boolean} 是否包含新凭据
 */
export function hasServerCredentialPayload(payload = {}) {
  const credential = normalizeServerCredentialPayload(payload);
  return Boolean(credential.password || credential.privateKey || credential.passphrase);
}

/**
 * 写入主机密钥审计事件。
 * @param {DatabaseSync} db - 数据库
 * @param {number} serverId - 服务器 ID
 * @param {'tofu'|'auto_updated'} action - 事件类型：首次记录 / 登录成功后自动更新
 * @param {string} previousSha256 - 原指纹
 * @param {string} nextSha256 - 新指纹
 * @param {string} operator - 操作人（自动更新时为空）
 */
function appendServerHostKeyEvent(db, serverId, action, previousSha256, nextSha256, operator = '') {
  db.prepare(
    `INSERT INTO server_host_key_events (team_id, server_id, action, previous_sha256, next_sha256, operator, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(getRequestTeamId(), Number(serverId), action, previousSha256 || '', nextSha256 || '', operator || '', now());
}

/**
 * 指纹自动更新写中央审计（尽量写，失败不影响 SSH 操作；本机旧上下文没有中央审计链）。
 * @param {number} serverId - 服务器 ID
 * @param {string} previousSha256 - 原指纹
 * @param {string} nextSha256 - 新指纹
 * @returns {Promise<void>}
 */
async function appendHostKeyCentralAudit(serverId, previousSha256, nextSha256) {
  const context = getRequestContext();
  if (context?.legacy) return;
  try {
    // 动态导入：central-identity-service 静态依赖本模块。
    const { appendCentralAudit } = await import('./central-identity-service.mjs');
    await appendCentralAudit(context, {
      action: 'server_host_key_auto_updated',
      resourceType: 'server',
      resourceId: Number(serverId),
      result: 'auto_updated',
      previousFingerprint: previousSha256 || '',
      fingerprint: nextSha256 || '',
    });
  } catch {
    // 中央审计 best effort。
  }
}

/**
 * 保存前校验成功后回写指纹和连接状态。
 * @param {DatabaseSync} db - 数据库
 * @param {number} serverId - 服务器 ID
 * @param {Object} current - 更新前的数据库行
 * @param {{hostKeySha256?: string, connectionStatus?: string, connectionError?: string, updatedBy?: string}} payload - 校验结果
 */
function applyServerVerificationResult(db, serverId, current, payload) {
  const ts = now();
  if (payload.hostKeySha256 !== undefined) {
    const nextFingerprint = normalizeHostKeyFingerprint(payload.hostKeySha256);
    const previousFingerprint = current.host_key_sha256 || '';
    if (nextFingerprint && nextFingerprint !== previousFingerprint) {
      db.prepare('UPDATE deploy_servers SET host_key_sha256 = ? WHERE id = ?').run(nextFingerprint, serverId);
      appendServerHostKeyEvent(db, serverId, previousFingerprint ? 'auto_updated' : 'tofu', previousFingerprint, nextFingerprint, payload.updatedBy || '');
      if (previousFingerprint) void appendHostKeyCentralAudit(serverId, previousFingerprint, nextFingerprint);
    }
  }
  if (payload.connectionStatus !== undefined) {
    db.prepare('UPDATE deploy_servers SET connection_status = ?, connection_checked_at = ?, connection_error = ? WHERE id = ?')
      .run(String(payload.connectionStatus || 'unknown'), ts, String(payload.connectionError || ''), serverId);
  }
}

/**
 * 回写服务器 SSH 连接状态（保存、检测连接、扫描、发布等任意 SSH 入口）。
 * @param {number} serverId - 服务器 ID
 * @param {{ok: boolean, code?: string, message?: string}} result - 连接结果
 * @param {{force?: boolean}} options - force=false 时成功只在状态变化时写库
 * @returns {Promise<void>}
 */
export async function recordServerConnectionResult(serverId, result, options = {}) {
  const db = await getDeployDb();
  const id = Number(serverId);
  if (!id) return;
  const current = db.prepare('SELECT connection_status FROM deploy_servers WHERE id = ?').get(id);
  if (!current) return;
  if (result.ok) {
    if (!options.force && current.connection_status === 'ok') return;
    db.prepare("UPDATE deploy_servers SET connection_status = 'ok', connection_checked_at = ?, connection_error = '' WHERE id = ?").run(now(), id);
    return;
  }
  const code = String(result.code || 'ssh_error');
  db.prepare('UPDATE deploy_servers SET connection_status = ?, connection_checked_at = ?, connection_error = ? WHERE id = ?')
    .run(code, now(), String(result.message || '').slice(0, 1000), id);
}

/**
 * 首次连接时记录主机指纹（TOFU）。已存在指纹时不覆盖。
 * @param {number} serverId - 服务器 ID
 * @param {string} fingerprint - 主机指纹
 * @returns {Promise<boolean>} 是否写入
 */
export async function recordServerHostKeyFirstSeen(serverId, fingerprint) {
  const db = await getDeployDb();
  const normalized = normalizeHostKeyFingerprint(fingerprint);
  if (!normalized || !Number(serverId)) return false;
  const result = db
    .prepare("UPDATE deploy_servers SET host_key_sha256 = ? WHERE id = ? AND COALESCE(host_key_sha256, '') = ''")
    .run(normalized, Number(serverId));
  if (Number(result.changes || 0) > 0) appendServerHostKeyEvent(db, serverId, 'tofu', '', normalized);
  return Number(result.changes || 0) > 0;
}

/**
 * 登录成功后发现主机指纹变化：自动更新为新指纹，写 auto_updated 审计（本地一定写，中央尽量写）。
 * @description 只在原指纹仍是 previous 时更新，避免并发连接重复记录。
 * @param {number} serverId - 服务器 ID
 * @param {string} previous - 原指纹
 * @param {string} next - 本次登录看到的新指纹
 * @returns {Promise<boolean>} 是否更新
 */
export async function recordServerHostKeyAutoUpdated(serverId, previous, next) {
  const db = await getDeployDb();
  const id = Number(serverId);
  const normalizedPrevious = normalizeHostKeyFingerprint(previous);
  const normalizedNext = normalizeHostKeyFingerprint(next);
  if (!id || !normalizedNext || normalizedNext === normalizedPrevious) return false;
  const result = db
    .prepare("UPDATE deploy_servers SET host_key_sha256 = ? WHERE id = ? AND COALESCE(host_key_sha256, '') = ?")
    .run(normalizedNext, id, normalizedPrevious);
  if (Number(result.changes || 0) === 0) return false;
  appendServerHostKeyEvent(db, id, 'auto_updated', normalizedPrevious, normalizedNext);
  await appendHostKeyCentralAudit(id, normalizedPrevious, normalizedNext);
  return true;
}

/**
 * 列出当前团队所有服务器的查重字段（#47 新增 / 编辑查重用，不含凭据）。
 * @returns {Promise<Array<{id: number, name: string, host: string, port: number, username: string}>>} 服务器标识
 */
export async function listServerIdentities() {
  const db = await getDeployDb();
  return db
    .prepare('SELECT id, name, host, port, username FROM deploy_servers WHERE team_id = ? ORDER BY id')
    .all(getRequestTeamId())
    .map((row) => ({ id: Number(row.id), name: row.name || '', host: row.host || '', port: Number(row.port || 22), username: row.username || '' }));
}

/**
 * 获取带凭据的服务器详情
 * @param {number} id - 服务器 ID
 * @returns {Promise<Object|null>} 服务器详情
 */
export async function getServerWithCredential(id) {
  const db = await getDeployDb();
  const row = db.prepare('SELECT * FROM deploy_servers WHERE id = ? AND team_id = ?').get(Number(id), getRequestTeamId());
  if (!row) return null;
  return {
    ...hydrateServer(db, row),
    credential: decryptCredential(row.encrypted_secret),
  };
}

/**
 * 创建服务器
 * @param {Object} payload - 服务器参数
 * @returns {Promise<Object>} 创建后的服务器
 */
export async function createServer(payload) {
  const db = await getDeployDb();
  const ts = now();
  const teamId = getRequestTeamId();
  const sortOrder = Number(
    db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS value FROM deploy_servers WHERE team_id = ?').get(teamId)?.value || 1
  );
  const credential = encryptCredential(normalizeServerCredentialPayload(payload));
  const hostKeySha256 = normalizeHostKeyFingerprint(payload.hostKeySha256);
  const connectionStatus = String(payload.connectionStatus || 'unknown');
  const result = db
    .prepare(
      `INSERT INTO deploy_servers
       (team_id, sort_order, name, host, port, username, auth_type, encrypted_secret, use_sudo, default_deploy_root, default_backend_root,
        default_nginx_conf_path, nginx_work_dir, nginx_test_command, nginx_reload_command, remark, created_by, created_at, updated_at,
        host_key_sha256, connection_status, connection_checked_at, connection_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      teamId,
      sortOrder,
      String(payload.name || '').trim(),
      String(payload.host || '').trim(),
      Number(payload.port || 22),
      String(payload.username || '').trim(),
      payload.authType || 'password',
      credential,
      payload.useSudo ? 1 : 0,
      payload.defaultDeployRoot || '',
      payload.defaultBackendRoot || '',
      payload.defaultNginxConfPath || '',
      payload.nginxWorkDir || '',
      payload.nginxTestCommand || 'nginx -t',
      payload.nginxReloadCommand || 'nginx -s reload',
      payload.remark || '',
      payload.createdBy || '',
      ts,
      ts,
      hostKeySha256 || null,
      connectionStatus,
      payload.connectionCheckedAt || (connectionStatus === 'unknown' ? null : ts),
      payload.connectionError || ''
    );
  const serverId = Number(result.lastInsertRowid);
  if (hostKeySha256) appendServerHostKeyEvent(db, serverId, 'tofu', '', hostKeySha256, payload.createdBy || '');
  return hydrateServer(db, db.prepare('SELECT * FROM deploy_servers WHERE id = ?').get(serverId));
}

/**
 * 更新服务器
 * @param {number} id - 服务器 ID
 * @param {Object} payload - 更新参数
 * @returns {Promise<Object|null>} 更新后的服务器
 */
export async function updateServer(id, payload) {
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const current = db.prepare('SELECT * FROM deploy_servers WHERE id = ? AND team_id = ?').get(Number(id), teamId);
  if (!current) return null;
  const normalizedCredential = normalizeServerCredentialPayload(payload);
  const shouldUpdateCredential = hasServerCredentialPayload(payload);
  const credential = shouldUpdateCredential
    ? encryptCredential(normalizedCredential)
    : current.encrypted_secret;
  const nextDeployRoot = payload.defaultDeployRoot !== undefined ? String(payload.defaultDeployRoot || '').trim() : (current.default_deploy_root || '');
  const nextBackendRoot = payload.defaultBackendRoot !== undefined ? String(payload.defaultBackendRoot || '').trim() : (current.default_backend_root || '');
  const nextNginxConfPath = payload.defaultNginxConfPath !== undefined ? String(payload.defaultNginxConfPath || '').trim() : (current.default_nginx_conf_path || '');
  const nextWorkDir = payload.nginxWorkDir !== undefined ? String(payload.nginxWorkDir || '').trim() : (current.nginx_work_dir || '');
  const nextTestCommand = payload.nginxTestCommand !== undefined ? (String(payload.nginxTestCommand || '').trim() || 'nginx -t') : (current.nginx_test_command || 'nginx -t');
  const nextReloadCommand = payload.nginxReloadCommand !== undefined ? (String(payload.nginxReloadCommand || '').trim() || 'nginx -s reload') : (current.nginx_reload_command || 'nginx -s reload');
  const nextRemark = payload.remark !== undefined ? String(payload.remark || '').trim() : (current.remark || '');

  db.prepare(
    `UPDATE deploy_servers
     SET name = ?, host = ?, port = ?, username = ?, auth_type = ?, encrypted_secret = ?, use_sudo = ?,
         default_deploy_root = ?, default_backend_root = ?, default_nginx_conf_path = ?, nginx_work_dir = ?, nginx_test_command = ?,
         nginx_reload_command = ?, remark = ?, updated_at = ?
     WHERE id = ? AND team_id = ?`
  ).run(
    payload.name !== undefined ? String(payload.name || '').trim() : current.name,
    payload.host !== undefined ? String(payload.host || '').trim() : current.host,
    Number(payload.port ?? current.port ?? 22),
    payload.username !== undefined ? String(payload.username || '').trim() : current.username,
    payload.authType || current.auth_type,
    credential,
    payload.useSudo !== undefined ? (payload.useSudo ? 1 : 0) : current.use_sudo,
    nextDeployRoot,
    nextBackendRoot,
    nextNginxConfPath,
    nextWorkDir,
    nextTestCommand,
    nextReloadCommand,
    nextRemark,
    now(),
    Number(id),
    teamId
  );
  if (payload.connectionStatus !== undefined || payload.hostKeySha256 !== undefined) {
    applyServerVerificationResult(db, Number(id), current, payload);
  }
  const updated = db.prepare('SELECT * FROM deploy_servers WHERE id = ? AND team_id = ?').get(Number(id), teamId);
  const systemInstance = db
    .prepare("SELECT id FROM nginx_instances WHERE server_id = ? AND instance_type = 'external' AND name = ? LIMIT 1")
    .get(Number(id), DEFAULT_EXTERNAL_NGINX_INSTANCE_NAME);
  if (systemInstance) {
    db.prepare(
      `UPDATE nginx_instances
       SET default_deploy_root = ?, default_nginx_conf_path = ?, nginx_work_dir = ?, nginx_test_command = ?,
           nginx_reload_command = ?, use_sudo = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      updated.default_deploy_root ?? '',
      updated.default_nginx_conf_path ?? '',
      updated.nginx_work_dir ?? '',
      updated.nginx_test_command || 'nginx -t',
      updated.nginx_reload_command || 'nginx -s reload',
      updated.use_sudo ? 1 : 0,
      now(),
      systemInstance.id
    );
  }
  if (payload.useSudo !== undefined) {
    db.prepare(
      `UPDATE nginx_instances
       SET use_sudo = ?, updated_at = ?
       WHERE server_id = ?`
    ).run(updated.use_sudo ? 1 : 0, now(), Number(id));
  }
  return hydrateServer(db, updated);
}

/**
 * 判断 Nginx 实例是否属于服务器。
 * @param {DatabaseSync} db - 数据库实例
 * @param {number} serverId - 服务器 ID
 * @param {number} instanceId - Nginx 实例 ID
 * @returns {boolean} 是否存在
 */
function hasNginxInstanceForServer(db, serverId, instanceId) {
  return Boolean(db.prepare('SELECT id FROM nginx_instances WHERE id = ? AND server_id = ?').get(Number(instanceId), Number(serverId)));
}

/**
 * 获取服务器默认 Nginx 实例。
 * @param {number} serverId - 服务器 ID
 * @returns {Promise<Object|null>} Nginx 实例
 */
export async function getDefaultNginxInstanceByServerId(serverId) {
  const db = await getDeployDb();
  const managedInstance = db
    .prepare("SELECT * FROM nginx_instances WHERE server_id = ? AND instance_type = 'managed' ORDER BY initialized_at IS NOT NULL DESC, id ASC LIMIT 1")
    .get(Number(serverId));
  if (managedInstance) return mapNginxInstance(managedInstance);
  const server = db.prepare('SELECT default_nginx_instance_id FROM deploy_servers WHERE id = ?').get(Number(serverId));
  if (server?.default_nginx_instance_id) {
    const instance = db.prepare('SELECT * FROM nginx_instances WHERE id = ? AND server_id = ?').get(Number(server.default_nginx_instance_id), Number(serverId));
    if (instance) return mapNginxInstance(instance);
  }
  return mapNginxInstance(db.prepare('SELECT * FROM nginx_instances WHERE server_id = ? ORDER BY instance_type = \'managed\' DESC, id ASC LIMIT 1').get(Number(serverId)));
}

/**
 * 获取托管 Nginx 实例。
 * @param {number} serverId - 服务器 ID
 * @returns {Promise<Object|null>} 托管实例
 */
export async function getManagedNginxInstanceByServerId(serverId) {
  const db = await getDeployDb();
  return mapNginxInstance(
    db
      .prepare("SELECT * FROM nginx_instances WHERE server_id = ? AND instance_type = 'managed' ORDER BY initialized_at IS NOT NULL DESC, id ASC LIMIT 1")
      .get(Number(serverId))
  );
}

/**
 * 获取 Nginx 实例详情。
 * @param {number} id - 实例 ID
 * @returns {Promise<Object|null>} Nginx 实例
 */
export async function getNginxInstance(id) {
  const db = await getDeployDb();
  return mapNginxInstance(db.prepare('SELECT *, (SELECT COUNT(*) FROM deploy_targets WHERE nginx_instance_id = nginx_instances.id) AS target_count FROM nginx_instances WHERE id = ?').get(Number(id)));
}

/**
 * 获取带服务器凭据 of Nginx 实例上下文。
 * @param {number} id - 实例 ID
 * @returns {Promise<{instance: Object, server: Object}>} 实例和服务器
 */
export async function getNginxInstanceContext(id) {
  const db = await getDeployDb();
  const instance = mapNginxInstance(db.prepare('SELECT *, (SELECT COUNT(*) FROM deploy_targets WHERE nginx_instance_id = nginx_instances.id) AS target_count FROM nginx_instances WHERE id = ?').get(Number(id)));
  if (!instance) throw new Error('Nginx 实例不存在');
  const server = await getServerWithCredential(instance.serverId);
  if (!server) throw new Error('部署服务器不存在');
  return { instance, server };
}

/**
 * 获取服务器下 Nginx 实例列表。
 * @param {number} serverId - 服务器 ID
 * @returns {Promise<Object[]>} 实例列表
 */
export async function listNginxInstances(serverId) {
  const db = await getDeployDb();
  if (!hasServer(db, serverId)) throw new Error('部署服务器不存在');
  return listNginxInstancesByServerId(db, serverId);
}

/**
 * 创建 Nginx 实例。
 * @param {number} serverId - 服务器 ID
 * @param {Object} payload - 实例参数
 * @returns {Promise<Object>} 创建后的实例
 */
export async function createNginxInstance(serverId, payload = {}) {
  const db = await getDeployDb();
  if (!hasServer(db, serverId)) throw new Error('部署服务器不存在');
  const instanceType = payload.instanceType === 'managed' ? 'managed' : 'external';
  if (instanceType === 'managed') {
    const existingManaged = db.prepare("SELECT id FROM nginx_instances WHERE server_id = ? AND instance_type = 'managed' LIMIT 1").get(Number(serverId));
    if (existingManaged) throw new Error('同一服务器只能新增一个托管 Nginx；多个 yuyan 主应用请在当前 nginx.conf 中新增 server 配置');
  }
  if (instanceType === 'external') {
    const duplicate = findDuplicateExternalNginxInstance(db, serverId, payload);
    if (duplicate) throw createNginxRuntimeConflictError(duplicate);
  }
  const paths = instanceType === 'managed' ? deriveNginxRuntimePaths(payload.baseRoot || DEFAULT_NGINX_RUNTIME_BASE_ROOT) : {};
  const insertPayload = {
    ...payload,
    name: payload.name || (instanceType === 'managed' ? DEFAULT_MANAGED_NGINX_INSTANCE_NAME : DEFAULT_EXTERNAL_NGINX_INSTANCE_NAME),
    instanceType,
    defaultDeployRoot: payload.defaultDeployRoot || (instanceType === 'managed' ? paths.htmlRoot : '/data/webapps/{appName}'),
    defaultNginxConfPath: payload.defaultNginxConfPath || (instanceType === 'managed' ? getManagedMainConfPath(paths) : '/etc/nginx/conf.d/{appName}.conf'),
    baseRoot: paths.baseRoot || payload.baseRoot || '',
    nginxRoot: paths.nginxRoot || payload.nginxRoot || '',
    htmlRoot: paths.htmlRoot || payload.htmlRoot || '',
    sitesDir: paths.sitesDir || payload.sitesDir || '',
    logsDir: paths.logsDir || payload.logsDir || '',
    scriptPath: paths.scriptPath || payload.scriptPath || '',
    nginxTestCommand: payload.nginxTestCommand || (paths.scriptPath ? `${paths.scriptPath} test` : 'nginx -t'),
    nginxReloadCommand: payload.nginxReloadCommand || (paths.scriptPath ? `${paths.scriptPath} reload` : 'nginx -s reload'),
    runtimeFingerprint: instanceType === 'external' ? normalizeNginxRuntimeFingerprint(payload.runtimeFingerprint) : '',
  };
  let instanceId = 0;
  try {
    instanceId = insertNginxInstance(db, serverId, insertPayload);
  } catch (error) {
    if (instanceType === 'external' && /unique|constraint/i.test(String(error?.message || ''))) {
      const duplicate = findDuplicateExternalNginxInstance(db, serverId, insertPayload);
      if (duplicate) throw createNginxRuntimeConflictError(duplicate);
    }
    throw error;
  }
  const server = db.prepare('SELECT default_nginx_instance_id FROM deploy_servers WHERE id = ?').get(Number(serverId));
  if (instanceType === 'managed' || !Number(server?.default_nginx_instance_id || 0)) {
    db.prepare('UPDATE deploy_servers SET default_nginx_instance_id = ? WHERE id = ?').run(instanceId, Number(serverId));
  }
  return mapNginxInstance(db.prepare('SELECT *, (SELECT COUNT(*) FROM deploy_targets WHERE nginx_instance_id = nginx_instances.id) AS target_count FROM nginx_instances WHERE id = ?').get(instanceId));
}

/**
 * 更新 Nginx 实例。
 * @param {number} id - 实例 ID
 * @param {Object} payload - 更新参数
 * @returns {Promise<Object|null>} 更新后的实例
 */
export async function updateNginxInstance(id, payload = {}) {
  const db = await getDeployDb();
  const current = db
    .prepare(
      `SELECT i.*, COUNT(t.id) AS target_count
       FROM nginx_instances i
       LEFT JOIN deploy_targets t ON t.nginx_instance_id = i.id
       WHERE i.id = ?
       GROUP BY i.id`
    )
    .get(Number(id));
  if (!current) return null;
  const instanceType = NGINX_INSTANCE_TYPES.has(payload.instanceType) ? payload.instanceType : current.instance_type;
  if (current.instance_type === 'external' && instanceType === 'managed') {
    const immutableError = new Error('已接入的已有 Nginx 实例不可直接变更为平台托管实例；如需托管请新建平台托管实例');
    immutableError.status = 400;
    immutableError.statusCode = 400;
    immutableError.code = 'INSTANCE_TYPE_IMMUTABLE';
    throw immutableError;
  }
  const typeChanged = instanceType !== current.instance_type;
  if (typeChanged && Number(current.target_count || 0) > 0) {
    throw new Error('当前 Nginx 实例已绑定部署目标，请先迁移或删除绑定目标后再切换实例类型');
  }
  if (typeChanged && instanceType === 'managed') {
    const existingManaged = db
      .prepare("SELECT id FROM nginx_instances WHERE server_id = ? AND instance_type = 'managed' AND id <> ? LIMIT 1")
      .get(Number(current.server_id), Number(id));
    if (existingManaged) {
      throw new Error('同一服务器只能配置一个平台托管 Nginx，请继续使用已有托管实例或选择接入已有 Nginx');
    }
  }
  const paths = instanceType === 'managed' ? deriveNginxRuntimePaths(payload.baseRoot || current.base_root || DEFAULT_NGINX_RUNTIME_BASE_ROOT) : {};
  const managedTestCommand = paths.scriptPath ? `${paths.scriptPath} test` : 'nginx -t';
  const managedReloadCommand = paths.scriptPath ? `${paths.scriptPath} reload` : 'nginx -s reload';
  const useManagedCommandDefaults = instanceType === 'managed' && Boolean(payload.baseRoot);
  const nextTestCommand = instanceType === 'managed' && isGenericNginxCommand(payload.nginxTestCommand, 'test') ? managedTestCommand : payload.nginxTestCommand;
  const nextReloadCommand = instanceType === 'managed' && isGenericNginxCommand(payload.nginxReloadCommand, 'reload') ? managedReloadCommand : payload.nginxReloadCommand;
  const externalTestCommand = typeChanged && instanceType === 'external' && payload.nginxTestCommand === current.nginx_test_command
    ? 'nginx -t'
    : payload.nginxTestCommand;
  const externalReloadCommand = typeChanged && instanceType === 'external' && payload.nginxReloadCommand === current.nginx_reload_command
    ? 'nginx -s reload'
    : payload.nginxReloadCommand;
  const nextRuntimeFingerprint = instanceType === 'managed'
    ? ''
    : payload.runtimeFingerprint === undefined
      ? normalizeNginxRuntimeFingerprint(current.runtime_fingerprint)
      : normalizeNginxRuntimeFingerprint(payload.runtimeFingerprint);
  const nextConfigPath = payload.defaultNginxConfPath ?? current.default_nginx_conf_path ?? '';
  if (instanceType === 'external') {
    const duplicate = findDuplicateExternalNginxInstance(db, current.server_id, {
      runtimeFingerprint: nextRuntimeFingerprint,
      defaultNginxConfPath: nextConfigPath,
    }, Number(id));
    if (duplicate) throw createNginxRuntimeConflictError(duplicate);
  }
  try {
    db.prepare(
      `UPDATE nginx_instances
     SET name = ?, instance_type = ?, runtime_fingerprint = ?, default_deploy_root = ?, default_nginx_conf_path = ?, nginx_work_dir = ?,
         nginx_test_command = ?, nginx_reload_command = ?, base_root = ?, nginx_root = ?, html_root = ?,
         sites_dir = ?, logs_dir = ?, script_path = ?, port_start = ?, use_sudo = ?, runtime_version = ?,
         package_sha256 = ?, package_variant = ?, status = ?, status_output = ?, initialized_at = ?, updated_at = ?
     WHERE id = ?`
    ).run(
      payload.name || current.name,
      instanceType,
      nextRuntimeFingerprint || null,
      payload.defaultDeployRoot ?? current.default_deploy_root ?? '',
      nextConfigPath,
      payload.nginxWorkDir ?? current.nginx_work_dir ?? '',
      instanceType === 'managed'
        ? nextTestCommand ?? (useManagedCommandDefaults ? managedTestCommand : current.nginx_test_command || managedTestCommand)
        : (externalTestCommand ?? current.nginx_test_command) || 'nginx -t',
      instanceType === 'managed'
        ? nextReloadCommand ?? (useManagedCommandDefaults ? managedReloadCommand : current.nginx_reload_command || managedReloadCommand)
        : (externalReloadCommand ?? current.nginx_reload_command) || 'nginx -s reload',
      instanceType === 'managed' ? paths.baseRoot || payload.baseRoot || current.base_root || '' : '',
      instanceType === 'managed' ? paths.nginxRoot || payload.nginxRoot || current.nginx_root || '' : '',
      instanceType === 'managed' ? paths.htmlRoot || payload.htmlRoot || current.html_root || '' : '',
      instanceType === 'managed' ? paths.sitesDir || payload.sitesDir || current.sites_dir || '' : '',
      instanceType === 'managed' ? paths.logsDir || payload.logsDir || current.logs_dir || '' : '',
      instanceType === 'managed' ? paths.scriptPath || payload.scriptPath || current.script_path || '' : '',
      Number(payload.portStart || current.port_start || 8080),
      (payload.useSudo ?? Boolean(current.use_sudo)) ? 1 : 0,
      typeChanged ? '' : current.runtime_version || '',
      typeChanged ? '' : current.package_sha256 || '',
      typeChanged ? '' : current.package_variant || '',
      typeChanged ? (instanceType === 'managed' ? 'uninitialized' : 'unknown') : current.status || 'unknown',
      typeChanged ? '' : current.status_output || '',
      typeChanged ? null : current.initialized_at || null,
      now(),
      Number(id)
    );
  } catch (error) {
    if (instanceType === 'external' && /unique|constraint/i.test(String(error?.message || ''))) {
      const duplicate = findDuplicateExternalNginxInstance(db, current.server_id, {
        runtimeFingerprint: nextRuntimeFingerprint,
        defaultNginxConfPath: nextConfigPath,
      }, Number(id));
      if (duplicate) throw createNginxRuntimeConflictError(duplicate);
    }
    throw error;
  }
  return mapNginxInstance(db.prepare('SELECT *, (SELECT COUNT(*) FROM deploy_targets WHERE nginx_instance_id = nginx_instances.id) AS target_count FROM nginx_instances WHERE id = ?').get(Number(id)));
}

/**
 * 更新 Nginx 实例运行状态。
 * @param {number} id - 实例 ID
 * @param {Object} payload - 状态补丁
 * @returns {Promise<Object|null>} 更新后的实例
 */
export async function updateNginxInstanceState(id, payload = {}) {
  const db = await getDeployDb();
  const current = db.prepare('SELECT id FROM nginx_instances WHERE id = ?').get(Number(id));
  if (!current) return null;
  db.prepare(
    `UPDATE nginx_instances
     SET runtime_version = COALESCE(?, runtime_version),
         package_sha256 = COALESCE(?, package_sha256),
         package_variant = COALESCE(?, package_variant),
         status = COALESCE(?, status),
         status_output = COALESCE(?, status_output),
         config_check_status = COALESCE(?, config_check_status),
         initialized_at = COALESCE(?, initialized_at),
         updated_at = ?
     WHERE id = ?`
  ).run(
    payload.runtimeVersion ?? null,
    payload.packageSha256 ?? null,
    payload.packageVariant ?? null,
    payload.status ?? null,
    payload.statusOutput ?? null,
    payload.configCheckStatus ?? null,
    payload.initializedAt ?? null,
    now(),
    Number(id)
  );
  return getNginxInstance(id);
}

/**
 * 删除 Nginx 实例。
 * @param {number} id - 实例 ID
 * @returns {Promise<Object>} 删除结果
 */
export async function deleteNginxInstance(id) {
  const db = await getDeployDb();
  const instance = db.prepare('SELECT * FROM nginx_instances WHERE id = ?').get(Number(id));
  if (!instance) return { deletedInstances: 0 };
  if (instance.name === DEFAULT_EXTERNAL_NGINX_INSTANCE_NAME) {
    throw new Error('系统内置 Nginx 实例不允许删除');
  }
  const targetCount = Number(db.prepare('SELECT COUNT(*) AS count FROM deploy_targets WHERE nginx_instance_id = ?').get(Number(id))?.count || 0);
  if (targetCount > 0) throw new Error(`当前 Nginx 实例已绑定 ${targetCount} 个部署目标，请先调整目标后再删除`);
  const result = db.prepare('DELETE FROM nginx_instances WHERE id = ?').run(Number(id));
  const serverDefault = db.prepare('SELECT default_nginx_instance_id FROM deploy_servers WHERE id = ?').get(Number(instance.server_id));
  if (Number(serverDefault?.default_nginx_instance_id || 0) === Number(id)) {
    const next = db.prepare('SELECT id FROM nginx_instances WHERE server_id = ? ORDER BY id ASC LIMIT 1').get(Number(instance.server_id));
    db.prepare('UPDATE deploy_servers SET default_nginx_instance_id = ? WHERE id = ?').run(next?.id || null, Number(instance.server_id));
  }
  return { deletedInstances: result.changes || 0 };
}

/**
 * 获取服务器托管 Nginx 运行时。
 * @param {number} serverId - 服务器 ID
 * @returns {Promise<Object|null>} 运行时配置
 */
export async function getNginxRuntimeByServerId(serverId) {
  return mapRuntimeFromInstance(await getManagedNginxInstanceByServerId(serverId));
}

/**
 * 新增或更新服务器托管 Nginx 运行时。
 * @param {number} serverId - 服务器 ID
 * @param {Object} payload - 运行时配置
 * @returns {Promise<Object>} 运行时配置
 */
export async function upsertNginxRuntime(serverId, payload = {}) {
  const db = await getDeployDb();
  if (!hasServer(db, serverId)) throw new Error('部署服务器不存在');
  const paths = deriveNginxRuntimePaths(payload.baseRoot);
  const portStart = Number(payload.portStart || 8082);
  const mainConfPath = getManagedMainConfPath(paths);
  const ts = now();
  const current = db.prepare("SELECT id FROM nginx_instances WHERE server_id = ? AND instance_type = 'managed' ORDER BY id ASC LIMIT 1").get(Number(serverId));
  if (current) {
    db.prepare(
      `UPDATE nginx_instances
       SET base_root = ?, nginx_root = ?, html_root = ?, sites_dir = ?, logs_dir = ?, script_path = ?,
           default_deploy_root = ?, default_nginx_conf_path = ?, nginx_test_command = ?, nginx_reload_command = ?,
           port_start = ?, use_sudo = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      paths.baseRoot,
      paths.nginxRoot,
      paths.htmlRoot,
      paths.sitesDir,
      paths.logsDir,
      paths.scriptPath,
      paths.htmlRoot,
      mainConfPath,
      `${paths.scriptPath} test`,
      `${paths.scriptPath} reload`,
      Number.isFinite(portStart) && portStart > 0 ? portStart : 8082,
      payload.useSudo ? 1 : 0,
      ts,
      Number(current.id)
    );
  } else {
    const instanceId = insertNginxInstance(db, serverId, {
      name: DEFAULT_MANAGED_NGINX_INSTANCE_NAME,
      instanceType: 'managed',
      defaultDeployRoot: paths.htmlRoot,
      defaultNginxConfPath: mainConfPath,
      nginxTestCommand: `${paths.scriptPath} test`,
      nginxReloadCommand: `${paths.scriptPath} reload`,
      baseRoot: paths.baseRoot,
      nginxRoot: paths.nginxRoot,
      htmlRoot: paths.htmlRoot,
      sitesDir: paths.sitesDir,
      logsDir: paths.logsDir,
      scriptPath: paths.scriptPath,
      portStart: Number.isFinite(portStart) && portStart > 0 ? portStart : 8082,
      useSudo: Boolean(payload.useSudo),
      status: 'unknown',
    });
    db.prepare('UPDATE deploy_servers SET default_nginx_instance_id = ? WHERE id = ?').run(instanceId, Number(serverId));
    return getNginxRuntimeByServerId(serverId);
  }
  db.prepare('UPDATE deploy_servers SET default_nginx_instance_id = ? WHERE id = ?').run(Number(current.id), Number(serverId));
  return getNginxRuntimeByServerId(serverId);
}

/**
 * 更新服务器托管 Nginx 运行时状态。
 * @param {number} serverId - 服务器 ID
 * @param {Object} payload - 状态补丁
 * @returns {Promise<Object|null>} 运行时配置
 */
export async function updateNginxRuntimeState(serverId, payload = {}) {
  const db = await getDeployDb();
  const current = db.prepare("SELECT id FROM nginx_instances WHERE server_id = ? AND instance_type = 'managed' ORDER BY id ASC LIMIT 1").get(Number(serverId));
  if (!current) return null;
  const ts = now();
  db.prepare(
    `UPDATE nginx_instances
     SET runtime_version = COALESCE(?, runtime_version),
         package_sha256 = COALESCE(?, package_sha256),
         package_variant = COALESCE(?, package_variant),
         status = COALESCE(?, status),
         status_output = COALESCE(?, status_output),
         initialized_at = COALESCE(?, initialized_at),
         updated_at = ?
     WHERE id = ?`
  ).run(
    payload.runtimeVersion ?? null,
    payload.packageSha256 ?? null,
    payload.packageVariant ?? null,
    payload.status ?? null,
    payload.statusOutput ?? null,
    payload.initializedAt ?? null,
    ts,
    Number(current.id)
  );
  return getNginxRuntimeByServerId(serverId);
}

/**
 * 删除服务器
 * @param {number} id - 服务器 ID
 * @param {{requireEmpty?: boolean, cleanupNginx?: boolean}} options 安全删除选项
 * @returns {Promise<Object>} 删除结果
 */
export async function deleteServer(id, options = {}) {
  const db = await getDeployDb();
  const serverId = Number(id);
  const teamId = getRequestTeamId();
  db.exec('BEGIN IMMEDIATE');
  try {
    const ownedServer = db.prepare('SELECT id FROM deploy_servers WHERE id = ? AND team_id = ?').get(serverId, teamId);
    if (!ownedServer) {
      db.exec('COMMIT');
      return { deletedServers: 0, deletedTargets: 0, deletedInstances: 0, deletedRuntimes: 0, deletedRecords: 0 };
    }
    const targets = db.prepare('SELECT id FROM deploy_targets WHERE server_id = ?').all(serverId);
    if (options.requireEmpty && targets.length) {
      throw Object.assign(new Error(`服务器仍被 ${targets.length} 个部署目标引用，请先迁移或删除这些目标`), { status: 409 });
    }
    if (options.requireEmpty) {
      const instance = db.prepare('SELECT id FROM nginx_instances WHERE server_id = ? LIMIT 1').get(serverId);
      const runtime = db.prepare('SELECT id FROM nginx_runtimes WHERE server_id = ? LIMIT 1').get(serverId);
      const snapshot = db.prepare('SELECT id FROM nginx_config_snapshots WHERE server_id = ? LIMIT 1').get(serverId);
      const backup = db.prepare('SELECT id FROM central_backup_settings WHERE server_id = ? LIMIT 1').get(serverId);
      if (backup) {
        throw Object.assign(new Error('服务器仍被中央灾备引用，请先在中央灾备中改绑或取消选择'), { status: 409 });
      }
      if ((instance || runtime || snapshot) && !options.cleanupNginx) {
        throw Object.assign(new Error('服务器仍有 Nginx 实例或中央快照，需要明确确认清理'), { status: 409 });
      }
    }
    if (hasTable(db, 'deploy_pipeline_stages')) {
      const boundPipelines = db
        .prepare(
          `SELECT DISTINCT p.name
           FROM deploy_pipeline_stages s
           INNER JOIN deploy_pipelines p ON p.id = s.pipeline_id
           WHERE s.server_id = ? AND s.team_id = ?`
        )
        .all(serverId, teamId);
      if (boundPipelines.length > 0) {
        const names = boundPipelines.map((row) => `「${row.name}」`).join('、');
        throw new Error(`该服务器正被发布编排 ${names} 引用，请先在「发布编排」中解除绑定或删除编排后再删除`);
      }
    }
    const recordRows = db
      .prepare(
        `SELECT r.log_path
         FROM deploy_records r
         INNER JOIN deploy_targets t ON t.id = r.target_id
         WHERE t.server_id = ?`
      )
      .all(serverId);
    let deletedRecords = 0;
    for (const target of targets) {
      const recordResult = db.prepare('DELETE FROM deploy_records WHERE target_id = ?').run(Number(target.id));
      deletedRecords += recordResult.changes || 0;
    }
    const targetResult = db.prepare('DELETE FROM deploy_targets WHERE server_id = ?').run(serverId);
    const instanceResult = db.prepare('DELETE FROM nginx_instances WHERE server_id = ?').run(serverId);
    const runtimeResult = db.prepare('DELETE FROM nginx_runtimes WHERE server_id = ?').run(serverId);
    // 清理该服务器关联的 Nginx 配置中央快照，并在灾备配置里解除该服务器引用及自动开关
    if (hasTable(db, 'nginx_config_snapshots')) {
      db.prepare('DELETE FROM nginx_config_snapshots WHERE server_id = ?').run(serverId);
    }
    if (hasTable(db, 'central_backup_settings')) {
      db.prepare('UPDATE central_backup_settings SET server_id = NULL, enabled = 0, updated_at = ? WHERE server_id = ?')
        .run(now(), serverId);
    }
    const serverResult = db.prepare('DELETE FROM deploy_servers WHERE id = ? AND team_id = ?').run(serverId, teamId);
    db.exec('COMMIT');
    await Promise.all(recordRows.map((row) => deleteRecordLogFile(row.log_path)));
    return {
      deletedServers: serverResult.changes || 0,
      deletedTargets: targetResult.changes || 0,
      deletedInstances: instanceResult.changes || 0,
      deletedRuntimes: runtimeResult.changes || 0,
      deletedRecords,
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** 部署目标的完整查询投影，列表和详情共享。 */
const SELECT_DEPLOY_TARGETS = `
    SELECT t.*, b.*, t.created_at AS target_created_at, t.updated_at AS target_updated_at, s.name AS deploy_server_name,
           s.host AS deploy_server_host,
           e.name AS environment_name,
           e.nacos_server_addr AS environment_nacos_server_addr,
           e.nacos_console_url AS environment_nacos_console_url,
           e.nacos_namespace AS environment_nacos_namespace,
           e.nacos_group AS environment_nacos_group,
           e.gateway_public_url AS environment_gateway_public_url,
           e.status AS environment_status,
           i.name AS nginx_instance_name,
           i.instance_type AS nginx_instance_type
    FROM deploy_targets t
    LEFT JOIN deploy_servers s ON s.id = t.server_id
    LEFT JOIN nginx_instances i ON i.id = t.nginx_instance_id
    LEFT JOIN backend_target_configs b ON b.target_id = t.id
    LEFT JOIN deploy_environments e ON e.id = b.environment_id
`;

/**
 * 获取部署目标列表
 * @param {Object} query - 查询参数
 * @returns {Promise<Object[]>} 部署目标列表
 */
export async function listTargets(query = {}) {
  const db = await getDeployDb();
  const { conditions, params } = createProjectFilters(query, 't');
  const whereParts = ['t.team_id = ?'];
  const queryParams = [getRequestTeamId(), ...params];
  const projectKeyword = String(query.projectKeyword || query.keyword || query.search || '').trim();
  const branch = String(query.branch || query.defaultBranch || '').trim();
  const serverId = Number(query.serverId || 0);
  let sql = SELECT_DEPLOY_TARGETS;
  if (conditions.length) {
    whereParts.push(`(${conditions.join(' OR ')})`);
  }
  if (projectKeyword) {
    whereParts.push('(t.project_name LIKE ? OR t.project_path LIKE ? OR t.project_description LIKE ? OR t.remark LIKE ?)');
    queryParams.push(`%${projectKeyword}%`, `%${projectKeyword}%`, `%${projectKeyword}%`, `%${projectKeyword}%`);
  }
  if (branch) {
    whereParts.push('t.default_branch = ?');
    queryParams.push(branch);
  }
  if (serverId) {
    whereParts.push('t.server_id = ?');
    queryParams.push(serverId);
  }
  const projectType = String(query.projectType || '').trim();
  if (projectType && projectType !== 'all') {
    whereParts.push('t.project_type = ?');
    queryParams.push(projectType);
  }
  const envName = String(query.envName || '').trim();
  if (envName) {
    whereParts.push('LOWER(t.env_name) LIKE LOWER(?)');
    queryParams.push(`%${envName}%`);
  }
  if (whereParts.length) sql += ` WHERE ${whereParts.join(' AND ')}`;
  sql += ' ORDER BY t.updated_at DESC, t.id DESC';
  const targets = db.prepare(sql).all(...queryParams).map(mapTarget);
  const includeCurrentVersion = query.includeCurrentVersion === true
    || query.includeCurrentVersion === '1'
    || query.includeCurrentVersion === 'true';
  if (includeCurrentVersion && targets.length) {
    const versionMap = getCurrentVersionsByTarget(db, targets.map((item) => item.id));
    targets.forEach((item) => {
      item.currentVersion = versionMap.get(Number(item.id)) || null;
    });
  }
  return targets;
}

/**
 * 查询指定物理主机（或指定 serverId 对应物理主机）上的所有部署目标（用于安全嵌套/冲突分析，跨多记录与跨团队）。
 * 仅暴露安全保护与目录冲突判定所需的最小字段。
 * @param {Object} params - 查询参数
 * @param {number} [params.serverId] - 服务器 ID
 * @param {string} [params.host] - 主机地址
 * @param {number} [params.port=22] - 端口
 * @returns {Promise<Array<{id: number, serverId: number, teamId: string, deployRoot: string, projectName: string, projectDescription: string, projectType: string, applicationKind: string, defaultBranch: string, envName: string}>>}
 */
export async function listPhysicalServerTargets(params = {}) {
  const db = await getDeployDb();
  let host = params.host;
  let port = params.port || 22;

  if (!host && params.serverId) {
    const serverRow = db.prepare('SELECT host, port FROM deploy_servers WHERE id = ?').get(Number(params.serverId));
    if (serverRow) {
      host = serverRow.host;
      port = serverRow.port || 22;
    }
  }

  const mapPhysicalRow = (r) => ({
    id: Number(r.id),
    serverId: Number(r.server_id),
    teamId: r.team_id,
    deployRoot: r.deploy_root,
    projectName: r.project_name,
    projectDescription: r.project_description || '',
    projectType: r.project_type || 'frontend',
    applicationKind: normalizeApplicationKind(r.application_kind),
    defaultBranch: r.default_branch || '',
    envName: r.env_name || '',
  });

  if (!host) {
    if (params.serverId) {
      const rows = db.prepare(
        `SELECT t.id, t.server_id, t.team_id, t.deploy_root, t.project_name, t.project_description,
                t.project_type, t.application_kind, t.default_branch, t.env_name
         FROM deploy_targets t
         INNER JOIN deploy_servers s ON s.id = t.server_id
         WHERE t.server_id = ? AND t.team_id = s.team_id`
      ).all(Number(params.serverId));
      return rows.map(mapPhysicalRow);
    }
    return [];
  }

  const targetRows = db.prepare(
    `SELECT t.id, t.server_id, t.team_id, t.deploy_root, t.project_name, t.project_description,
            t.project_type, t.application_kind, t.default_branch, t.env_name
     FROM deploy_targets t
     INNER JOIN deploy_servers s ON s.id = t.server_id
     WHERE LOWER(s.host) = LOWER(?) AND s.port = ? AND t.team_id = s.team_id`
  ).all(host, port);

  return targetRows.map(mapPhysicalRow);
}

/**
 * 轻量列出当前团队部署目标运行态索引。
 * @returns {Promise<Array<{id: number, projectType: string}>>} 目标 ID 与项目类型
 */
export async function listTargetRuntimeIndex() {
  const db = await getDeployDb();
  return db.prepare('SELECT id, project_type FROM deploy_targets WHERE team_id = ? ORDER BY id ASC')
    .all(getRequestTeamId())
    .map((row) => ({ id: Number(row.id), projectType: String(row.project_type || 'frontend') }));
}

/**
 * 解析服务器下一个可用托管站点端口。
 * @param {number} serverId - 服务器 ID
 * @param {number} excludeTargetId - 排除的部署目标 ID
 * @returns {Promise<number>} 下一个可用端口
 */
export async function resolveNextManagedListenPort(serverId, excludeTargetId = 0) {
  const db = await getDeployDb();
  if (!hasServer(db, serverId)) throw new Error('部署服务器不存在');
  const instanceId = Number(
    excludeTargetId
      ? db.prepare('SELECT nginx_instance_id FROM deploy_targets WHERE id = ?').get(Number(excludeTargetId))?.nginx_instance_id || 0
      : 0
  );
  const runtime =
    (instanceId ? db.prepare('SELECT port_start FROM nginx_instances WHERE id = ?').get(instanceId) : null) ||
    db.prepare("SELECT port_start FROM nginx_instances WHERE server_id = ? AND instance_type = 'managed' ORDER BY id ASC LIMIT 1").get(Number(serverId));
  const defaultPort = Math.max(1, Number(runtime?.port_start || 8080));
  if (defaultPort >= 65535) throw new Error('默认监听端口已是 65535，无法继续自动分配托管站点端口');
  const start = defaultPort + 1;
  const rows = db
    .prepare(
      `SELECT listen_port
       FROM deploy_targets
       WHERE server_id = ?
         AND nginx_site_managed = 1
         AND listen_port IS NOT NULL
         ${excludeTargetId ? 'AND id != ?' : ''}`
    )
    .all(...(excludeTargetId ? [Number(serverId), Number(excludeTargetId)] : [Number(serverId)]));
  const usedPorts = new Set(rows.map((row) => Number(row.listen_port || 0)).filter(Boolean));
  for (let port = start; port <= 65535; port += 1) {
    if (!usedPorts.has(port)) return port;
  }
  throw new Error('当前服务器没有可用监听端口');
}

/**
 * 解析 Nginx 实例所在服务器的下一个可用托管站点端口。
 * @param {number} instanceId - Nginx 实例 ID
 * @param {number} excludeTargetId - 排除的部署目标 ID
 * @returns {Promise<number>} 下一个可用端口
 */
export async function resolveNextManagedListenPortByInstance(instanceId, excludeTargetId = 0) {
  const db = await getDeployDb();
  const instance = db.prepare('SELECT * FROM nginx_instances WHERE id = ?').get(Number(instanceId));
  if (!instance) throw new Error('Nginx 实例不存在');
  const defaultPort = Math.max(1, Number(instance.port_start || 8080));
  if (defaultPort >= 65535) throw new Error('默认监听端口已是 65535，无法继续自动分配托管站点端口');
  const rows = db
    .prepare(
      `SELECT listen_port
       FROM deploy_targets
       WHERE server_id = ?
         AND nginx_site_managed = 1
         AND listen_port IS NOT NULL
         ${excludeTargetId ? 'AND id != ?' : ''}`
    )
    .all(...(excludeTargetId ? [Number(instance.server_id), Number(excludeTargetId)] : [Number(instance.server_id)]));
  const usedPorts = new Set(rows.map((row) => Number(row.listen_port || 0)).filter(Boolean));
  for (let port = defaultPort + 1; port <= 65535; port += 1) {
    if (!usedPorts.has(port)) return port;
  }
  throw new Error('当前服务器没有可用监听端口');
}

/**
 * 获取部署目标详情
 * @param {number} id - 部署目标 ID
 * @returns {Promise<Object|null>} 部署目标详情
 */
export async function getTarget(id) {
  const db = await getDeployDb();
  return mapTarget(
    db
      .prepare(`${SELECT_DEPLOY_TARGETS} WHERE t.id = ? AND t.team_id = ?`)
      .get(Number(id), getRequestTeamId())
  );
}

/**
 * 查询同一服务器上的后端端口冲突。
 * @param {DatabaseSync} db 数据库实例
 * @param {Object} payload 部署目标参数
 * @param {number} excludeTargetId 排除的目标 ID
 * @returns {Object|null} 冲突目标
 */
function getDuplicateBackendPort(db, payload, excludeTargetId = 0) {
  if (payload.projectType !== 'backend') return null;
  const serverPort = Number(payload.serverPort || 0);
  if (!serverPort) return null;
  const params = [getRequestTeamId(), Number(payload.serverId), serverPort];
  if (excludeTargetId) params.push(Number(excludeTargetId));
  return db
    .prepare(
      `SELECT t.id, t.project_name
       FROM deploy_targets t
       INNER JOIN backend_target_configs b ON b.target_id = t.id
       WHERE t.team_id = ? AND t.server_id = ? AND b.server_port = ? ${excludeTargetId ? 'AND t.id != ?' : ''}
       LIMIT 1`
    )
    .get(...params);
}

/**
 * 在写入目标前校验后端根目录和全部后端配置，避免部分写入。
 * @param {DatabaseSync} db 数据库实例
 * @param {Object} payload 目标参数
 */
function validateBackendTargetBeforeWrite(db, payload) {
  if (payload.projectType !== 'backend') return;
  const server = db.prepare('SELECT use_sudo, default_backend_root FROM deploy_servers WHERE id = ?').get(Number(payload.serverId)) || {};
  const backendRoot = String(server.default_backend_root || '').trim();
  if (!backendRoot) throw new Error('请先在服务器配置中设置后端项目根目录');
  payload.deployRoot = validateBackendDeployRoot(payload.deployRoot, backendRoot);
  if (payload.serverJavaRuntimeId) {
    const runtime = db.prepare('SELECT server_id, home_path, java_version, major_version, status FROM server_java_runtimes WHERE id = ?').get(Number(payload.serverJavaRuntimeId));
    if (!runtime || Number(runtime.server_id) !== Number(payload.serverId)) throw new Error('服务器运行 JDK 不属于当前部署服务器');
    if (runtime.status !== 'available') throw new Error('服务器运行 JDK 未检测通过');
    payload.runtimeJavaHome = runtime.home_path;
    payload.runtimeJavaVersion = runtime.java_version || String(runtime.major_version || '');
  }
  normalizeBackendConfig(payload, { useSudo: Boolean(server.use_sudo) });
}

/** 后端目录有固定的运行文件，同机目标之间须保持目录隔离。 */
function assertBackendDeployRootAvailable(db, payload, excludeTargetId = 0) {
  const teamId = getRequestTeamId();
  const root = payload.deployRoot;
  const candidates = db.prepare(`SELECT t.id, t.team_id, t.project_type, t.project_name, t.deploy_root
    FROM deploy_targets t
    JOIN deploy_servers candidate ON candidate.id = t.server_id
    JOIN deploy_servers selected ON selected.id = ?
    WHERE t.team_id = candidate.team_id AND t.id != ?
      AND LOWER(candidate.host) = LOWER(selected.host) AND candidate.port = selected.port`)
    .all(Number(payload.serverId), Number(excludeTargetId));
  const conflict = candidates.find((row) => {
    const existing = path.posix.normalize(String(row.deploy_root || '')).replace(/\/+$/, '');
    return existing === root || existing.startsWith(`${root}/`) || root.startsWith(`${existing}/`);
  });
  if (conflict) {
    const message = conflict.team_id === teamId
      ? `后端部署目录与目标「${conflict.project_name}」冲突，请使用独立目录`
      : '后端部署目录与同服务器其他工作区的目标冲突，请使用独立目录';
    throw Object.assign(new Error(message), {
      status: 409,
      code: 'backend_deploy_root_conflict',
    });
  }
}

/** 在修改或删除目标前拒绝仍有活跃任务的配置写入。 */
function assertTargetHasNoRunningTasks(db, targetId) {
  const runningTask = db.prepare("SELECT id FROM deploy_tasks WHERE target_id = ? AND status IN ('queued', 'running') LIMIT 1").get(targetId);
  const artifactJob = hasTable(db, 'artifact_jobs') && db
    .prepare("SELECT id FROM artifact_jobs WHERE target_id = ? AND status IN ('uploading', 'queued', 'running') AND expires_at > ? LIMIT 1")
    .get(targetId, now());
  if (runningTask || artifactJob) {
    throw Object.assign(new Error('部署目标仍有运行中的任务，请等待任务结束'), { status: 409, code: 'target_locked' });
  }
}

/**
 * 新增或更新后端目标的一对一配置。
 * @param {DatabaseSync} db 数据库实例
 * @param {number} targetId 部署目标 ID
 * @param {Object} payload 部署目标参数
 */
function upsertBackendTargetConfig(db, targetId, payload) {
  if (payload.projectType !== 'backend') {
    db.prepare('DELETE FROM backend_target_configs WHERE target_id = ?').run(Number(targetId));
    return;
  }
  const server = db.prepare('SELECT use_sudo FROM deploy_servers WHERE id = ?').get(Number(payload.serverId)) || {};
  const config = normalizeBackendConfig(payload, { useSudo: Boolean(server.use_sudo) });
  const ts = now();

  // 防护性存在校验：防止本地自增 ID 在远程不存在引起物理外键冲突
  let validatedBuildJdkId = config.buildJdkId || null;
  if (validatedBuildJdkId) {
    const hasJdk = db.prepare('SELECT id FROM build_jdks WHERE id = ?').get(validatedBuildJdkId);
    if (!hasJdk) validatedBuildJdkId = null;
  }
  let validatedEnvironmentId = config.environmentId || null;
  if (validatedEnvironmentId) {
    const hasEnv = db.prepare('SELECT id FROM deploy_environments WHERE id = ?').get(validatedEnvironmentId);
    if (!hasEnv) validatedEnvironmentId = null;
  }

  db.prepare(
    `INSERT INTO backend_target_configs
     (target_id, environment_id, service_role, service_name, build_jdk_id, required_jdk_alias, server_java_runtime_id, runtime_java_home, runtime_java_version, server_port,
      spring_profiles, external_config_path, jvm_options, app_args, process_mode, stop_timeout_seconds,
      startup_timeout_seconds, health_check_path, nacos_server_addr, nacos_console_url, nacos_namespace,
      nacos_group, require_nacos_registration, gateway_url, gateway_probe_path, artifact_pattern, openapi_command, openapi_output_path,
      legacy_start_command, legacy_stop_command, needs_review, service_status, last_status_output,
      last_status_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(target_id) DO UPDATE SET
       environment_id = excluded.environment_id,
       service_role = excluded.service_role,
       service_name = excluded.service_name,
       build_jdk_id = excluded.build_jdk_id,
       required_jdk_alias = excluded.required_jdk_alias,
       server_java_runtime_id = excluded.server_java_runtime_id,
       runtime_java_home = excluded.runtime_java_home,
       runtime_java_version = excluded.runtime_java_version,
       server_port = excluded.server_port,
       spring_profiles = excluded.spring_profiles,
       external_config_path = excluded.external_config_path,
       jvm_options = excluded.jvm_options,
       app_args = excluded.app_args,
       process_mode = excluded.process_mode,
       stop_timeout_seconds = excluded.stop_timeout_seconds,
       startup_timeout_seconds = excluded.startup_timeout_seconds,
       health_check_path = excluded.health_check_path,
       nacos_server_addr = excluded.nacos_server_addr,
       nacos_console_url = excluded.nacos_console_url,
       nacos_namespace = excluded.nacos_namespace,
       nacos_group = excluded.nacos_group,
       require_nacos_registration = excluded.require_nacos_registration,
       gateway_url = excluded.gateway_url,
       gateway_probe_path = excluded.gateway_probe_path,
       artifact_pattern = excluded.artifact_pattern,
       openapi_command = excluded.openapi_command,
       openapi_output_path = excluded.openapi_output_path,
       legacy_start_command = excluded.legacy_start_command,
       legacy_stop_command = excluded.legacy_stop_command,
       needs_review = excluded.needs_review,
       updated_at = excluded.updated_at`
  ).run(
    Number(targetId),
    validatedEnvironmentId,
    config.serviceRole,
    config.serviceName,
    validatedBuildJdkId,
    config.requiredJdkAlias || '',
    config.serverJavaRuntimeId || null,
    config.runtimeJavaHome,
    config.runtimeJavaVersion,
    config.serverPort,
    config.springProfiles,
    config.externalConfigPath,
    config.jvmOptions,
    config.appArgs,
    config.processMode,
    config.stopTimeoutSeconds,
    config.startupTimeoutSeconds,
    config.healthCheckPath,
    config.nacosServerAddr,
    config.nacosConsoleUrl,
    config.nacosNamespace,
    config.nacosGroup,
    config.requireNacosRegistration ? 1 : 0,
    config.gatewayUrl,
    config.gatewayProbePath,
    config.artifactPattern,
    config.openapiCommand,
    config.openapiOutputPath,
    config.legacyStartCommand,
    config.legacyStopCommand,
    config.needsReview ? 1 : 0,
    'unknown',
    '',
    '',
    ts,
    ts
  );
}

/**
 * 规范化可选的整数保留策略字段（区分 undefined 保留原值、null/空串重置默认、0 表示不限）。
 * @param {unknown} rawValue - 原始输入
 * @param {Object} options - 范围与回退配置
 * @param {number} options.min - 最小允许值
 * @param {number} options.max - 最大允许值
 * @param {number|null} [options.fallback=null] - 未传入（undefined）时的保留值
 * @returns {number|null} 规范化整数或 null
 */
function normalizeOptionalRetentionInt(rawValue, { min, max, fallback = null }) {
  if (rawValue === undefined) return fallback;
  if (rawValue === null || rawValue === '') return null;
  const parsed = Number(rawValue);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

/**
 * 创建部署目标
 * @param {Object} payload - 部署目标参数
 * @returns {Promise<Object>} 创建后的部署目标
 */
export async function createTarget(payload, { requireIndependentRoot = false } = {}) {
  const db = await getDeployDb();
  const targetId = withTargetConfigTransaction(db, () => insertTarget(db, payload, requireIndependentRoot));
  return getTarget(targetId);
}

/** 在同一个写事务中校验目录占用并保存目标配置。 */
function withTargetConfigTransaction(db, change) {
  getDeployLeaseSignal();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = change();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function insertTarget(db, payload, requireIndependentRoot) {
  if (!hasServer(db, payload.serverId)) {
    throw new Error('部署服务器不存在，请先新增独立服务器');
  }
  const isBackend = payload.projectType === 'backend';
  validateBackendTargetBeforeWrite(db, payload);
  if (!isBackend && !hasNginxInstanceForServer(db, payload.serverId, payload.nginxInstanceId)) {
    throw new Error('Nginx 实例不存在，请重新选择部署服务器和 Nginx 实例');
  }
  const instanceRow = (!isBackend && payload.nginxInstanceId)
    ? db.prepare('SELECT id, instance_type, sites_dir FROM nginx_instances WHERE id = ?').get(Number(payload.nginxInstanceId))
    : null;
  const isManagedInstance = instanceRow?.instance_type === 'managed';
  const effectiveNginxSiteManaged = (!isBackend && isManagedInstance) ? Boolean(payload.nginxSiteManaged) : false;
  const safePayload = { ...payload, nginxSiteManaged: effectiveNginxSiteManaged };

  const duplicateTarget = getDuplicateTarget(db, safePayload);
  if (duplicateTarget) {
    const error = new Error('该项目在当前服务器和部署根目录下已存在部署目标，请编辑已有目标或更换部署根目录');
    error.code = 'deploy_target_exists';
    error.status = 409;
    error.details = {
      targetId: Number(duplicateTarget.id),
      projectName: duplicateTarget.project_name || safePayload.projectName || '',
    };
    throw error;
  }

  const nextIdentity = resolveEffectiveTargetIdentity(safePayload, null);
  const nextApplicationKind = nextIdentity.applicationKind;
  safePayload.applicationKind = nextApplicationKind;

  if (!isBackend) {
    try {
      safePayload.deployRoot = normalizeDeployRootPath(safePayload.deployRoot);
    } catch {}
    assertFrontendDeployRootAvailable(db, safePayload, 0, requireIndependentRoot);
  } else {
    assertBackendDeployRootAvailable(db, safePayload);
  }
  if (!isBackend && getDuplicateListenPortTarget(db, safePayload)) {
    throw new Error(`当前服务器已存在监听端口 ${safePayload.listenPort} 的托管站点，请更换端口`);
  }
  if (!isBackend && isRuntimeDefaultListenPort(db, safePayload)) {
    throw new Error(`端口 ${safePayload.listenPort} 已被托管 Nginx 默认 server 占用，请更换端口`);
  }
  const duplicateBackendPort = getDuplicateBackendPort(db, safePayload);
  if (duplicateBackendPort) throw new Error(`端口 ${safePayload.serverPort} 已被后端项目 ${duplicateBackendPort.project_name} 占用`);
  const ts = now();
  const nextBackupKeepCount = normalizeOptionalRetentionInt(payload.backupKeepCount, { min: 1, max: 50, fallback: null });
  const nextBackupMaxSizeMb = normalizeOptionalRetentionInt(payload.backupMaxSizeMb, { min: 0, max: 102400, fallback: null });
  const nextBackupTtlDays = normalizeOptionalRetentionInt(payload.backupTtlDays, { min: 0, max: 3650, fallback: null });
  const nextHashedAssetDirs = isBackend ? '' : normalizeHashedAssetDirsInput(payload.hashedAssetDirs);
  const managedByPipelineId = payload.managedByPipelineId ? Number(payload.managedByPipelineId) : null;
  const originTargetId = payload.originTargetId ? Number(payload.originTargetId) : null;
  const result = db
    .prepare(
      `INSERT INTO deploy_targets
       (project_id, project_source, project_name, project_description, project_path, repository_url, default_branch, env_name, application_kind, server_id, deploy_root,
        nginx_instance_id, nginx_conf_path, nginx_site_managed, listen_port, server_name, enable_nginx_test, enable_nginx_reload, install_command, build_command, build_memory_mb, artifact_dir,
        preserve_sub_dirs, upload_strategy, backup_keep_count, backup_max_size_mb, backup_ttl_days, hashed_asset_dirs, visit_url, remark, created_by, created_at, updated_at,
        project_type, jdk_id, stop_command, start_command, health_check_url, managed_by_pipeline_id, origin_target_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      Number(safePayload.projectId),
      safePayload.projectSource === 'gitlab' ? 'gitlab' : 'ops',
      safePayload.projectName,
      safePayload.projectDescription || '',
      safePayload.projectPath,
      safePayload.repositoryUrl,
      safePayload.defaultBranch || '',
      safePayload.envName,
      nextApplicationKind,
      Number(safePayload.serverId),
      safePayload.deployRoot,
      safePayload.nginxInstanceId ? Number(safePayload.nginxInstanceId) : null,
      safePayload.nginxConfPath || '',
      effectiveNginxSiteManaged ? 1 : 0,
      safePayload.listenPort ? Number(safePayload.listenPort) : null,
      safePayload.serverName || '',
      safePayload.enableNginxTest ? 1 : 0,
      safePayload.enableNginxReload ? 1 : 0,
      payload.installCommand || '',
      payload.buildCommand || '',
      Math.min(Math.max(0, Math.floor(Number(payload.buildMemoryMb || 0) || 0)), 65536),
      payload.artifactDir || '',
      payload.preserveSubDirs || '',
      payload.uploadStrategy || 'overlayKeepAssets',
      nextBackupKeepCount,
      nextBackupMaxSizeMb,
      nextBackupTtlDays,
      nextHashedAssetDirs,
      payload.visitUrl || '',
      payload.remark || '',
      payload.createdBy || '',
      ts,
      ts,
      payload.projectType || 'frontend',
      payload.jdkId ? Number(payload.jdkId) : null,
      payload.stopCommand || '',
      payload.startCommand || '',
      payload.healthCheckUrl || '',
      managedByPipelineId,
      originTargetId
    );
  const targetId = Number(result.lastInsertRowid);
  upsertBackendTargetConfig(db, targetId, payload);
  return targetId;
}

/**
 * 更新部署目标
 * @param {number} id - 部署目标 ID
 * @param {Object} payload - 更新参数
 * @returns {Promise<Object|null>} 更新后的部署目标
 */
export async function updateTarget(id, payload, { requireIndependentRoot = false } = {}) {
  const db = await getDeployDb();
  const targetId = withTargetConfigTransaction(db, () => writeTargetConfig(db, id, payload, requireIndependentRoot));
  return targetId ? getTarget(targetId) : null;
}

function writeTargetConfig(db, id, payload, requireIndependentRoot) {
  const teamId = getRequestTeamId();
  const currentTargetRow = db.prepare('SELECT id, updated_at, server_id, project_type, project_name, project_description, build_memory_mb, deploy_root, upload_strategy, backup_keep_count, backup_max_size_mb, backup_ttl_days, hashed_asset_dirs, cleanup_confirmed_fingerprint, cleanup_confirmed_at, cleanup_confirmed_by, cleanup_confirmed_scope, application_kind FROM deploy_targets WHERE id = ? AND team_id = ?').get(Number(id), teamId);
  if (!currentTargetRow) return null;
  assertTargetHasNoRunningTasks(db, Number(id));
  if (typeof payload.expectedUpdatedAt !== 'string' || !payload.expectedUpdatedAt.trim()) {
    throw Object.assign(new Error('缺少部署目标配置版本，请刷新后重新编辑'), { status: 428, code: 'target_config_version_required' });
  }
  if (payload.expectedUpdatedAt !== currentTargetRow.updated_at) {
    throw Object.assign(new Error('部署目标配置已被修改，请重新打开并核对后保存'), { status: 409, code: 'target_config_changed' });
  }
  if (!hasServer(db, payload.serverId)) {
    throw new Error('部署服务器不存在，请先新增独立服务器');
  }
  const isBackend = payload.projectType === 'backend';
  validateBackendTargetBeforeWrite(db, payload);
  if (!isBackend && !hasNginxInstanceForServer(db, payload.serverId, payload.nginxInstanceId)) {
    throw new Error('Nginx 实例不存在，请重新选择部署服务器和 Nginx 实例');
  }
  const instanceRow = (!isBackend && payload.nginxInstanceId)
    ? db.prepare('SELECT id, instance_type, sites_dir FROM nginx_instances WHERE id = ?').get(Number(payload.nginxInstanceId))
    : null;
  const isManagedInstance = instanceRow?.instance_type === 'managed';
  const effectiveNginxSiteManaged = (!isBackend && isManagedInstance) ? Boolean(payload.nginxSiteManaged) : false;
  const previousIdentity = resolveEffectiveTargetIdentity({}, currentTargetRow);
  const nextIdentity = resolveEffectiveTargetIdentity(payload, currentTargetRow);
  const nextApplicationKind = nextIdentity.applicationKind;
  const safePayload = {
    ...payload,
    nginxSiteManaged: effectiveNginxSiteManaged,
    applicationKind: nextApplicationKind,
    projectName: nextIdentity.projectName,
    projectDescription: nextIdentity.projectDescription,
  };

  if (getDuplicateTarget(db, safePayload, Number(id))) {
    throw new Error('该项目在当前服务器和部署根目录下已存在部署目标，请编辑已有目标或更换部署根目录');
  }

  if (!isBackend) {
    try {
      safePayload.deployRoot = normalizeDeployRootPath(safePayload.deployRoot);
    } catch {}
    const previousRoot = normalizeComparableRootPath(currentTargetRow.deploy_root);
    const mainStateChanged = previousIdentity.isMain !== nextIdentity.isMain;
    if (
      currentTargetRow.project_type === 'backend'
      || safePayload.deployRoot !== previousRoot
      || Number(safePayload.serverId) !== currentTargetRow.server_id
      || mainStateChanged
    ) {
      assertFrontendDeployRootAvailable(db, safePayload, Number(id), requireIndependentRoot);
    }
  } else {
    const previousRoot = path.posix.normalize(currentTargetRow.deploy_root || '').replace(/\/+$/, '');
    if (currentTargetRow.project_type !== 'backend' || safePayload.deployRoot !== previousRoot || Number(safePayload.serverId) !== currentTargetRow.server_id) {
      assertBackendDeployRootAvailable(db, safePayload, Number(id));
    }
  }
  if (!isBackend && getDuplicateListenPortTarget(db, safePayload, Number(id))) {
    throw new Error(`当前服务器已存在监听端口 ${safePayload.listenPort} 的托管站点，请更换端口`);
  }
  if (!isBackend && isRuntimeDefaultListenPort(db, safePayload)) {
    throw new Error(`端口 ${safePayload.listenPort} 已被托管 Nginx 默认 server 占用，请更换端口`);
  }
  const duplicateBackendPort = getDuplicateBackendPort(db, safePayload, Number(id));
  if (duplicateBackendPort) throw new Error(`端口 ${safePayload.serverPort} 已被后端项目 ${duplicateBackendPort.project_name} 占用`);
  const nextBuildMemoryMb = payload.buildMemoryMb !== undefined
    ? Math.min(Math.max(0, Math.floor(Number(payload.buildMemoryMb || 0) || 0)), 65536)
    : Math.min(Math.max(0, Math.floor(Number(currentTargetRow.build_memory_mb || 0) || 0)), 65536);

  // 部署根目录或上传策略被修改时清空已确认的清理指纹与历史名单
  const isRootChanged = currentTargetRow.deploy_root !== safePayload.deployRoot;
  const isStrategyChanged = (currentTargetRow.upload_strategy || 'overlayKeepAssets') !== (safePayload.uploadStrategy || 'overlayKeepAssets');
  const shouldClearConfirmed = isRootChanged || isStrategyChanged;
  const nextConfirmedFingerprint = shouldClearConfirmed ? null : (currentTargetRow.cleanup_confirmed_fingerprint || null);
  const nextConfirmedAt = shouldClearConfirmed ? null : (currentTargetRow.cleanup_confirmed_at || null);
  const nextConfirmedBy = shouldClearConfirmed ? null : (currentTargetRow.cleanup_confirmed_by || null);
  const nextConfirmedScope = shouldClearConfirmed ? null : (currentTargetRow.cleanup_confirmed_scope || null);

  const nextBackupKeepCount = normalizeOptionalRetentionInt(payload.backupKeepCount, {
    min: 1,
    max: 50,
    fallback: currentTargetRow.backup_keep_count === null || currentTargetRow.backup_keep_count === undefined ? null : Number(currentTargetRow.backup_keep_count),
  });
  const nextBackupMaxSizeMb = normalizeOptionalRetentionInt(payload.backupMaxSizeMb, {
    min: 0,
    max: 102400,
    fallback: currentTargetRow.backup_max_size_mb === null || currentTargetRow.backup_max_size_mb === undefined ? null : Number(currentTargetRow.backup_max_size_mb),
  });
  const nextBackupTtlDays = normalizeOptionalRetentionInt(payload.backupTtlDays, {
    min: 0,
    max: 3650,
    fallback: currentTargetRow.backup_ttl_days === null || currentTargetRow.backup_ttl_days === undefined ? null : Number(currentTargetRow.backup_ttl_days),
  });
  const nextHashedAssetDirs = isBackend
    ? ''
    : (payload.hashedAssetDirs !== undefined
      ? normalizeHashedAssetDirsInput(payload.hashedAssetDirs)
      : (currentTargetRow.hashed_asset_dirs || ''));

  const nextUpdatedAt = new Date(Math.max(Date.now(), (Date.parse(currentTargetRow.updated_at) || 0) + 1)).toISOString();
  const saved = db.prepare(
    `UPDATE deploy_targets
     SET project_id = ?, project_source = ?, project_name = ?, project_description = ?, project_path = ?, repository_url = ?, default_branch = ?, env_name = ?, application_kind = ?,
         server_id = ?, nginx_instance_id = ?, deploy_root = ?, nginx_conf_path = ?, nginx_site_managed = ?, listen_port = ?, server_name = ?,
         enable_nginx_test = ?, enable_nginx_reload = ?, install_command = ?, build_command = ?, build_memory_mb = ?,
         artifact_dir = ?, preserve_sub_dirs = ?, upload_strategy = ?, backup_keep_count = ?, backup_max_size_mb = ?, backup_ttl_days = ?, hashed_asset_dirs = ?, visit_url = ?, remark = ?, updated_at = ?,
         project_type = ?, jdk_id = ?, stop_command = ?, start_command = ?, health_check_url = ?,
         cleanup_confirmed_fingerprint = ?, cleanup_confirmed_at = ?, cleanup_confirmed_by = ?, cleanup_confirmed_scope = ?
     WHERE id = ? AND team_id = ? AND updated_at = ?`
  ).run(
    Number(safePayload.projectId),
    safePayload.projectSource === 'gitlab' ? 'gitlab' : 'ops',
    safePayload.projectName,
    safePayload.projectDescription || '',
    safePayload.projectPath,
    safePayload.repositoryUrl,
    safePayload.defaultBranch || '',
    safePayload.envName,
    nextApplicationKind,
    Number(safePayload.serverId),
    safePayload.nginxInstanceId ? Number(safePayload.nginxInstanceId) : null,
    safePayload.deployRoot,
    safePayload.nginxConfPath || '',
    effectiveNginxSiteManaged ? 1 : 0,
    safePayload.listenPort ? Number(safePayload.listenPort) : null,
    safePayload.serverName || '',
    safePayload.enableNginxTest ? 1 : 0,
    safePayload.enableNginxReload ? 1 : 0,
    safePayload.installCommand || '',
    safePayload.buildCommand || '',
    nextBuildMemoryMb,
    safePayload.artifactDir || '',
    safePayload.preserveSubDirs || '',
    safePayload.uploadStrategy || 'overlayKeepAssets',
    nextBackupKeepCount,
    nextBackupMaxSizeMb,
    nextBackupTtlDays,
    nextHashedAssetDirs,
    safePayload.visitUrl || '',
    safePayload.remark || '',
    nextUpdatedAt,
    payload.projectType || 'frontend',
    payload.jdkId ? Number(payload.jdkId) : null,
    payload.stopCommand || '',
    payload.startCommand || '',
    payload.healthCheckUrl || '',
    nextConfirmedFingerprint,
    nextConfirmedAt,
    nextConfirmedBy,
    nextConfirmedScope,
    Number(id),
    teamId,
    payload.expectedUpdatedAt
  );
  if (!saved.changes) {
    throw Object.assign(new Error('部署目标配置已被修改，请重新打开并核对后保存'), { status: 409, code: 'target_config_changed' });
  }
  upsertBackendTargetConfig(db, Number(id), payload);
  return Number(id);
}

/**
 * 记录部署目录清理确认指纹中央审计日志。
 * @param {number} targetId - 部署目标 ID
 * @param {string} fingerprint - 确认指纹
 * @param {string} operator - 操作人
 * @returns {Promise<void>}
 */
async function appendCleanupConfirmedCentralAudit(targetId, fingerprint, operator) {
  const context = getRequestContext();
  if (context?.legacy) return;
  try {
    const { appendCentralAudit } = await import('./central-identity-service.mjs');
    await appendCentralAudit(context, {
      action: 'target_cleanup_scope_confirmed',
      resourceType: 'target',
      resourceId: Number(targetId),
      result: 'confirmed',
      fingerprint: fingerprint || '',
      operator: operator || '',
    });
  } catch {}
}

/**
 * 更新部署目标的清理确认指纹与名单。
 * 仅在用户显式确认且清理步骤执行成功后调用。
 *
 * @param {number} id - 部署目标 ID
 * @param {Object} data - 确认数据
 * @param {string} data.fingerprint - 清理范围指纹
 * @param {string} data.at - 确认时间
 * @param {string} data.by - 确认操作人
 * @param {Object|string} data.scope - 确认时受保护与未识别名单
 * @returns {Promise<Object|null>} 更新后的部署目标
 */
export async function updateTargetCleanupConfirmed(id, { fingerprint, at, by, scope }) {
  const db = await getDeployDb();
  const numericId = Number(id);
  const teamId = getRequestTeamId();
  const scopeJson = typeof scope === 'string' ? scope : JSON.stringify(scope || { protected: [], unknown: [] });
  const result = db.prepare(
    `UPDATE deploy_targets
     SET cleanup_confirmed_fingerprint = ?,
         cleanup_confirmed_at = ?,
         cleanup_confirmed_by = ?,
         cleanup_confirmed_scope = ?
     WHERE id = ? AND team_id = ?`
  ).run(fingerprint || null, at || null, by || null, scopeJson || null, numericId, teamId);
  if (result.changes > 0) {
    await appendCleanupConfirmedCentralAudit(numericId, fingerprint, by);
  }
  return getTarget(numericId);
}

/**
 * 持久化部署目标的手动指定/OOM 记忆预占内存（MB，支持扩容写回、下调或重置为 0 自动，封顶 65536MB）。
 * @param {number} targetId 部署目标 ID
 * @param {number} buildMemoryMb 预占构建内存（MB，0 表示自动）
 * @returns {Promise<number>} 更新后的预占构建内存（MB）
 */
export async function updateTargetBuildMemoryMb(targetId, buildMemoryMb) {
  const db = await getDeployDb();
  const numericTargetId = Number(targetId);
  if (!numericTargetId) return 0;
  const safeMemoryMb = Math.min(Math.max(0, Math.floor(Number(buildMemoryMb || 0) || 0)), 65536);
  db.prepare(
    `UPDATE deploy_targets
     SET build_memory_mb = ?
     WHERE id = ?`
  ).run(safeMemoryMb, numericTargetId);
  const row = db.prepare('SELECT build_memory_mb FROM deploy_targets WHERE id = ?').get(numericTargetId);
  return Math.max(0, Number(row?.build_memory_mb || 0));
}

/**
 * 持久化部署目标最近一次构建观测到的进程树实际 RSS 峰值（MB）：
 * - 构建成功时直接覆盖为最新峰值；
 * - 构建失败或被取消时，仅在新峰值高于历史峰值时才更新，避免中途提前失败将高内存项目的历史峰值冲低。
 * @param {number} targetId 部署目标 ID
 * @param {number} buildPeakMb 构建进程树实际 RSS 峰值（MB）
 * @param {{succeeded?: boolean, overwrite?: boolean}} [options={}] 更新策略选项
 * @returns {Promise<number>} 更新后的构建实际峰值（MB）
 */
export async function updateTargetBuildPeakMb(targetId, buildPeakMb, options = {}) {
  const db = await getDeployDb();
  const numericTargetId = Number(targetId);
  if (!numericTargetId) return 0;
  const safePeakMb = Math.min(Math.max(0, Math.floor(Number(buildPeakMb || 0) || 0)), 65536);
  const shouldOverwrite = options?.succeeded !== false && options?.overwrite !== false;
  if (shouldOverwrite) {
    db.prepare(
      `UPDATE deploy_targets
       SET build_peak_mb = ?
       WHERE id = ?`
    ).run(safePeakMb, numericTargetId);
  } else {
    db.prepare(
      `UPDATE deploy_targets
       SET build_peak_mb = CASE WHEN ? > COALESCE(build_peak_mb, 0) THEN ? ELSE COALESCE(build_peak_mb, 0) END
       WHERE id = ?`
    ).run(safePeakMb, safePeakMb, numericTargetId);
  }
  const row = db.prepare('SELECT build_peak_mb FROM deploy_targets WHERE id = ?').get(numericTargetId);
  return Math.max(0, Number(row?.build_peak_mb || 0));
}

/**
 * 删除部署目标
 * @param {number} id - 部署目标 ID
 * @returns {Promise<Object>} 删除结果
 */
export async function deleteTarget(id) {
  const db = await getDeployDb();
  const targetId = Number(id);
  const teamId = getRequestTeamId();
  if (!db.prepare('SELECT id FROM deploy_targets WHERE id = ? AND team_id = ?').get(targetId, teamId)) {
    return { deletedTargets: 0, deletedRecords: 0 };
  }
  assertTargetHasNoRunningTasks(db, targetId);
  if (hasTable(db, 'deploy_pipeline_stages')) {
    const boundPipelines = db
      .prepare(
        `SELECT DISTINCT p.name
         FROM deploy_pipeline_stages s
         INNER JOIN deploy_pipelines p ON p.id = s.pipeline_id
         WHERE s.anchor_target_id = ? AND s.team_id = ? AND COALESCE(s.scope_mode, 'anchor') = 'anchor'`
      )
      .all(targetId, teamId);
    if (boundPipelines.length > 0) {
      const names = boundPipelines.map((row) => `「${row.name}」`).join('、');
      throw new Error(`该部署目标正作为发布编排 ${names} 的环境锚点，请先在「发布编排」中解除绑定或删除编排后再删除`);
    }
  }
  const recordRows = db.prepare('SELECT log_path FROM deploy_records WHERE target_id = ?').all(targetId);
  db.exec('BEGIN');
  try {
    if (hasTable(db, 'deploy_pipeline_stages')) {
      db.prepare("UPDATE deploy_pipeline_stages SET anchor_target_id = 0 WHERE anchor_target_id = ? AND team_id = ? AND COALESCE(scope_mode, 'anchor') != 'anchor'").run(targetId, teamId);
    }
    if (hasTable(db, 'deploy_pipeline_overrides')) {
      db.prepare('DELETE FROM deploy_pipeline_overrides WHERE (source_target_id = ? OR target_id = ?) AND team_id = ?').run(targetId, targetId, teamId);
    }
    db.prepare('UPDATE deploy_targets SET origin_target_id = NULL WHERE origin_target_id = ? AND team_id = ?').run(targetId, teamId);
    db.prepare('DELETE FROM openapi_artifacts WHERE target_id = ?').run(targetId);
    db.prepare('DELETE FROM deploy_tasks WHERE target_id = ?').run(targetId);
    db.prepare('DELETE FROM backend_releases WHERE target_id = ?').run(targetId);
    db.prepare('DELETE FROM backend_target_configs WHERE target_id = ?').run(targetId);
    const recordResult = db.prepare('DELETE FROM deploy_records WHERE target_id = ?').run(targetId);
    const targetResult = db.prepare('DELETE FROM deploy_targets WHERE id = ? AND team_id = ?').run(targetId, teamId);
    db.exec('COMMIT');
    await Promise.all(recordRows.map((row) => deleteRecordLogFile(row.log_path)));
    return {
      deletedTargets: targetResult.changes || 0,
      deletedRecords: recordResult.changes || 0,
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * 创建发布记录
 * @param {Object} payload - 发布记录参数
 * @returns {Promise<Object>} 发布记录
 */
export async function createRecord(payload) {
  const db = await getDeployDb();
  const ts = payload.startedAt || now();
  const targetSnapshot = db.prepare(`SELECT t.project_description, t.project_path, t.repository_url, t.project_type,
      t.server_id, s.name AS server_name, s.host AS server_host
    FROM deploy_targets t LEFT JOIN deploy_servers s ON s.id = t.server_id
    WHERE t.id = ? AND t.team_id = ?`).get(Number(payload.targetId), getRequestTeamId());
  const result = db
    .prepare(
      `INSERT INTO deploy_records
       (target_id, project_id, project_name, env_name, branch, commit_sha, commit_message, commit_author, status, release_path, backup_path,
        action, source_record_id, restored_record_id, backup_record_id, promotion_pipeline_id, promotion_from_record_id, promotion_from_target_id, promotion_mode,
        logs, log_path, operator, started_at, finished_at, created_at, target_snapshot_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      Number(payload.targetId),
      Number(payload.projectId),
      payload.projectName,
      payload.envName,
      payload.branch,
      payload.commitSha || '',
      payload.commitMessage || '',
      payload.commitAuthor || '',
      payload.status || 'running',
      payload.releasePath || '',
      payload.backupPath || '',
      payload.action || 'deploy',
      normalizeRecordId(payload.sourceRecordId) || null,
      normalizeRecordId(payload.restoredRecordId) || null,
      normalizeRecordId(payload.backupRecordId) || null,
      normalizeRecordId(payload.promotionPipelineId) || null,
      normalizeRecordId(payload.promotionFromRecordId) || null,
      normalizeRecordId(payload.promotionFromTargetId) || null,
      String(payload.promotionMode || ''),
      '[]',
      '',
      payload.operator || '',
      ts,
      payload.finishedAt || '',
      ts,
      targetSnapshot ? JSON.stringify(targetSnapshot) : null
    );
  const recordId = Number(result.lastInsertRowid);
  const logPath = await writeRecordLogs(recordId, payload.logs || []);
  db.prepare('UPDATE deploy_records SET log_path = ? WHERE id = ?').run(logPath, recordId);
  return getRecord(recordId);
}

/**
 * 更新发布记录
 * @param {number} id - 发布记录 ID
 * @param {Object} patch - 更新字段
 * @returns {Promise<Object|null>} 更新后的发布记录
 */
export async function updateRecord(id, patch) {
  const db = await getDeployDb();
  const current = await getRecord(id);
  if (!current) return null;
  let nextLogPath = current.logPath || '';
  if (patch.logs) {
    nextLogPath = await writeRecordLogs(id, patch.logs);
  }
  /** 提交变化时重置探测标记，允许后台按新提交重新补全元信息 */
  const commitChanged = patch.commitSha !== undefined && String(patch.commitSha || '') !== String(current.commitSha || '');
  /** #43 P2-2：以 failed 结束且带日志时落库失败根因；状态不是 failed 时清空 */
  const nextStatus = patch.status ?? current.status;
  if (nextStatus === 'success') getDeployLeaseSignal();
  let nextErrorSummary = current.errorSummary || null;
  if (nextStatus !== 'failed') nextErrorSummary = null;
  else if (patch.logs) nextErrorSummary = summarizeFailedRecordLogs(patch.logs) || nextErrorSummary;
  db.prepare(
    `UPDATE deploy_records
     SET commit_sha = ?, commit_message = ?, commit_author = ?, status = ?, release_path = ?, backup_path = ?,
         action = ?, source_record_id = ?, restored_record_id = ?, backup_record_id = ?,
         promotion_pipeline_id = ?, promotion_from_record_id = ?, promotion_from_target_id = ?, promotion_mode = ?,
         logs = ?, log_path = ?, finished_at = ?,
         commit_meta_checked_at = CASE WHEN ? THEN NULL ELSE commit_meta_checked_at END,
         error_summary = ?
     WHERE id = ?`
  ).run(
    patch.commitSha ?? current.commitSha,
    patch.commitMessage ?? current.commitMessage,
    patch.commitAuthor ?? current.commitAuthor,
    patch.status ?? current.status,
    patch.releasePath ?? current.releasePath,
    patch.backupPath ?? current.backupPath,
    patch.action ?? current.action,
    patch.sourceRecordId !== undefined ? normalizeRecordId(patch.sourceRecordId) || null : normalizeRecordId(current.sourceRecordId) || null,
    patch.restoredRecordId !== undefined ? normalizeRecordId(patch.restoredRecordId) || null : normalizeRecordId(current.restoredRecordId) || null,
    patch.backupRecordId !== undefined ? normalizeRecordId(patch.backupRecordId) || null : normalizeRecordId(current.backupRecordId) || null,
    patch.promotionPipelineId !== undefined ? normalizeRecordId(patch.promotionPipelineId) || null : normalizeRecordId(current.promotionPipelineId) || null,
    patch.promotionFromRecordId !== undefined ? normalizeRecordId(patch.promotionFromRecordId) || null : normalizeRecordId(current.promotionFromRecordId) || null,
    patch.promotionFromTargetId !== undefined ? normalizeRecordId(patch.promotionFromTargetId) || null : normalizeRecordId(current.promotionFromTargetId) || null,
    patch.promotionMode !== undefined ? String(patch.promotionMode || '') : String(current.promotionMode || ''),
    '[]',
    nextLogPath,
    patch.finishedAt ?? current.finishedAt ?? '',
    commitChanged ? 1 : 0,
    serializeErrorSummary(nextErrorSummary),
    Number(id)
  );
  return getRecord(id);
}

/**
 * 同步事务内向既有发布记录追加日志条目（保持原日志顺序，兼容内联 logs 与 log_path 文件存储）。
 * 任何读写异常仅记 warn，绝不外抛影响调用方主流程。
 * @param {number} recordId - 发布记录 ID
 * @param {Array<{ level?: string, message: string, stage?: string, source?: string, code?: string, timestamp?: string }>} entries - 待追加日志条目
 * @returns {Promise<boolean>} 是否追加成功
 */
export async function appendRecordLogs(recordId, entries = []) {
  const normalizedId = normalizeRecordId(recordId);
  if (!normalizedId || !Array.isArray(entries) || entries.length === 0) return false;
  try {
    const db = await getDeployDb();
    const teamId = getRequestTeamId();
    const ts = now();
    const normalizedEntries = entries
      .filter((entry) => entry && typeof entry === 'object' && String(entry.message || '').trim())
      .map((entry) => ({
        level: String(entry.level || 'info'),
        message: String(entry.message || ''),
        stage: String(entry.stage || 'auto-sync'),
        ...(entry.source ? { source: String(entry.source) } : {}),
        ...(entry.code ? { code: String(entry.code) } : {}),
        timestamp: entry.timestamp || ts,
      }));
    if (!normalizedEntries.length) return false;

    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db
        .prepare('SELECT id, logs, log_path FROM deploy_records WHERE id = ? AND team_id = ?')
        .get(normalizedId, teamId);
      if (!row) {
        db.exec('COMMIT');
        return false;
      }

      let existingLogs = [];
      if (row.log_path) {
        try {
          const content = fsSync.readFileSync(row.log_path, 'utf8');
          if (content) existingLogs = parseJson(content, []);
        } catch {
          existingLogs = parseJson(row.logs, []);
        }
      } else {
        existingLogs = parseJson(row.logs, []);
      }
      if (!Array.isArray(existingLogs)) existingLogs = [];

      const nextLogs = [...existingLogs, ...normalizedEntries];
      const nextLogPath = row.log_path || getRecordLogPath(normalizedId);
      fsSync.mkdirSync(path.dirname(nextLogPath), { recursive: true });
      fsSync.writeFileSync(nextLogPath, JSON.stringify(nextLogs), 'utf8');

      db.prepare('UPDATE deploy_records SET logs = ?, log_path = ? WHERE id = ? AND team_id = ?')
        .run('[]', nextLogPath, normalizedId, teamId);
      db.exec('COMMIT');
      return true;
    } catch (txError) {
      try { db.exec('ROLLBACK'); } catch {}
      throw txError;
    }
  } catch (error) {
    console.warn(`[deploy-store] 追加发布记录 #${normalizedId} 日志失败:`, error?.message || error);
    return false;
  }
}

/**
 * 记录发布 / 回滚的生效分界状态（不校验部署租约）。
 * @description reload 成功后立即调用：即使之后成功状态写库失败、租约丢失或进程退出，
 * 接管与中断恢复也能据此把记录补记为成功，而不是误标为「已停止」。
 * 同时把成功所需的提交、目录与关联记录字段先落库，补记时字段完整。
 * 只写 release_state / release_state_at 与传入字段，不改 status；同一状态重复调用幂等（保留首次时间）。
 * @param {number} id - 发布记录 ID
 * @param {'effective'|'reload_unknown'} releaseState - 生效分界状态
 * @param {Object} [fields] - 可选的成功字段（commitSha、commitMessage、commitAuthor、releasePath、backupPath、restoredRecordId、backupRecordId）
 * @returns {Promise<boolean>} 是否写入成功（记录不存在或不属于当前团队时为 false）
 */
export async function markRecordReleaseState(id, releaseState, fields = {}) {
  if (![RECORD_RELEASE_STATES.effective, RECORD_RELEASE_STATES.reloadUnknown].includes(releaseState)) {
    throw new Error(`不支持的发布生效状态：${releaseState}`);
  }
  const db = await getDeployDb();
  const pick = (value) => (value === undefined ? null : value);
  const pickId = (value) => (value === undefined ? null : normalizeRecordId(value) || null);
  const result = db.prepare(
    `UPDATE deploy_records
     SET release_state_at = CASE WHEN release_state = ? THEN COALESCE(release_state_at, ?) ELSE ? END,
         release_state = ?,
         commit_sha = COALESCE(?, commit_sha),
         commit_message = COALESCE(?, commit_message),
         commit_author = COALESCE(?, commit_author),
         release_path = COALESCE(?, release_path),
         backup_path = COALESCE(?, backup_path),
         restored_record_id = CASE WHEN ? THEN ? ELSE restored_record_id END,
         backup_record_id = CASE WHEN ? THEN ? ELSE backup_record_id END
     WHERE id = ? AND team_id = ? AND release_state != ?`
  ).run(
    releaseState, now(), now(),
    releaseState,
    pick(fields.commitSha),
    pick(fields.commitMessage),
    pick(fields.commitAuthor),
    pick(fields.releasePath),
    pick(fields.backupPath),
    fields.restoredRecordId !== undefined ? 1 : 0, pickId(fields.restoredRecordId),
    fields.backupRecordId !== undefined ? 1 : 0, pickId(fields.backupRecordId),
    Number(id),
    getRequestTeamId(),
    RECORD_RELEASE_STATES.reconciled
  );
  return result.changes > 0;
}

/**
 * 已生效记录的成功状态兜底落库（不校验部署租约）。
 * @description 任务本身写成功失败（例如 reload 之后租约丢失）时调用。只对已标记 effective、
 * 且仍为 running 或已被接管标成 stopped 的本记录生效，写为 success + reconciled；
 * 不会覆盖 failed / success，也不会影响其他记录。
 * @param {number} id - 发布记录 ID
 * @param {Object} payload - 成功字段（与 updateRecord 的成功 payload 一致，可含 logs）
 * @returns {Promise<Object|null>} 补记后的记录；条件不满足时为 null
 */
export async function finalizeEffectiveRecord(id, payload = {}) {
  const db = await getDeployDb();
  const current = await getRecord(id);
  if (!current || current.releaseState !== RECORD_RELEASE_STATES.effective || !['running', 'stopped'].includes(current.status)) {
    return null;
  }
  let logPath = current.logPath || '';
  if (Array.isArray(payload.logs)) {
    logPath = await writeRecordLogs(id, payload.logs);
  }
  const finishedAt = payload.finishedAt || now();
  const result = db.prepare(
    `UPDATE deploy_records
     SET status = 'success', release_state = ?, release_state_at = ?,
         commit_sha = COALESCE(?, commit_sha), commit_message = COALESCE(?, commit_message), commit_author = COALESCE(?, commit_author),
         release_path = COALESCE(?, release_path), backup_path = COALESCE(?, backup_path),
         logs = '[]', log_path = ?, finished_at = ?, error_summary = NULL
     WHERE id = ? AND team_id = ? AND release_state = ? AND status IN ('running', 'stopped')`
  ).run(
    RECORD_RELEASE_STATES.reconciled,
    now(),
    payload.commitSha ?? null,
    payload.commitMessage ?? null,
    payload.commitAuthor ?? null,
    payload.releasePath ?? null,
    payload.backupPath ?? null,
    logPath,
    finishedAt,
    Number(id),
    getRequestTeamId(),
    RECORD_RELEASE_STATES.effective
  );
  return result.changes > 0 ? getRecord(id) : null;
}

/**
 * 获取发布记录详情
 * @description 只读本地数据库；仅当 scheduleCommitHydration 为 true（用户查看详情）时异步补全提交元信息，
 * 发布流程内部的 create/update 调用不会触发任何 GitLab 请求。
 * @param {number} id - 发布记录 ID
 * @param {{ gitlabToken?: string, gitlabHost?: string, scheduleCommitHydration?: boolean }} options - 查询选项
 * @returns {Promise<Object|null>} 发布记录
 */
export async function getRecord(id, options = {}) {
  const db = await getDeployDb();
  const row = db
    .prepare(
      `SELECT r.*, t.project_description, t.project_path, t.repository_url, t.project_type, t.server_id, s.name AS server_name, s.host AS server_host
       FROM deploy_records r
       LEFT JOIN deploy_targets t ON t.id = r.target_id
       LEFT JOIN deploy_servers s ON s.id = t.server_id
       WHERE r.id = ? AND r.team_id = ?`
    )
    .get(Number(id), getRequestTeamId());
  const record = mapRecord(row, { includeLogs: false });
  if (!record) return null;
  record.logs = await readRecordLogs(row);
  if (options.scheduleCommitHydration) scheduleRecordCommitHydration([record], options);
  return decorateRecordState(db, [record])[0] || record;
}

/**
 * 获取部署目标当前最新成功发布记录。
 * @description 发布流程内部调用，只读本地数据库，不触发 GitLab 请求。
 * @param {number} targetId - 部署目标 ID
 * @param {Object} [_options] - 兼容保留的查询选项
 * @returns {Promise<Object|null>} 当前成功记录
 */
export async function getLatestSuccessfulRecord(targetId, _options = {}) {
  const db = await getDeployDb();
  const row = db
    .prepare(
      `SELECT r.*, t.project_description, t.project_path, t.repository_url, t.project_type, t.server_id, s.name AS server_name, s.host AS server_host
       FROM deploy_records r
       LEFT JOIN deploy_targets t ON t.id = r.target_id
       LEFT JOIN deploy_servers s ON s.id = t.server_id
       WHERE r.target_id = ? AND r.status = 'success'
       ORDER BY r.started_at DESC, r.id DESC
       LIMIT 1`
    )
    .get(Number(targetId));
  const record = mapRecord(row, { includeLogs: false });
  if (!record) return null;
  return decorateRecordState(db, [record])[0] || record;
}

/**
 * 清理指定项目超过保留上限的历史记录
 * @param {number} projectId - 项目 ID
 * @param {number} keepCount - 保留条数
 * @returns {Promise<{deletedRecords: number}>} 清理结果
 */
export async function pruneProjectRecords(projectId, keepCount = DEPLOY_RECORD_KEEP_PER_PROJECT) {
  const db = await getDeployDb();
  const safeProjectId = Number(projectId || 0);
  const safeKeepCount = Math.max(1, Number(keepCount || DEPLOY_RECORD_KEEP_PER_PROJECT || 20));
  if (!safeProjectId) return { deletedRecords: 0 };

  const rows = db
    .prepare(
      `SELECT id, log_path
       FROM deploy_records
       WHERE project_id = ? AND status != 'running'
       ORDER BY started_at DESC, id DESC
       LIMIT -1 OFFSET ?`
    )
    .all(safeProjectId, safeKeepCount);

  if (!rows.length) return { deletedRecords: 0 };

  const ids = rows.map((row) => Number(row.id)).filter(Boolean);
  db.prepare(`DELETE FROM deploy_records WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  await Promise.all(rows.map((row) => deleteRecordLogFile(row.log_path)));
  return { deletedRecords: ids.length };
}

/**
 * 清理指定部署目标超过备份保留上限的回滚引用。
 * @param {number} targetId - 部署目标 ID
 * @param {number} keepCount - 可回滚版本保留数量
 * @returns {Promise<{clearedRecords: number}>} 清理结果
 */
export async function pruneTargetBackupReferences(targetId, keepCount) {
  const db = await getDeployDb();
  const safeTargetId = Number(targetId || 0);
  const safeKeepCount = Math.max(1, Number(keepCount || 8));
  if (!safeTargetId) return { clearedRecords: 0 };

  const rows = db
    .prepare(
      `SELECT id
       FROM deploy_records
       WHERE target_id = ? AND status != 'running' AND backup_path != ''
       ORDER BY started_at DESC, id DESC
       LIMIT -1 OFFSET ?`
    )
    .all(safeTargetId, safeKeepCount);

  if (!rows.length) return { clearedRecords: 0 };

  const ids = rows.map((row) => Number(row.id)).filter(Boolean);
  db.prepare(`UPDATE deploy_records SET backup_path = '', backup_record_id = NULL WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  return { clearedRecords: ids.length };
}

/**
 * 按远程实际删除的备份路径精确清理发布记录中的回滚引用。
 * @param {number} targetId - 部署目标 ID（传 0 时按精确路径全局匹配当前团队）
 * @param {string[]} deletedPaths - 远程已被删除的备份目录绝对路径列表
 * @returns {Promise<{clearedRecords: number}>} 清理结果
 */
export async function clearTargetBackupReferencesByPaths(targetId, deletedPaths = []) {
  const db = await getDeployDb();
  const safePaths = [...new Set((deletedPaths || []).map((p) => String(p || '').trim()).filter(Boolean))];
  if (!safePaths.length) return { clearedRecords: 0 };

  const safeTargetId = Number(targetId || 0);
  const placeholders = safePaths.map(() => '?').join(',');
  let rows;
  if (safeTargetId > 0) {
    rows = db
      .prepare(
        `SELECT id
         FROM deploy_records
         WHERE target_id = ? AND status != 'running' AND backup_path IN (${placeholders})`
      )
      .all(safeTargetId, ...safePaths);
  } else {
    const teamId = getRequestTeamId();
    rows = db
      .prepare(
        `SELECT id
         FROM deploy_records
         WHERE team_id = ? AND status != 'running' AND backup_path IN (${placeholders})`
      )
      .all(teamId, ...safePaths);
  }

  if (!rows.length) return { clearedRecords: 0 };
  const ids = rows.map((row) => Number(row.id)).filter(Boolean);
  db.prepare(`UPDATE deploy_records SET backup_path = '', backup_record_id = NULL WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  return { clearedRecords: ids.length };
}

/**
 * 清空指定部署目标全部非运行中发布记录的回滚引用（用于目标切换服务器时使旧回滚点失效，#63）。
 * @param {number} targetId - 部署目标 ID
 * @returns {Promise<{clearedRecords: number}>} 清理结果
 */
export async function clearAllTargetBackupReferences(targetId) {
  const db = await getDeployDb();
  const safeTargetId = Number(targetId || 0);
  if (!safeTargetId) return { clearedRecords: 0 };
  const result = db
    .prepare(
      `UPDATE deploy_records
       SET backup_path = '', backup_record_id = NULL
       WHERE target_id = ? AND status != 'running' AND backup_path != ''`
    )
    .run(safeTargetId);
  return { clearedRecords: Number(result?.changes || 0) };
}

/** 目标仍指向预期新目录时，清理旧真实目录及旧配置路径对应的回滚引用。 */
export async function clearRetiredRootBackupReferences(targetId, { realRoot, previousDeployRoot, nextDeployRoot, serverId }) {
  const db = await getDeployDb();
  const rows = db.prepare(
    `SELECT id, backup_path FROM deploy_records
     WHERE target_id = ? AND status != 'running' AND backup_path != ''`
  ).all(targetId);
  const ids = rows
    .filter((row) => backupPathBelongsToDeployRoot(row.backup_path, realRoot, [previousDeployRoot]))
    .map((row) => row.id);
  if (!ids.length) return;

  db.prepare(
    `UPDATE deploy_records SET backup_path = '', backup_record_id = NULL
     WHERE id IN (${ids.map(() => '?').join(',')}) AND status != 'running'
       AND EXISTS (SELECT 1 FROM deploy_targets WHERE id = ? AND deploy_root = ? AND server_id = ?)`
  ).run(...ids, targetId, nextDeployRoot, serverId);
}

/**
 * 持久化固定部署目标生效的外置状态仓根路径（首次建仓/发布后固化，防止增删父目标导致状态仓漂移，#63）。
 * @param {number} targetId - 部署目标 ID
 * @param {string} stateRoot - 外置状态仓绝对路径（传空串表示重置）
 * @returns {Promise<boolean>} 是否更新成功
 */
export async function updateTargetStateRoot(targetId, stateRoot = '') {
  const db = await getDeployDb();
  const safeTargetId = Number(targetId || 0);
  if (!safeTargetId) return false;
  const cleanRoot = String(stateRoot || '').trim();
  const result = db
    .prepare('UPDATE deploy_targets SET state_root = ? WHERE id = ?')
    .run(cleanRoot, safeTargetId);
  return Number(result?.changes || 0) > 0;
}

/**
 * 按远程真实存活备份路径集合校准目标回滚引用，自动隐藏远程已被删除或淘汰的死回滚入口。
 * @param {number} targetId - 部署目标 ID
 * @param {Object} options - 校准选项
 * @param {string[]} [options.deletedPaths=[]] - 本次明确删除的备份路径
 * @param {string[]|null} [options.survivingPaths=null] - 远程全量存活的备份绝对路径（非 null 时执行全集对齐）
 * @returns {Promise<{clearedRecords: number}>} 校准结果
 */
export async function syncTargetBackupReferences(targetId, options = {}) {
  const db = await getDeployDb();
  const safeTargetId = Number(targetId || 0);
  if (!safeTargetId) return { clearedRecords: 0 };

  const deletedSet = new Set((options.deletedPaths || []).map((p) => String(p || '').trim()).filter(Boolean));
  const survivingSet = Array.isArray(options.survivingPaths)
    ? new Set(options.survivingPaths.map((p) => String(p || '').trim()).filter(Boolean))
    : null;

  const rows = db
    .prepare(
      `SELECT id, backup_path
       FROM deploy_records
       WHERE target_id = ? AND status != 'running' AND backup_path != ''`
    )
    .all(safeTargetId);

  const idsToClear = [];
  for (const row of rows) {
    const bp = String(row.backup_path || '').trim();
    if (!bp) continue;
    if (deletedSet.has(bp)) {
      idsToClear.push(Number(row.id));
      continue;
    }
    if (survivingSet !== null && !survivingSet.has(bp)) {
      idsToClear.push(Number(row.id));
    }
  }

  if (!idsToClear.length) return { clearedRecords: 0 };
  db.prepare(`UPDATE deploy_records SET backup_path = '', backup_record_id = NULL WHERE id IN (${idsToClear.map(() => '?').join(',')})`).run(...idsToClear);
  return { clearedRecords: idsToClear.length };
}

/**
 * 查询指定部署目标集合下仍指向非空 backup_path 的发布记录（用于存储治理扫描比对孤儿备份）。
 * @param {number[]} targetIds - 部署目标 ID 列表
 * @returns {Promise<Array<{id: number, targetId: number, backupPath: string, branch: string, commitSha: string, finishedAt: string, action: string}>>}
 */
export async function listBackupReferencesByTargetIds(targetIds = []) {
  const db = await getDeployDb();
  const ids = [...new Set((targetIds || []).map((id) => Number(id || 0)).filter((id) => id > 0))];
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT id, target_id, backup_path, branch, commit_sha, finished_at, started_at, action
       FROM deploy_records
       WHERE target_id IN (${placeholders}) AND backup_path != ''
       ORDER BY started_at DESC, id DESC`
    )
    .all(...ids);
  return rows.map((row) => ({
    id: Number(row.id),
    targetId: Number(row.target_id),
    backupPath: String(row.backup_path || ''),
    branch: String(row.branch || ''),
    commitSha: String(row.commit_sha || ''),
    finishedAt: String(row.finished_at || row.started_at || ''),
    action: String(row.action || 'deploy'),
  }));
}

/**
 * 获取发布记录列表
 * @param {Object} query - 查询参数
 * @returns {Promise<{items: Object[], total: number, page: number, pageSize: number}>} 发布记录分页
 */
export async function listRecords(query = {}) {
  const db = await getDeployDb();
  const params = [getRequestTeamId()];
  const page = Math.max(1, Number(query.page || 1));
  const pageSize = Math.min(100, Math.max(1, Number(query.pageSize || query.perPage || 10)));
  const offset = (page - 1) * pageSize;
  const whereParts = ['r.team_id = ?'];
  /** 计数查询仅在筛选条件引用部署目标字段时才关联 deploy_targets，默认列表直接走 team 索引计数 */
  let countNeedsTargetJoin = false;
  if (query.targetId) {
    whereParts.push('r.target_id = ?');
    params.push(Number(query.targetId));
  } else {
    const conditions = [];
    const projectId = Number(query.projectId || 0);
    const projectPath = String(query.projectPath || '').trim();
    const projectName = String(query.projectName || '').trim();
    if (projectId) {
      conditions.push('r.project_id = ?', '(r.target_snapshot_json IS NULL AND t.project_id = ?)');
      params.push(projectId, projectId);
    }
    if (projectPath) {
      conditions.push("COALESCE(json_extract(r.target_snapshot_json, '$.project_path'), t.project_path) = ?");
      params.push(projectPath);
    }
    if (projectName) {
      conditions.push('r.project_name = ?', '(r.target_snapshot_json IS NULL AND t.project_name = ?)');
      params.push(projectName, projectName);
    }
    if (conditions.length) {
      whereParts.push(`(${conditions.join(' OR ')})`);
      countNeedsTargetJoin = true;
    }
  }
  const serverId = Number(query.serverId || 0);
  if (serverId) {
    whereParts.push("COALESCE(json_extract(r.target_snapshot_json, '$.server_id'), t.server_id) = ?");
    params.push(serverId);
    countNeedsTargetJoin = true;
  }
  const projectType = String(query.projectType || '').trim();
  if (projectType === 'frontend' || projectType === 'backend') {
    whereParts.push("COALESCE(json_extract(r.target_snapshot_json, '$.project_type'), t.project_type) = ?");
    params.push(projectType);
    countNeedsTargetJoin = true;
  }
  const branch = String(query.branch || '').trim();
  if (branch) {
    whereParts.push('r.branch = ?');
    params.push(branch);
  }
  const operator = String(query.operator || '').trim();
  if (operator) {
    whereParts.push('r.operator LIKE ?');
    params.push(`%${operator}%`);
  }
  const action = String(query.action || '').trim();
  if (action) {
    whereParts.push('r.action = ?');
    params.push(action);
  }
  const whereSql = ` WHERE ${whereParts.join(' AND ')}`;
  const fromSql = `
    SELECT r.*, t.project_description, t.project_path, t.repository_url, t.project_type, t.server_id, s.name AS server_name, s.host AS server_host
    FROM deploy_records r
    LEFT JOIN deploy_targets t ON t.id = r.target_id
    LEFT JOIN deploy_servers s ON s.id = t.server_id
    ${whereSql}
  `;
  const countSql = `
    SELECT COUNT(*) AS total
    FROM deploy_records r
    ${countNeedsTargetJoin ? 'LEFT JOIN deploy_targets t ON t.id = r.target_id' : ''}
    ${whereSql}
  `;
  const total = Number(db.prepare(countSql).get(...params)?.total || 0);
  const items = db
    .prepare(`${fromSql} ORDER BY r.started_at DESC, r.id DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, offset)
    .map((row) => mapRecord(row, { includeLogs: false }));
  scheduleRecordCommitHydration(items, { gitlabToken: query.gitlabToken, gitlabHost: query.gitlabHost });
  decorateRecordState(db, items);
  return { items, total, page, pageSize };
}

/**
 * 生成中央部署数据库的一致性快照文件。
 * @description 基于 VACUUM INTO，WAL 模式下也能包含尚未检查点的最新数据，可用于运维备份。
 * @param {string} backupPath 快照文件路径（必须不存在）
 * @returns {Promise<string>} 快照文件路径
 */
export async function createDeployDbSnapshot(backupPath) {
  const db = await getDeployDb();
  backupDeployDbFile(db, backupPath);
  return backupPath;
}

/**
 * 关闭并释放当前数据库连接，用于数据库同步替换
 * @returns {void}
 */
export function closeDeployDb() {
  if (dbInstance) {
    try {
      dbInstance.close();
      console.log('[deploy-store] 数据库连接已安全关闭释放');
    } catch (e) {
      console.error('[deploy-store] 关闭数据库连接失败:', e);
    }
    dbInstance = null;
  }
}

/**
 * 获取 JDK 列表
 * @returns {Promise<Object[]>} JDK 列表
 */
export async function listJdks() {
  const db = await getDeployDb();
  return db
    .prepare('SELECT * FROM build_jdks WHERE team_id = ? ORDER BY name ASC, id DESC')
    .all(getRequestTeamId())
    .map(mapJdk);
}

/**
 * 转换本机构建 JDK 数据。
 * @param {Object} row 数据库行
 * @returns {Object|null} JDK 配置
 */
function mapJdk(row) {
  if (!row) return null;
  return {
    id: row.id,
    teamId: row.team_id || 'legacy-team',
    name: row.name,
    homePath: row.home_path,
    javaVersion: row.java_version || '',
    majorVersion: Number(row.major_version || 0),
    vendor: row.vendor || '',
    arch: row.arch || '',
    status: row.status || 'unknown',
    statusOutput: row.status_output || '',
    lastCheckedAt: row.last_checked_at || '',
    remark: row.remark || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 获取 JDK 详情
 * @param {number} id - JDK ID
 * @returns {Promise<Object|null>} JDK 详情
 */
export async function getJdk(id) {
  const db = await getDeployDb();
  const row = db.prepare('SELECT * FROM build_jdks WHERE id = ? AND team_id = ?').get(Number(id), getRequestTeamId());
  return mapJdk(row);
}

/**
 * 从别名中提取 Java 主版本号
 * @param {string} alias - JDK 别名或版本号
 * @returns {number|null} Java 主版本号
 */
function parseMajorVersionFromAlias(alias) {
  const str = String(alias || '').trim();
  if (!str) return null;
  // 兼容 1.8 -> 8, 1.7 -> 7, 1.6 -> 6
  if (/^1\.[678]$/.test(str)) {
    return Number(str.split('.')[1]);
  }
  // 匹配类似 "Java 8", "JDK 8", "8" 等中的版本号数字
  const match = str.match(/(?:java|openjdk|jdk)?\s*(\d+)/i);
  if (match) {
    const num = Number(match[1]);
    // 兼容 1.8.x 的前缀情况
    if (num === 1) {
      const matchSub = str.match(/1\.([6789])/);
      if (matchSub) return Number(matchSub[1]);
    }
    return num;
  }
  return null;
}

/**
 * 根据别名获取本地首个检测通过的可用 JDK，支持主版本自动匹配和向下兼容
 * @param {string} alias - JDK 别名
 * @returns {Promise<Object|null>} JDK 详情
 */
export async function findJdkByAlias(alias) {
  if (!alias) return null;
  const db = await getDeployDb();
  
  // 1. 尝试完全匹配名称
  const exactRow = db.prepare("SELECT * FROM build_jdks WHERE name = ? AND status = 'available' LIMIT 1").get(String(alias).trim());
  if (exactRow) return mapJdk(exactRow);

  // 2. 提取所要求的主版本
  const reqVer = parseMajorVersionFromAlias(alias);
  if (!reqVer) return null;

  // 查询所有本地可用的 JDK
  const rows = db.prepare("SELECT * FROM build_jdks WHERE status = 'available'").all();
  const jdks = rows.map(mapJdk);

  // 3. 寻找精确匹配主版本的 JDK
  const exactMatch = jdks.find(j => j.majorVersion === reqVer);
  if (exactMatch) return exactMatch;

  // 4. 寻找比项目要求高、且相差最小的 JDK (向下兼容)
  const higherJdks = jdks
    .filter(j => j.majorVersion > reqVer)
    .sort((a, b) => a.majorVersion - b.majorVersion);
  if (higherJdks.length > 0) {
    const selected = { ...higherJdks[0] };
    selected.isDownwardCompatible = true;
    selected.originalRequiredVersion = reqVer;
    return selected;
  }

  return null;
}

/**
 * 新增 JDK 配置
 * @param {Object} payload - JDK 参数
 * @returns {Promise<Object>} 新增后的 JDK 配置
 */
export async function createJdk(payload) {
  if (!payload.name || !payload.homePath) {
    throw new Error('JDK 名称和路径不能为空');
  }
  if (!path.isAbsolute(String(payload.homePath)) || /[\r\n\0]/.test(String(payload.homePath))) {
    throw new Error('本机 JDK JAVA_HOME 必须使用合法绝对路径');
  }
  const db = await getDeployDb();
  const ts = now();
  const result = db
    .prepare(
      `INSERT INTO build_jdks
       (team_id, name, home_path, java_version, major_version, vendor, arch, status, status_output, last_checked_at, remark, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      getRequestTeamId(),
      payload.name.trim(),
      payload.homePath.trim(),
      payload.javaVersion || '',
      Number(payload.majorVersion || 0) || null,
      payload.vendor || '',
      payload.arch || '',
      payload.status || 'unknown',
      payload.statusOutput || '',
      payload.lastCheckedAt || '',
      payload.remark || '',
      ts,
      ts
    );
  return getJdk(Number(result.lastInsertRowid));
}

/**
 * 更新 JDK 配置
 * @param {number} id - JDK ID
 * @param {Object} payload - JDK 参数
 * @returns {Promise<Object|null>} 更新后的 JDK 配置
 */
export async function updateJdk(id, payload) {
  if (!payload.name || !payload.homePath) {
    throw new Error('JDK 名称和路径不能为空');
  }
  if (!path.isAbsolute(String(payload.homePath)) || /[\r\n\0]/.test(String(payload.homePath))) {
    throw new Error('本机 JDK JAVA_HOME 必须使用合法绝对路径');
  }
  const db = await getDeployDb();
  const row = db.prepare('SELECT id FROM build_jdks WHERE id = ?').get(Number(id));
  if (!row) return null;
  db.prepare(
    `UPDATE build_jdks
     SET name = ?, home_path = ?, status = 'unknown', status_output = '', last_checked_at = '', remark = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    payload.name.trim(),
    payload.homePath.trim(),
    payload.remark || '',
    now(),
    Number(id)
  );
  return getJdk(id);
}

/**
 * 删除 JDK 配置
 * @param {number} id - JDK ID
 * @returns {Promise<Object>} 删除结果
 */
export async function deleteJdk(id) {
  const db = await getDeployDb();
  const jdkId = Number(id);
  // 检查是否有部署目标在使用此 JDK
  const target = db
    .prepare(
      `SELECT t.id, t.project_name
       FROM deploy_targets t
       LEFT JOIN backend_target_configs b ON b.target_id = t.id
       WHERE t.jdk_id = ? OR b.build_jdk_id = ? LIMIT 1`
    )
    .get(jdkId, jdkId);
  if (target) {
    throw new Error(`无法删除：部署目标 "${target.project_name}" 正在使用此 JDK 配置`);
  }
  const result = db.prepare('DELETE FROM build_jdks WHERE id = ?').run(jdkId);
  return { deletedJdks: result.changes || 0 };
}

/**
 * 更新本机构建 JDK 检测结果。
 * @param {number} id JDK ID
 * @param {Object} detection 检测结果
 * @returns {Promise<Object|null>} 更新后的 JDK
 */
export async function updateJdkDetection(id, detection) {
  const db = await getDeployDb();
  const checkedAt = now();
  const result = db
    .prepare(
      `UPDATE build_jdks
       SET java_version = ?, major_version = ?, vendor = ?, arch = ?, status = ?, status_output = ?, last_checked_at = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(
      detection.javaVersion || '',
      Number(detection.majorVersion || 0) || null,
      detection.vendor || '',
      detection.arch || '',
      detection.status || 'unknown',
      detection.statusOutput || '',
      checkedAt,
      checkedAt,
      Number(id)
    );
  return result.changes ? getJdk(id) : null;
}

/**
 * 更新后端服务运行状态缓存。
 * @param {number} targetId 部署目标 ID
 * @param {Object} status 状态信息
 * @returns {Promise<Object|null>} 更新后的目标
 */
export async function updateBackendServiceStatus(targetId, status) {
  const db = await getDeployDb();
  db.prepare(
    `UPDATE backend_target_configs
     SET service_status = ?, last_status_output = ?, last_status_at = ?, updated_at = ?
     WHERE target_id = ?`
  ).run(status.status || 'unknown', status.output || '', now(), now(), Number(targetId));
  return getTarget(targetId);
}

/**
 * 获取服务器 Java 运行时列表。
 * @param {number} serverId 服务器 ID
 * @returns {Promise<Object[]>} 运行时列表
 */
export async function listServerJavaRuntimes(serverId) {
  const db = await getDeployDb();
  return db
    .prepare('SELECT * FROM server_java_runtimes WHERE server_id = ? ORDER BY major_version ASC, name ASC, id ASC')
    .all(Number(serverId))
    .map(mapServerJavaRuntime);
}

/**
 * 转换服务器 Java 运行时。
 * @param {Object} row 数据库行
 * @returns {Object|null} 运行时
 */
function mapServerJavaRuntime(row) {
  if (!row) return null;
  return {
    id: row.id,
    serverId: row.server_id,
    name: row.name,
    homePath: row.home_path,
    javaVersion: row.java_version || '',
    majorVersion: Number(row.major_version || 0),
    vendor: row.vendor || '',
    arch: row.arch || '',
    status: row.status || 'unknown',
    statusOutput: row.status_output || '',
    lastCheckedAt: row.last_checked_at || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 获取服务器 Java 运行时。
 * @param {number} id 运行时 ID
 * @returns {Promise<Object|null>} 运行时
 */
export async function getServerJavaRuntime(id) {
  const db = await getDeployDb();
  return mapServerJavaRuntime(db.prepare('SELECT * FROM server_java_runtimes WHERE id = ?').get(Number(id)));
}

/**
 * 保存服务器 Java 运行时。
 * @param {number} serverId 服务器 ID
 * @param {Object} payload 保存参数
 * @returns {Promise<Object>} 运行时
 */
export async function createServerJavaRuntime(serverId, payload) {
  const db = await getDeployDb();
  if (!hasServer(db, serverId)) throw new Error('部署服务器不存在');
  if (!String(payload.name || '').trim() || !String(payload.homePath || '').trim()) throw new Error('运行时名称和 JAVA_HOME 必填');
  if (!path.posix.isAbsolute(String(payload.homePath)) || /[\r\n\0]/.test(String(payload.homePath))) {
    throw new Error('服务器 JAVA_HOME 必须使用合法绝对路径');
  }
  const ts = now();
  const result = db
    .prepare(
      `INSERT INTO server_java_runtimes
       (server_id, name, home_path, java_version, major_version, vendor, arch, status, status_output, last_checked_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(Number(serverId), payload.name.trim(), payload.homePath.trim(), '', null, '', '', 'unknown', '', '', ts, ts);
  return getServerJavaRuntime(Number(result.lastInsertRowid));
}

/**
 * 删除未被后端部署目标引用的服务器 Java 运行时。
 * @param {number} id 运行时 ID
 * @returns {Promise<{deletedRuntimes: number}>} 删除结果
 */
export async function deleteServerJavaRuntime(id) {
  const db = await getDeployDb();
  const runtimeId = Number(id);
  const target = db.prepare(
    `SELECT t.project_name FROM backend_target_configs b
     INNER JOIN deploy_targets t ON t.id = b.target_id
     WHERE b.server_java_runtime_id = ? LIMIT 1`
  ).get(runtimeId);
  if (target) throw new Error(`服务器运行 JDK 正在被后端项目 ${target.project_name} 使用，无法删除`);
  const result = db.prepare('DELETE FROM server_java_runtimes WHERE id = ?').run(runtimeId);
  return { deletedRuntimes: result.changes || 0 };
}

/**
 * 更新服务器 Java 运行时检测结果。
 * @param {number} id 运行时 ID
 * @param {Object} detection 检测结果
 * @returns {Promise<Object|null>} 运行时
 */
export async function updateServerJavaRuntimeDetection(id, detection) {
  const db = await getDeployDb();
  const ts = now();
  const result = db
    .prepare(
      `UPDATE server_java_runtimes
       SET java_version = ?, major_version = ?, vendor = ?, arch = ?, status = ?, status_output = ?, last_checked_at = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(
      detection.javaVersion || '',
      Number(detection.majorVersion || 0) || null,
      detection.vendor || '',
      detection.arch || '',
      detection.status || 'unknown',
      detection.statusOutput || '',
      ts,
      ts,
      Number(id)
    );
  return result.changes ? getServerJavaRuntime(id) : null;
}

/** 转换部署环境配置，不返回明文凭据。 */
function mapDeployEnvironment(row) {
  if (!row) return null;
  return {
    id: row.id,
    teamId: row.team_id || 'legacy-team',
    name: row.name,
    nacosServerAddr: row.nacos_server_addr || '',
    nacosConsoleUrl: row.nacos_console_url || '',
    nacosNamespace: row.nacos_namespace || '',
    nacosGroup: row.nacos_group || '',
    gatewayTargetId: Number(row.gateway_target_id || 0),
    gatewayPublicUrl: row.gateway_public_url || '',
    status: row.status || 'unknown',
    statusOutput: row.status_output || '',
    lastCheckedAt: row.last_checked_at || '',
    hasCredential: Boolean(row.encrypted_nacos_secret),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 获取环境依赖配置列表。 */
export async function listDeployEnvironments() {
  const db = await getDeployDb();
  return db.prepare('SELECT * FROM deploy_environments WHERE team_id = ? ORDER BY name ASC, id ASC').all(getRequestTeamId()).map(mapDeployEnvironment);
}

/** 获取包含解密凭据的环境依赖配置，仅供服务端内部使用。 */
export async function getDeployEnvironmentWithCredential(id) {
  const db = await getDeployDb();
  const row = db.prepare('SELECT * FROM deploy_environments WHERE id = ? AND team_id = ?').get(Number(id), getRequestTeamId());
  if (!row) return null;
  return { ...mapDeployEnvironment(row), credential: decryptCredential(row.encrypted_nacos_secret) };
}

/** 新增环境依赖配置。 */
export async function createDeployEnvironment(payload) {
  const db = await getDeployDb();
  const name = String(payload.name || '').trim();
  if (!name) throw new Error('环境名称必填');
  const ts = now();
  const secret = encryptCredential({
    username: String(payload.username || ''),
    password: String(payload.password || ''),
    token: String(payload.token || ''),
  });
  const result = db.prepare(
    `INSERT INTO deploy_environments
     (team_id, name, nacos_server_addr, nacos_console_url, nacos_namespace, nacos_group, encrypted_nacos_secret,
      gateway_target_id, gateway_public_url, status, status_output, last_checked_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', '', '', ?, ?)`
  ).run(
    getRequestTeamId(),
    name,
    String(payload.nacosServerAddr || '').trim(),
    String(payload.nacosConsoleUrl || '').trim(),
    String(payload.nacosNamespace || '').trim(),
    String(payload.nacosGroup || 'DEFAULT_GROUP').trim(),
    secret,
    Number(payload.gatewayTargetId || 0) || null,
    String(payload.gatewayPublicUrl || '').trim(),
    ts,
    ts
  );
  return mapDeployEnvironment(db.prepare('SELECT * FROM deploy_environments WHERE id = ?').get(Number(result.lastInsertRowid)));
}

/** 更新环境依赖配置。 */
export async function updateDeployEnvironment(id, payload) {
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const current = db.prepare('SELECT * FROM deploy_environments WHERE id = ? AND team_id = ?').get(Number(id), teamId);
  if (!current) return null;
  const shouldUpdateSecret = ['username', 'password', 'token'].some((key) => String(payload[key] || '').trim());
  const secret = shouldUpdateSecret
    ? encryptCredential({ username: payload.username || '', password: payload.password || '', token: payload.token || '' })
    : current.encrypted_nacos_secret;
  db.prepare(
    `UPDATE deploy_environments
     SET name = ?, nacos_server_addr = ?, nacos_console_url = ?, nacos_namespace = ?, nacos_group = ?,
         encrypted_nacos_secret = ?, gateway_target_id = ?, gateway_public_url = ?, updated_at = ?
     WHERE id = ? AND team_id = ?`
  ).run(
    String(payload.name || current.name).trim(),
    String(payload.nacosServerAddr ?? current.nacos_server_addr ?? '').trim(),
    String(payload.nacosConsoleUrl ?? current.nacos_console_url ?? '').trim(),
    String(payload.nacosNamespace ?? current.nacos_namespace ?? '').trim(),
    String(payload.nacosGroup ?? current.nacos_group ?? 'DEFAULT_GROUP').trim(),
    secret,
    Number(payload.gatewayTargetId ?? current.gateway_target_id ?? 0) || null,
    String(payload.gatewayPublicUrl ?? current.gateway_public_url ?? '').trim(),
    now(),
    Number(id),
    teamId
  );
  return mapDeployEnvironment(db.prepare('SELECT * FROM deploy_environments WHERE id = ? AND team_id = ?').get(Number(id), teamId));
}

/** 删除未被后端目标引用的环境依赖配置。 */
export async function deleteDeployEnvironment(id) {
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  if (!db.prepare('SELECT id FROM deploy_environments WHERE id = ? AND team_id = ?').get(Number(id), teamId)) return { deletedEnvironments: 0 };
  const target = db.prepare(
    `SELECT t.project_name FROM backend_target_configs b
     INNER JOIN deploy_targets t ON t.id = b.target_id
     WHERE b.environment_id = ? LIMIT 1`
  ).get(Number(id));
  if (target) throw new Error(`环境正在被后端项目 ${target.project_name} 使用，无法删除`);
  const result = db.prepare('DELETE FROM deploy_environments WHERE id = ? AND team_id = ?').run(Number(id), teamId);
  return { deletedEnvironments: result.changes || 0 };
}

/** 更新共享环境在线状态。 */
export async function updateDeployEnvironmentStatus(id, status, output = '') {
  const db = await getDeployDb();
  db.prepare(
    `UPDATE deploy_environments SET status = ?, status_output = ?, last_checked_at = ?, updated_at = ? WHERE id = ?`
  ).run(status || 'unknown', output || '', now(), now(), Number(id));
}

/**
 * 创建部署任务持久化记录。
 * @param {Object} payload 任务参数
 * @returns {Promise<Object>} 任务记录
 */
export async function createPersistentDeployTask(payload) {
  const db = await getDeployDb();
  const ts = payload.startedAt || now();
  const result = db
    .prepare(
      `INSERT INTO deploy_tasks
       (target_id, action, status, stage, percent, operator, log_path, result_ref, error, started_at, heartbeat_at, finished_at)
       VALUES (?, ?, 'running', ?, 0, ?, '', '', '', ?, ?, '')`
    )
    .run(Number(payload.targetId), payload.action, payload.stage || 'validate', payload.operator || '', ts, ts);
  return getPersistentDeployTask(Number(result.lastInsertRowid));
}

/**
 * 获取持久化部署任务。
 * @param {number} id 任务 ID
 * @returns {Promise<Object|null>} 任务记录
 */
export async function getPersistentDeployTask(id) {
  const db = await getDeployDb();
  const row = db.prepare('SELECT * FROM deploy_tasks WHERE id = ?').get(Number(id));
  if (!row) return null;
  return {
    id: row.id,
    targetId: row.target_id,
    action: row.action,
    status: row.status,
    stage: row.stage || '',
    percent: Number(row.percent || 0),
    operator: row.operator || '',
    logPath: row.log_path || '',
    resultRef: row.result_ref || '',
    result: row.result_json ? JSON.parse(row.result_json) : null,
    error: row.error || '',
    failureCode: row.failure_code || '',
    startedAt: row.started_at,
    heartbeatAt: row.heartbeat_at,
    finishedAt: row.finished_at || '',
  };
}

/**
 * 更新持久化部署任务。
 * @param {number} id 任务 ID
 * @param {Object} patch 更新字段
 * @returns {Promise<Object|null>} 任务记录
 */
export async function updatePersistentDeployTask(id, patch) {
  const db = await getDeployDb();
  const current = await getPersistentDeployTask(id);
  if (!current) return null;
  const status = patch.status ?? current.status;
  const finishedAt = patch.finishedAt ?? (['success', 'failed', 'stopped', 'interrupted'].includes(status) ? now() : current.finishedAt);
  db.prepare(
    `UPDATE deploy_tasks
     SET status = ?, stage = ?, percent = ?, log_path = ?, result_ref = ?, result_json = ?, error = ?, failure_code = ?, heartbeat_at = ?, finished_at = ?
     WHERE id = ?`
  ).run(
    status,
    patch.stage ?? current.stage,
    Number(patch.percent ?? current.percent),
    patch.logPath ?? current.logPath,
    patch.resultRef ?? current.resultRef,
    JSON.stringify(patch.result ?? current.result ?? null),
    patch.error ?? current.error,
    patch.failureCode ?? current.failureCode ?? '',
    now(),
    finishedAt || '',
    Number(id)
  );
  return getPersistentDeployTask(id);
}

/**
 * 创建后端版本记录。
 * @param {Object} payload 版本参数
 * @returns {Promise<Object>} 版本记录
 */
export async function createBackendRelease(payload) {
  const db = await getDeployDb();
  const ts = now();
  const result = db
    .prepare(
      `INSERT INTO backend_releases
       (target_id, record_id, release_name, release_dir, jar_name, artifact_sha256, commit_sha, status, is_current, created_at, activated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, '')`
    )
    .run(
      Number(payload.targetId),
      Number(payload.recordId || 0) || null,
      payload.releaseName,
      payload.releaseDir,
      payload.jarName,
      payload.artifactSha256,
      payload.commitSha || '',
      payload.status || 'uploaded',
      ts
    );
  return getBackendRelease(Number(result.lastInsertRowid));
}

/**
 * 获取后端版本记录。
 * @param {number} id 版本 ID
 * @returns {Promise<Object|null>} 版本记录
 */
export async function getBackendRelease(id) {
  const db = await getDeployDb();
  const row = db.prepare('SELECT * FROM backend_releases WHERE id = ?').get(Number(id));
  if (!row) return null;
  return {
    id: row.id,
    targetId: row.target_id,
    recordId: Number(row.record_id || 0),
    releaseName: row.release_name,
    releaseDir: row.release_dir,
    jarName: row.jar_name,
    artifactSha256: row.artifact_sha256,
    commitSha: row.commit_sha || '',
    status: row.status,
    isCurrent: Boolean(row.is_current),
    createdAt: row.created_at,
    activatedAt: row.activated_at || '',
  };
}

/**
 * 按发布记录获取后端版本。
 * @param {number} recordId 发布记录 ID
 * @returns {Promise<Object|null>} 后端版本
 */
export async function getBackendReleaseByRecordId(recordId) {
  const db = await getDeployDb();
  const row = db.prepare('SELECT id FROM backend_releases WHERE record_id = ? ORDER BY id DESC LIMIT 1').get(Number(recordId));
  return row ? getBackendRelease(row.id) : null;
}

/**
 * 更新后端版本状态。
 * @param {number} id 版本 ID
 * @param {string} status 状态
 * @returns {Promise<Object|null>} 后端版本
 */
export async function updateBackendReleaseStatus(id, status) {
  const db = await getDeployDb();
  const result = db.prepare('UPDATE backend_releases SET status = ? WHERE id = ?').run(status, Number(id));
  return result.changes ? getBackendRelease(id) : null;
}

/**
 * 获取目标的当前后端版本。
 * @param {number} targetId 目标 ID
 * @returns {Promise<Object|null>} 当前版本
 */
export async function getCurrentBackendRelease(targetId) {
  const db = await getDeployDb();
  const row = db
    .prepare('SELECT id FROM backend_releases WHERE target_id = ? AND is_current = 1 ORDER BY activated_at DESC, id DESC LIMIT 1')
    .get(Number(targetId));
  return row ? getBackendRelease(row.id) : null;
}

/**
 * 激活后端版本。
 * @param {number} releaseId 版本 ID
 * @returns {Promise<Object|null>} 激活版本
 */
export async function activateBackendRelease(releaseId) {
  const db = await getDeployDb();
  const release = await getBackendRelease(releaseId);
  if (!release) return null;
  getDeployLeaseSignal();
  db.exec('BEGIN');
  try {
    db.prepare("UPDATE backend_releases SET is_current = 0, status = CASE WHEN status = 'active' THEN 'inactive' ELSE status END WHERE target_id = ?").run(release.targetId);
    db.prepare("UPDATE backend_releases SET is_current = 1, status = 'active', activated_at = ? WHERE id = ?").run(now(), Number(releaseId));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return getBackendRelease(releaseId);
}

/**
 * 列出目标后端版本。
 * @param {number} targetId 目标 ID
 * @returns {Promise<Object[]>} 版本列表
 */
export async function listBackendReleases(targetId) {
  const db = await getDeployDb();
  const rows = db.prepare('SELECT id FROM backend_releases WHERE target_id = ? ORDER BY created_at DESC, id DESC').all(Number(targetId));
  return Promise.all(rows.map((row) => getBackendRelease(row.id)));
}

/**
 * 创建 OpenAPI 产物元数据。
 * @param {Object} payload 产物参数
 * @returns {Promise<Object>} 产物元数据
 */
export async function createOpenApiArtifact(payload) {
  const db = await getDeployDb();
  const ts = payload.generatedAt || now();
  const result = db
    .prepare(
      `INSERT INTO openapi_artifacts
       (target_id, branch, commit_sha, file_name, file_path, sha256, size_bytes, status, generated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'success', ?, ?)`
    )
    .run(
      Number(payload.targetId),
      payload.branch,
      payload.commitSha,
      payload.fileName,
      payload.filePath,
      payload.sha256,
      Number(payload.sizeBytes),
      ts,
      ts
    );
  return getOpenApiArtifact(Number(result.lastInsertRowid));
}

/**
 * 获取 OpenAPI 产物元数据。
 * @param {number} id 产物 ID
 * @returns {Promise<Object|null>} 产物元数据
 */
export async function getOpenApiArtifact(id) {
  const db = await getDeployDb();
  const row = db
    .prepare(
      `SELECT a.*, t.project_name
       FROM openapi_artifacts a LEFT JOIN deploy_targets t ON t.id = a.target_id
       WHERE a.id = ?`
    )
    .get(Number(id));
  if (!row) return null;
  return {
    id: row.id,
    targetId: row.target_id,
    projectName: row.project_name || '',
    branch: row.branch,
    commitSha: row.commit_sha,
    fileName: row.file_name,
    filePath: row.file_path,
    sha256: row.sha256,
    sizeBytes: Number(row.size_bytes || 0),
    status: row.status,
    generatedAt: row.generated_at,
  };
}

/**
 * 获取目标最新 OpenAPI 产物。
 * @param {number} targetId 目标 ID
 * @param {string} branch 分支
 * @param {string} commitSha 可选提交 SHA
 * @returns {Promise<Object|null>} 最新产物
 */
export async function getLatestOpenApiArtifact(targetId, branch = '', commitSha = '') {
  const db = await getDeployDb();
  const conditions = ['target_id = ?', "status = 'success'"];
  const params = [Number(targetId)];
  if (branch) {
    conditions.push('branch = ?');
    params.push(branch);
  }
  if (commitSha) {
    conditions.push('commit_sha = ?');
    params.push(commitSha);
  }
  const row = db
    .prepare(`SELECT id FROM openapi_artifacts WHERE ${conditions.join(' AND ')} ORDER BY generated_at DESC, id DESC LIMIT 1`)
    .get(...params);
  return row ? getOpenApiArtifact(row.id) : null;
}
