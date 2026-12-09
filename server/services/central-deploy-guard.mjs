/** 中央部署 API 的账号资源、RBAC 与设备门禁。 */

import { randomUUID } from 'node:crypto';
import { appendCentralAudit } from './central-identity-service.mjs';
import { getDeployDb } from './deploy-store.mjs';
import { DEPLOY_LEASE_TTL_MS, keepDeployLeaseAlive } from './deploy-lease-heartbeat.mjs';
import { getRequestContext } from './request-context.mjs';
import { assertSystemAdminAccess, isPrivilegedCentralBackupPath } from './system-admin-service.mjs';

/** 为中央前端发布获取跨进程目标租约（绑定任务生命周期，而非单次 HTTP 流生命周期）。 */
export async function acquireTargetLease(context, targetId, { onLost } = {}) {
  if (!context?.teamId || !targetId) return () => {};
  const db = await getDeployDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS central_target_locks (
      team_id TEXT NOT NULL,
      target_id INTEGER NOT NULL,
      request_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(team_id, target_id)
    )
  `);
  const leaseStart = Date.now();
  const timestamp = new Date(leaseStart).toISOString();
  const requestId = randomUUID();
  const key = [context.teamId, Number(targetId)];
  const expiresAt = (time) => new Date(time + DEPLOY_LEASE_TTL_MS).toISOString();
  const previous = db.prepare('SELECT expires_at FROM central_target_locks WHERE team_id = ? AND target_id = ?').get(...key);
  const result = db.prepare(`INSERT INTO central_target_locks (team_id, target_id, request_id, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(team_id, target_id) DO UPDATE SET request_id = excluded.request_id,
      expires_at = excluded.expires_at, created_at = excluded.created_at
    WHERE central_target_locks.expires_at <= excluded.created_at`)
    .run(...key, requestId, expiresAt(leaseStart), timestamp);
  if (!result.changes) {
    const error = new Error('同一部署目标已有其他设备任务执行，请等待其完成');
    error.code = 'target_locked';
    error.status = 409;
    throw error;
  }
  if (previous && previous.expires_at <= timestamp) {
    const interrupted = '部署任务失去租约心跳，状态已收口';
    db.prepare(`UPDATE deploy_tasks SET status = 'interrupted', error = ?, heartbeat_at = ?, finished_at = ?
      WHERE team_id = ? AND target_id = ? AND status IN ('queued', 'running')`)
      .run(interrupted, timestamp, timestamp, ...key);
    // reload 已成功（release_state=effective）的记录线上已是新版本：补记为成功而不是「已停止」
    if (hasColumn(db, 'deploy_records', 'release_state')) {
      db.prepare(`UPDATE deploy_records SET status = 'success', release_state = 'reconciled', release_state_at = ?, finished_at = ?, error_summary = NULL
        WHERE team_id = ? AND target_id = ? AND status = 'running' AND release_state = 'effective'`).run(timestamp, timestamp, ...key);
    }
    db.prepare(`UPDATE deploy_records SET status = 'stopped', finished_at = ?
      WHERE team_id = ? AND target_id = ? AND status = 'running'`).run(timestamp, ...key);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'artifact_jobs'").get()) {
      const error = JSON.stringify({ code: 'central_deploy_interrupted', message: interrupted, retryable: true });
      const jobs = db.prepare(`SELECT operation_id FROM artifact_jobs
        WHERE team_id = ? AND target_id = ? AND status = 'running' AND updated_at <= ?`).all(...key, previous.expires_at);
      for (const { operation_id: operationId } of jobs) {
        db.prepare("UPDATE artifact_jobs SET status = 'failed', error_json = ?, updated_at = ? WHERE operation_id = ?").run(error, timestamp, operationId);
        db.prepare("UPDATE central_agent_operations SET status = 'failed', error_json = ?, updated_at = ? WHERE id = ?").run(error, timestamp, operationId);
      }
    }
  }
  const renew = db.prepare(`UPDATE central_target_locks SET expires_at = ?
    WHERE team_id = ? AND target_id = ? AND request_id = ? AND expires_at > ?`);
  const heartbeat = keepDeployLeaseAlive(
    (time) => renew.run(expiresAt(time), ...key, requestId, new Date(time).toISOString()),
    { expiresAt: leaseStart + DEPLOY_LEASE_TTL_MS, onLost }
  );
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    heartbeat.stop();
    try {
      db.prepare('DELETE FROM central_target_locks WHERE team_id = ? AND target_id = ? AND request_id = ?')
        .run(...key, requestId);
    } catch {}
  };
  return Object.assign(release, { run: heartbeat.run, assertCurrent: heartbeat.assertCurrent });
}

/** 判断表是否存在指定列（兼容尚未迁移的旧库）。 */
function hasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
  } catch {
    return false;
  }
}

/** 返回稳定权限错误。 */
function deny(res, status, code, message) {
  res.status(status).json({ success: false, error: { code, message, retryable: false } });
}

/** 根据路由解析需要验证的账号根资源。 */
export function resolveResourceLookup(pathname) {
  const definitions = [
    { pattern: /^\/servers\/(\d+)/, sql: 'SELECT id, name FROM deploy_servers WHERE id = ? AND team_id = ?', type: 'server' },
    { pattern: /^\/targets\/(\d+)/, sql: 'SELECT id, project_name AS name FROM deploy_targets WHERE id = ? AND team_id = ?', type: 'target' },
    { pattern: /^\/records\/(\d+)/, sql: 'SELECT id FROM deploy_records WHERE id = ? AND team_id = ?', type: 'record' },
    { pattern: /^\/jdks\/(\d+)/, sql: 'SELECT id FROM build_jdks WHERE id = ? AND team_id = ?', type: 'jdk' },
    { pattern: /^\/environments\/(\d+)/, sql: 'SELECT id FROM deploy_environments WHERE id = ? AND team_id = ?', type: 'environment' },
    { pattern: /^\/nginx-instances\/(\d+)/, sql: 'SELECT id FROM nginx_instances WHERE id = ? AND team_id = ?', type: 'nginx_instance' },
    { pattern: /^\/java-runtimes\/(\d+)/, sql: 'SELECT id FROM server_java_runtimes WHERE id = ? AND team_id = ?', type: 'java_runtime' },
    { pattern: /^\/openapi-artifacts\/(\d+)/, sql: 'SELECT id FROM openapi_artifacts WHERE id = ? AND team_id = ?', type: 'openapi_artifact' },
    // 发布编排：/pipelines/:id 及其子路由按团队隔离（suggestions/preview-draft/batches 为非数字段，不会命中）
    { pattern: /^\/pipelines\/(\d+)(?:\/|$)/, sql: 'SELECT id, name FROM deploy_pipelines WHERE id = ? AND team_id = ?', type: 'pipeline' },
  ];
  for (const definition of definitions) {
    const match = pathname.match(definition.pattern);
    if (match) return { ...definition, id: Number(match[1]) };
  }
  return null;
}

/** 计算当前路由最低角色。 */
export function getRequiredRoles(method, pathname) {
  if (['GET', 'HEAD'].includes(method)) return ['viewer', 'operator', 'admin'];
  // 关键：远程文件下载票据换取、预计大小查询及无主静态资源只读预览虽为 POST，但其业务语义为只读，全角色开放
  if (
    method === 'POST' &&
    (/^\/servers\/\d+\/fs\/(?:download-ticket|size)$/.test(pathname) ||
      /^\/targets\/\d+\/storage\/orphan-assets\/preview$/.test(pathname))
  ) {
    return ['viewer', 'operator', 'admin'];
  }
  // 发布编排预检（草稿预览 / 单应用预检 / 批量预检）只读取版本与下游目录清理预览，不落库不执行，全角色开放
  if (method === 'POST' && /^\/pipelines\/(?:preview-draft|\d+\/(?:preview|batch-preview))$/.test(pathname)) {
    return ['viewer', 'operator', 'admin'];
  }
  // 删除单条编排覆盖规则只是撤销一次路径/同步方式微调，与编辑覆盖同级（运维可操作）；删除整条编排仍需管理员
  if (method === 'DELETE' && /^\/pipelines\/\d+\/overrides\/\d+$/.test(pathname)) return ['operator', 'admin'];
  if (method === 'DELETE') return ['admin'];
  if (method === 'PUT' && pathname === '/central-backup/settings') return ['admin'];
  if (method === 'POST' && /^\/central-backup\/(?:run|patrol)$/.test(pathname)) return ['operator', 'admin'];
  if (/^\/(?:servers|environments|jdks|nginx-instances|java-runtimes)(?:\/|$)/.test(pathname)) return ['admin'];
  return ['operator', 'admin'];
}

/** 校验中央删除请求是否携带与当前资源完全一致的二次确认名称。 */
export function isDestructiveNameConfirmed(method, resourceType, expectedName, currentName) {
  if (method !== 'DELETE' || !['server', 'target'].includes(resourceType)) return true;
  const expected = String(expectedName || '').trim();
  return Boolean(expected && expected === String(currentName || '').trim());
}

/** 中央 v2 部署接口统一门禁。 */
export async function guardCentralDeployRequest(req, res, next) {
  try {
    const context = getRequestContext();
    if (/^\/jdks(?:\/|$)/.test(req.path)) {
      deny(res, 410, 'device_local_resource', '本机构建 JDK 按设备管理，请使用雨燕桌面端本地服务');
      return;
    }
    if (req.method === 'POST' && /^\/targets\/\d+\/openapi\/generate$/.test(req.path)) {
      deny(res, 410, 'device_local_resource', 'OpenAPI 必须由发起设备构建并写入设备隔离缓存');
      return;
    }
    // 中央灾备是全局资源：以 YUYAN_SYSTEM_ADMINS 白名单为唯一门禁。
    // 网页版 GitLab 会话没有中央团队角色（context.role 可能是空或默认 viewer），
    // 白名单通过后不再用团队角色拦截，否则系统管理员 PUT/run/patrol 会被误拒。
    if (isPrivilegedCentralBackupPath(req.path)) {
      await assertSystemAdminAccess(req);
    } else {
      const roles = getRequiredRoles(req.method, req.path);
      if (!roles.includes(context.role)) {
        deny(res, 403, 'forbidden_role', `当前 ${context.role} 角色无权执行此操作`);
        return;
      }
    }
    const lookup = resolveResourceLookup(req.path);
    if (lookup) {
      const db = await getDeployDb();
      const resource = db.prepare(lookup.sql).get(lookup.id, context.teamId);
      if (!resource) {
        deny(res, 404, 'resource_not_found', '资源不存在或不属于中央部署工作区');
        return;
      }
      if (!isDestructiveNameConfirmed(req.method, lookup.type, req.query?.expectedName, resource.name)) {
        deny(res, 409, 'destructive_confirmation_mismatch', '删除确认名称与当前资源不一致，请刷新后重新确认');
        return;
      }
    }
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode < 400 && !['GET', 'HEAD'].includes(req.method)) {
        void appendCentralAudit(context, {
          action: `${req.method} ${req.path}`,
          resourceType: lookup?.type || 'collection',
          resourceId: lookup?.id || null,
          result: 'accepted',
          ...(res.locals?.auditExtra && typeof res.locals.auditExtra === 'object' ? { extra: res.locals.auditExtra } : {}),
        }).catch(() => undefined);
      }
      return originalJson(body);
    };
    next();
  } catch (error) {
    if (error?.status) {
      deny(res, error.status, error.code || 'central_guard_failed', error.message);
      return;
    }
    next(error);
  }
}
