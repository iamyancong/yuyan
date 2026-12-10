/**
 * 前端多环境发布编排持久化存储服务。
 * @description 管理 deploy_pipelines、deploy_pipeline_stages、deploy_pipeline_overrides 与 deploy_promotion_batches，
 * 全部读写按 getRequestTeamId() 隔离。
 */

import { getDeployDb } from './deploy-store.mjs';
import { getRequestTeamId } from './request-context.mjs';
import { normalizeDeployRootPath } from './deploy-cleanup-policy.mjs';
import { isTestHookAllowed } from './test-hooks.mjs';
import {
  AUTO_SYNC_RUN_STATUSES,
  getAutoSyncRun,
  getLatestAutoSyncRunsByStage,
  insertAutoSyncRunIfAbsent,
  listAutoSyncRuns,
  markInterruptedAutoSyncRuns,
  queryLatestAutoSyncRunsByPipelinesSync,
  toStageAutoSyncLastRunSummary,
  updateAutoSyncRun,
} from './deploy-auto-sync-store.mjs';

export {
  AUTO_SYNC_RUN_STATUSES,
  getAutoSyncRun,
  getLatestAutoSyncRunsByStage,
  insertAutoSyncRunIfAbsent,
  listAutoSyncRuns,
  markInterruptedAutoSyncRuns,
  updateAutoSyncRun,
};

/** 单应用自动同步覆盖取值（空串继承流转边设置，on 强制开启，off 强制关闭） */
export const AUTO_SYNC_OVERRIDE_VALUES = Object.freeze({
  inherit: '',
  on: 'on',
  off: 'off',
});

/** 支持的晋级同步模式 */
export const PROMOTION_SYNC_MODES = Object.freeze({
  artifactSync: 'artifactSync',
  rebuildCommit: 'rebuildCommit',
});

/** 支持的阶段应用发现作用域模式 */
export const PIPELINE_SCOPE_MODES = Object.freeze({
  server: 'server',
  root: 'root',
  anchor: 'anchor',
});

/**
 * 生成当前 ISO 时间戳。
 * @returns {string} ISO 字符串
 */
function now() {
  return new Date().toISOString();
}

/**
 * 规范化同步模式。
 * @param {unknown} mode - 原始模式
 * @param {string} [fallback='artifactSync'] - 默认回退值
 * @returns {string} 合法模式
 */
export function normalizePromotionSyncMode(mode, fallback = PROMOTION_SYNC_MODES.artifactSync) {
  const value = String(mode || '').trim();
  if (value === PROMOTION_SYNC_MODES.artifactSync || value === PROMOTION_SYNC_MODES.rebuildCommit) {
    return value;
  }
  return fallback;
}

/**
 * 规范化阶段应用发现作用域模式。
 * @param {unknown} mode - 原始模式
 * @param {string} [fallback='anchor'] - 默认回退值
 * @returns {'server'|'root'|'anchor'} 合法作用域模式
 */
export function normalizeStageScopeMode(mode, fallback = PIPELINE_SCOPE_MODES.anchor) {
  const value = String(mode || '').trim();
  if (
    value === PIPELINE_SCOPE_MODES.server ||
    value === PIPELINE_SCOPE_MODES.root ||
    value === PIPELINE_SCOPE_MODES.anchor
  ) {
    return value;
  }
  return fallback;
}

/**
 * 安全解析 JSON 字符串。
 * @param {unknown} raw - 原始 JSON 字符串
 * @param {any} fallback - 失败回退值
 * @returns {any} 解析结果
 */
function parseJson(raw, fallback) {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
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
 * 规范化可选画布坐标（有限数字保留 1 位小数，无效时返回 null）。
 * @param {unknown} value - 原始坐标值
 * @returns {number|null} 坐标数值或 null
 */
function normalizeOptionalCoord(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 10) / 10;
}

/**
 * 规范化应用级自动同步覆盖值（非法值一律归一为空串，即继承流转边设置）。
 * @param {unknown} value - 原始覆盖值
 * @returns {''|'on'|'off'} 规范化值
 */
export function normalizeOverrideAutoSync(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (normalized === AUTO_SYNC_OVERRIDE_VALUES.on) return AUTO_SYNC_OVERRIDE_VALUES.on;
  if (normalized === AUTO_SYNC_OVERRIDE_VALUES.off) return AUTO_SYNC_OVERRIDE_VALUES.off;
  return AUTO_SYNC_OVERRIDE_VALUES.inherit;
}

/**
 * 计算单个应用在目标流转边上的有效自动同步开关。
 * @param {boolean} stageAutoSync - 流转边（目标阶段）是否开启自动同步
 * @param {unknown} overrideAutoSync - 应用级覆盖值（'' | 'on' | 'off'）
 * @returns {boolean} 有效开关
 */
export function resolveEffectiveAutoSync(stageAutoSync, overrideAutoSync) {
  const normalized = normalizeOverrideAutoSync(overrideAutoSync);
  if (normalized === AUTO_SYNC_OVERRIDE_VALUES.on) return true;
  if (normalized === AUTO_SYNC_OVERRIDE_VALUES.off) return false;
  return Boolean(stageAutoSync);
}

/**
 * 映射编排阶段数据库行。
 * @param {Object} row - 阶段记录行
 * @param {Object|null} [lastRun=null] - 该阶段入边最近一次自动同步运行记录
 * @returns {Object} 阶段对象
 */
function mapStageRow(row, lastRun = null) {
  const stageOrder = Number(row.stage_order);
  const anchorTargetId = normalizeOptionalId(row.anchor_target_id);
  const scopeMode = normalizeStageScopeMode(
    row.scope_mode,
    anchorTargetId ? PIPELINE_SCOPE_MODES.anchor : PIPELINE_SCOPE_MODES.server
  );
  const baseDeployRoot = String(row.base_deploy_root || '').trim();
  const anchorDeployRoot = String(row.anchor_deploy_root || '').trim();
  return {
    id: Number(row.id),
    pipelineId: Number(row.pipeline_id),
    stageOrder,
    envLabel: String(row.env_label || ''),
    scopeMode,
    baseDeployRoot,
    nginxInstanceId: normalizeOptionalId(row.nginx_instance_id) || Number(row.anchor_nginx_instance_id || 0),
    serverId: Number(row.server_id),
    serverName: String(row.server_name || ''),
    serverHost: String(row.server_host || ''),
    anchorTargetId,
    anchorTargetName: String(row.anchor_target_name || ''),
    anchorProjectPath: String(row.anchor_project_path || ''),
    anchorDeployRoot,
    anchorApplicationKind: String(row.anchor_application_kind || ''),
    anchorNginxInstanceId: Number(row.anchor_nginx_instance_id || 0),
    anchorVisitUrl: String(row.anchor_visit_url || ''),
    syncMode: normalizePromotionSyncMode(row.sync_mode, PROMOTION_SYNC_MODES.artifactSync),
    autoSync: stageOrder === 0 ? false : Boolean(row.auto_sync),
    autoSyncLastRun: stageOrder === 0 ? null : toStageAutoSyncLastRunSummary(lastRun),
    positionX: normalizeOptionalCoord(row.pos_x),
    positionY: normalizeOptionalCoord(row.pos_y),
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  };
}

/**
 * 映射单项目例外覆盖数据库行。
 * @param {Object} row - 覆盖记录行
 * @returns {Object} 覆盖对象
 */
function mapOverrideRow(row) {
  return {
    id: Number(row.id),
    pipelineId: Number(row.pipeline_id),
    sourceTargetId: Number(row.source_target_id),
    toStageId: Number(row.to_stage_id),
    targetId: normalizeOptionalId(row.target_id),
    syncMode: normalizePromotionSyncMode(row.sync_mode, ''),
    autoSync: normalizeOverrideAutoSync(row.auto_sync),
    excluded: Boolean(row.excluded),
    customRelativePath: String(row.custom_relative_path || ''),
    customDeployRoot: String(row.custom_deploy_root || ''),
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  };
}

/**
 * 映射批量同步批次记录行。
 * @param {Object} row - 批次行
 * @returns {Object|null} 批次对象
 */
function mapBatchRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    pipelineId: Number(row.pipeline_id),
    fromStageId: Number(row.from_stage_id),
    toStageId: Number(row.to_stage_id),
    status: String(row.status || 'running'),
    operator: String(row.operator || ''),
    items: parseJson(row.items_json, []),
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
    finishedAt: row.finished_at || '',
  };
}

/**
 * 批量加载并组装编排链路及其阶段和例外覆盖。
 * @param {import('node:sqlite').DatabaseSync} db - 数据库实例
 * @param {Object[]} pipelineRows - 编排主表行
 * @param {string} teamId - 团队 ID
 * @returns {Object[]} 完整编排对象列表
 */
function hydratePipelines(db, pipelineRows, teamId) {
  if (!pipelineRows.length) return [];
  const pipelineIds = pipelineRows.map((row) => Number(row.id));
  const placeholders = pipelineIds.map(() => '?').join(',');

  const stageRows = db
    .prepare(
      `SELECT st.*,
              s.name AS server_name,
              s.host AS server_host,
              t.project_name AS anchor_target_name,
              t.project_path AS anchor_project_path,
              t.deploy_root AS anchor_deploy_root,
              t.application_kind AS anchor_application_kind,
              t.nginx_instance_id AS anchor_nginx_instance_id,
              t.visit_url AS anchor_visit_url
       FROM deploy_pipeline_stages st
       LEFT JOIN deploy_servers s ON s.id = st.server_id
       LEFT JOIN deploy_targets t ON t.id = st.anchor_target_id
       WHERE st.team_id = ? AND st.pipeline_id IN (${placeholders})
       ORDER BY st.pipeline_id ASC, st.stage_order ASC, st.id ASC`
    )
    .all(teamId, ...pipelineIds);

  const overrideRows = db
    .prepare(
      `SELECT *
       FROM deploy_pipeline_overrides
       WHERE team_id = ? AND pipeline_id IN (${placeholders})
       ORDER BY id ASC`
    )
    .all(teamId, ...pipelineIds);

  const latestRunsByStage = queryLatestAutoSyncRunsByPipelinesSync(db, pipelineIds, teamId);

  const stagesByPipeline = new Map();
  stageRows.forEach((row) => {
    const pid = Number(row.pipeline_id);
    if (!stagesByPipeline.has(pid)) stagesByPipeline.set(pid, []);
    const lastRun = latestRunsByStage.get(Number(row.id)) || null;
    stagesByPipeline.get(pid).push(mapStageRow(row, lastRun));
  });

  const overridesByPipeline = new Map();
  overrideRows.forEach((row) => {
    const pid = Number(row.pipeline_id);
    if (!overridesByPipeline.has(pid)) overridesByPipeline.set(pid, []);
    overridesByPipeline.get(pid).push(mapOverrideRow(row));
  });

  return pipelineRows.map((row) => {
    const id = Number(row.id);
    return {
      id,
      teamId: row.team_id || teamId,
      name: String(row.name || ''),
      description: String(row.description || ''),
      enabled: Boolean(row.enabled),
      createdBy: String(row.created_by || ''),
      createdAt: row.created_at || '',
      updatedAt: row.updated_at || '',
      stages: stagesByPipeline.get(id) || [],
      overrides: overridesByPipeline.get(id) || [],
    };
  });
}

/**
 * 校验并规范化可选的部署根目录（不允许为根路径 /）。
 * @param {unknown} rawRoot - 原始目录路径
 * @param {string} label - 字段中文名称（用于错误提示）
 * @returns {string} 规范化路径或空串
 */
function normalizeOptionalDeployRoot(rawRoot, label) {
  const raw = String(rawRoot || '').trim();
  if (!raw) return '';
  let normalized = '';
  try {
    normalized = normalizeDeployRootPath(raw);
  } catch (error) {
    const err = new Error(`${label}无效：${error?.message || raw}`);
    err.status = 400;
    throw err;
  }
  if (normalized === '/') {
    const err = new Error(`${label}不能为系统根目录 /`);
    err.status = 400;
    throw err;
  }
  return normalized;
}

/**
 * 校验并规范化编排保存请求。
 * @param {import('node:sqlite').DatabaseSync} db - 数据库实例
 * @param {Object} payload - 保存参数
 * @param {string} teamId - 团队 ID
 * @returns {{ name: string, description: string, enabled: boolean, stages: Array<Object>, initialOverrides: Array<Object> }} 规范化结果
 */
function validatePipelinePayload(db, payload, teamId) {
  const name = String(payload?.name || '').trim();
  if (!name) {
    const error = new Error('请输入编排链路名称');
    error.status = 400;
    throw error;
  }
  const description = String(payload?.description || '').trim();
  const enabled = payload?.enabled !== false;
  const rawStages = Array.isArray(payload?.stages) ? payload.stages : [];
  if (rawStages.length < 2) {
    const error = new Error('发布编排链路至少需要配置 2 个环境阶段（例如 SIT → UAT）');
    error.status = 400;
    throw error;
  }

  const seenAnchorTargetIds = new Set();
  const seenStageScopes = new Set();
  const seenEnvLabels = new Set();
  const normalizedStages = [];

  for (let index = 0; index < rawStages.length; index += 1) {
    const rawStage = rawStages[index] || {};
    const envLabel = String(rawStage.envLabel || '').trim();
    if (!envLabel) {
      const error = new Error(`第 ${index + 1} 个阶段缺少环境名称（如 SIT、UAT）`);
      error.status = 400;
      throw error;
    }
    const envKey = envLabel.toLowerCase();
    if (seenEnvLabels.has(envKey)) {
      const error = new Error(`同一编排链路中不能出现重复的环境名称「${envLabel}」`);
      error.status = 400;
      throw error;
    }
    seenEnvLabels.add(envKey);

    const anchorTargetId = normalizeOptionalId(rawStage.anchorTargetId);
    const rawBaseRoot = String(rawStage.baseDeployRoot || '').trim();
    const inferredDefaultScope = anchorTargetId
      ? PIPELINE_SCOPE_MODES.anchor
      : rawBaseRoot
        ? PIPELINE_SCOPE_MODES.root
        : PIPELINE_SCOPE_MODES.server;
    const scopeMode = normalizeStageScopeMode(rawStage.scopeMode, inferredDefaultScope);

    let anchorTarget = null;
    if (anchorTargetId) {
      anchorTarget = db
        .prepare('SELECT id, project_name, project_type, server_id, deploy_root, nginx_instance_id FROM deploy_targets WHERE id = ? AND team_id = ?')
        .get(anchorTargetId, teamId);
      if (!anchorTarget) {
        const error = new Error(`环境「${envLabel}」绑定的锚点部署目标不存在或无权访问`);
        error.status = 400;
        throw error;
      }
      if ((anchorTarget.project_type || 'frontend') !== 'frontend') {
        const error = new Error(`环境「${envLabel}」的锚点目标「${anchorTarget.project_name}」必须是前端项目`);
        error.status = 400;
        throw error;
      }
    }

    if (scopeMode === PIPELINE_SCOPE_MODES.anchor && !anchorTarget) {
      const error = new Error(`环境「${envLabel}」采用单门户锚点模式，必须选择一个门户主应用目标`);
      error.status = 400;
      throw error;
    }

    const explicitServerId = normalizeOptionalId(rawStage.serverId);
    const serverId = explicitServerId || (anchorTarget ? Number(anchorTarget.server_id) : null);
    if (!serverId) {
      const error = new Error(`环境「${envLabel}」必须选择部署服务器`);
      error.status = 400;
      throw error;
    }
    const serverRow = db
      .prepare('SELECT id, name FROM deploy_servers WHERE id = ? AND team_id = ?')
      .get(serverId, teamId);
    if (!serverRow) {
      const error = new Error(`环境「${envLabel}」选择的服务器不存在或无权访问`);
      error.status = 400;
      throw error;
    }
    if (anchorTarget && Number(anchorTarget.server_id) !== serverId) {
      const error = new Error(`环境「${envLabel}」选择的服务器与锚点目标所属服务器不一致`);
      error.status = 400;
      throw error;
    }

    const baseDeployRoot = normalizeOptionalDeployRoot(rawStage.baseDeployRoot, `环境「${envLabel}」的基准部署目录`);
    if (scopeMode === PIPELINE_SCOPE_MODES.root && !baseDeployRoot) {
      const error = new Error(`环境「${envLabel}」采用目录空间模式，必须填写基准部署目录（如 /home/app/frontend/html）`);
      error.status = 400;
      throw error;
    }

    if (scopeMode === PIPELINE_SCOPE_MODES.anchor && anchorTarget) {
      if (seenAnchorTargetIds.has(anchorTargetId)) {
        const error = new Error(`锚点目标「${anchorTarget.project_name}」不能在同一编排链路中重复绑定`);
        error.status = 400;
        throw error;
      }
      seenAnchorTargetIds.add(anchorTargetId);
    }

    let stageScopeKey = '';
    if (scopeMode === PIPELINE_SCOPE_MODES.server) {
      stageScopeKey = `server:${serverId}`;
      if (seenStageScopes.has(stageScopeKey)) {
        const error = new Error(`服务器「${serverRow.name}」的整服前端阶段不能在同一编排链路中重复出现`);
        error.status = 400;
        throw error;
      }
    } else if (scopeMode === PIPELINE_SCOPE_MODES.root) {
      stageScopeKey = `root:${serverId}:${baseDeployRoot}`;
      if (seenStageScopes.has(stageScopeKey)) {
        const error = new Error(`同一服务器下的相同基准目录（${baseDeployRoot}）不能在同一编排链路中重复出现`);
        error.status = 400;
        throw error;
      }
    } else {
      let normalizedRoot = String(anchorTarget?.deploy_root || '').trim();
      try {
        normalizedRoot = normalizeDeployRootPath(normalizedRoot);
      } catch {
        // 保留原始路径用于去重
      }
      stageScopeKey = `anchor:${serverId}:${normalizedRoot}`;
      if (seenStageScopes.has(stageScopeKey)) {
        const error = new Error(`同一服务器下的相同部署目录（${normalizedRoot}）不能在同一编排链路中重复出现`);
        error.status = 400;
        throw error;
      }
    }
    seenStageScopes.add(stageScopeKey);

    const nginxInstanceId =
      normalizeOptionalId(rawStage.nginxInstanceId) ||
      normalizeOptionalId(anchorTarget?.nginx_instance_id) ||
      null;

    const hasExplicitAutoSync = Object.prototype.hasOwnProperty.call(rawStage, 'autoSync') && rawStage.autoSync !== undefined;

    normalizedStages.push({
      id: normalizeOptionalId(rawStage.id),
      stageOrder: index,
      envLabel,
      scopeMode,
      baseDeployRoot,
      nginxInstanceId,
      serverId,
      anchorTargetId: anchorTarget ? Number(anchorTarget.id) : 0,
      syncMode: index === 0
        ? PROMOTION_SYNC_MODES.artifactSync
        : normalizePromotionSyncMode(rawStage.syncMode, PROMOTION_SYNC_MODES.artifactSync),
      autoSync: index === 0 ? false : (hasExplicitAutoSync ? Boolean(rawStage.autoSync) : undefined),
      positionX: normalizeOptionalCoord(rawStage.positionX),
      positionY: normalizeOptionalCoord(rawStage.positionY),
    });
  }

  // 解析创建/保存时可选附带的初始单项目覆盖规则（用于一键生成编排时原子写入排除项或目录外路径）
  const rawOverrides = Array.isArray(payload?.overrides) ? payload.overrides : [];
  const initialOverrides = [];
  for (const ov of rawOverrides) {
    if (!ov || typeof ov !== 'object') continue;
    const sourceTargetId = normalizeOptionalId(ov.sourceTargetId);
    if (!sourceTargetId) continue;
    const toStageOrder = Number.isInteger(Number(ov.toStageOrder))
      ? Number(ov.toStageOrder)
      : 1;
    if (toStageOrder <= 0 || toStageOrder >= normalizedStages.length) continue;
    const targetId = normalizeOptionalId(ov.targetId);
    const customRelativePath = String(ov.customRelativePath || '').trim().replace(/^\/+|\/+$/g, '');
    const customDeployRoot = normalizeOptionalDeployRoot(ov.customDeployRoot, '单项目自定义下游目录');
    initialOverrides.push({
      sourceTargetId,
      toStageOrder,
      targetId,
      syncMode: normalizePromotionSyncMode(ov.syncMode, ''),
      autoSync: normalizeOverrideAutoSync(ov.autoSync),
      excluded: ov.excluded ? 1 : 0,
      customRelativePath,
      customDeployRoot,
    });
  }

  return { name, description, enabled, stages: normalizedStages, initialOverrides };
}

/**
 * 查询当前团队的全部发布编排链路。
 * @returns {Promise<Object[]>} 编排链路列表
 */
export async function listPipelines() {
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const rows = db
    .prepare('SELECT * FROM deploy_pipelines WHERE team_id = ? ORDER BY updated_at DESC, id DESC')
    .all(teamId);
  return hydratePipelines(db, rows, teamId);
}

/**
 * 获取单条发布编排链路详情。
 * @param {number} pipelineId - 编排链路 ID
 * @returns {Promise<Object|null>} 编排链路详情
 */
export async function getPipeline(pipelineId) {
  const id = normalizeOptionalId(pipelineId);
  if (!id) return null;
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const row = db
    .prepare('SELECT * FROM deploy_pipelines WHERE id = ? AND team_id = ?')
    .get(id, teamId);
  if (!row) return null;
  return hydratePipelines(db, [row], teamId)[0] || null;
}

/**
 * 新建发布编排链路。
 * @param {Object} payload - 编排配置
 * @returns {Promise<Object>} 创建后的编排链路
 */
export async function createPipeline(payload) {
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const validated = validatePipelinePayload(db, payload, teamId);
  const ts = now();

  db.exec('BEGIN');
  try {
    const result = db
      .prepare(
        `INSERT INTO deploy_pipelines (team_id, name, description, enabled, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        teamId,
        validated.name,
        validated.description,
        validated.enabled ? 1 : 0,
        String(payload?.createdBy || payload?.operator || '').trim(),
        ts,
        ts
      );
    const pipelineId = Number(result.lastInsertRowid);
    const insertStage = db.prepare(
      `INSERT INTO deploy_pipeline_stages
       (team_id, pipeline_id, stage_order, env_label, scope_mode, base_deploy_root, nginx_instance_id, server_id, anchor_target_id, sync_mode, auto_sync, pos_x, pos_y, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const stageIdByOrder = new Map();
    validated.stages.forEach((stage) => {
      const stRes = insertStage.run(
        teamId,
        pipelineId,
        stage.stageOrder,
        stage.envLabel,
        stage.scopeMode,
        stage.baseDeployRoot,
        stage.nginxInstanceId,
        stage.serverId,
        stage.anchorTargetId,
        stage.syncMode,
        stage.stageOrder === 0 ? 0 : (stage.autoSync ? 1 : 0),
        stage.positionX,
        stage.positionY,
        ts,
        ts
      );
      stageIdByOrder.set(stage.stageOrder, Number(stRes.lastInsertRowid));
    });

    if (validated.initialOverrides.length > 0) {
      const insertOv = db.prepare(
        `INSERT OR REPLACE INTO deploy_pipeline_overrides
         (team_id, pipeline_id, source_target_id, to_stage_id, target_id, sync_mode, auto_sync, excluded, custom_relative_path, custom_deploy_root, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      validated.initialOverrides.forEach((ov) => {
        const toStageId = stageIdByOrder.get(ov.toStageOrder);
        if (!toStageId) return;
        insertOv.run(
          teamId,
          pipelineId,
          ov.sourceTargetId,
          toStageId,
          ov.targetId,
          ov.syncMode,
          ov.autoSync,
          ov.excluded,
          ov.customRelativePath,
          ov.customDeployRoot,
          ts,
          ts
        );
      });
    }
    db.exec('COMMIT');
    return getPipeline(pipelineId);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * 更新发布编排链路（保留已有阶段 ID，避免已有例外覆盖悬空）。
 * @param {number} pipelineId - 编排链路 ID
 * @param {Object} payload - 更新参数
 * @returns {Promise<Object|null>} 更新后的编排链路
 */
export async function updatePipeline(pipelineId, payload) {
  const id = normalizeOptionalId(pipelineId);
  if (!id) return null;
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const existing = db.prepare('SELECT id FROM deploy_pipelines WHERE id = ? AND team_id = ?').get(id, teamId);
  if (!existing) return null;

  const validated = validatePipelinePayload(db, payload, teamId);
  const ts = now();
  const existingStages = db
    .prepare('SELECT id, auto_sync FROM deploy_pipeline_stages WHERE pipeline_id = ? AND team_id = ?')
    .all(id, teamId);
  const existingStageIds = new Set(existingStages.map((row) => Number(row.id)));
  const existingAutoSyncById = new Map(existingStages.map((row) => [Number(row.id), Boolean(row.auto_sync)]));

  db.exec('BEGIN');
  try {
    db.prepare(
      `UPDATE deploy_pipelines
       SET name = ?, description = ?, enabled = ?, updated_at = ?
       WHERE id = ? AND team_id = ?`
    ).run(validated.name, validated.description, validated.enabled ? 1 : 0, ts, id, teamId);

    // 临时将旧阶段 stage_order 偏移，避免重排时触发 UNIQUE(pipeline_id, stage_order) 冲突
    db.prepare(
      'UPDATE deploy_pipeline_stages SET stage_order = stage_order + 10000 WHERE pipeline_id = ? AND team_id = ?'
    ).run(id, teamId);

    const keptStageIds = new Set();
    const updateStage = db.prepare(
      `UPDATE deploy_pipeline_stages
       SET stage_order = ?, env_label = ?, scope_mode = ?, base_deploy_root = ?, nginx_instance_id = ?, server_id = ?, anchor_target_id = ?, sync_mode = ?, auto_sync = ?, pos_x = ?, pos_y = ?, updated_at = ?
       WHERE id = ? AND pipeline_id = ? AND team_id = ?`
    );
    const insertStage = db.prepare(
      `INSERT INTO deploy_pipeline_stages
       (team_id, pipeline_id, stage_order, env_label, scope_mode, base_deploy_root, nginx_instance_id, server_id, anchor_target_id, sync_mode, auto_sync, pos_x, pos_y, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    validated.stages.forEach((stage) => {
      if (stage.id && existingStageIds.has(stage.id) && !keptStageIds.has(stage.id)) {
        const nextAutoSync = stage.stageOrder === 0
          ? 0
          : stage.autoSync === undefined
            ? (existingAutoSyncById.get(stage.id) ? 1 : 0)
            : (stage.autoSync ? 1 : 0);
        updateStage.run(
          stage.stageOrder,
          stage.envLabel,
          stage.scopeMode,
          stage.baseDeployRoot,
          stage.nginxInstanceId,
          stage.serverId,
          stage.anchorTargetId,
          stage.syncMode,
          nextAutoSync,
          stage.positionX,
          stage.positionY,
          ts,
          stage.id,
          id,
          teamId
        );
        keptStageIds.add(stage.id);
      } else {
        const res = insertStage.run(
          teamId,
          id,
          stage.stageOrder,
          stage.envLabel,
          stage.scopeMode,
          stage.baseDeployRoot,
          stage.nginxInstanceId,
          stage.serverId,
          stage.anchorTargetId,
          stage.syncMode,
          stage.stageOrder === 0 ? 0 : (stage.autoSync ? 1 : 0),
          stage.positionX,
          stage.positionY,
          ts,
          ts
        );
        keptStageIds.add(Number(res.lastInsertRowid));
      }
    });

    const removedStageIds = [...existingStageIds].filter((sid) => !keptStageIds.has(sid));
    if (removedStageIds.length > 0) {
      const ph = removedStageIds.map(() => '?').join(',');
      db.prepare(`DELETE FROM deploy_pipeline_overrides WHERE pipeline_id = ? AND team_id = ? AND to_stage_id IN (${ph})`)
        .run(id, teamId, ...removedStageIds);
      db.prepare(`DELETE FROM deploy_auto_sync_runs WHERE pipeline_id = ? AND team_id = ? AND to_stage_id IN (${ph})`)
        .run(id, teamId, ...removedStageIds);
      db.prepare(`DELETE FROM deploy_pipeline_stages WHERE pipeline_id = ? AND team_id = ? AND id IN (${ph})`)
        .run(id, teamId, ...removedStageIds);
    }

    db.exec('COMMIT');
    return getPipeline(id);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * 删除发布编排链路（保留已派生的下游目标并解除托管标记，不影响线上站点）。
 * @param {number} pipelineId - 编排链路 ID
 * @returns {Promise<{ deletedPipelines: number }>} 删除统计
 */
export async function deletePipeline(pipelineId) {
  const id = normalizeOptionalId(pipelineId);
  if (!id) return { deletedPipelines: 0 };
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const existing = db.prepare('SELECT id FROM deploy_pipelines WHERE id = ? AND team_id = ?').get(id, teamId);
  if (!existing) return { deletedPipelines: 0 };

  db.exec('BEGIN');
  try {
    db.prepare('UPDATE deploy_targets SET managed_by_pipeline_id = NULL WHERE managed_by_pipeline_id = ? AND team_id = ?').run(id, teamId);
    db.prepare('DELETE FROM deploy_pipeline_overrides WHERE pipeline_id = ? AND team_id = ?').run(id, teamId);
    db.prepare('DELETE FROM deploy_pipeline_stages WHERE pipeline_id = ? AND team_id = ?').run(id, teamId);
    db.prepare('DELETE FROM deploy_promotion_batches WHERE pipeline_id = ? AND team_id = ?').run(id, teamId);
    db.prepare('DELETE FROM deploy_auto_sync_runs WHERE pipeline_id = ? AND team_id = ?').run(id, teamId);
    const res = db.prepare('DELETE FROM deploy_pipelines WHERE id = ? AND team_id = ?').run(id, teamId);
    db.exec('COMMIT');
    return { deletedPipelines: Number(res.changes || 0) };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * 保存或更新单项目例外覆盖规则（如切换同 Commit 重建、手动绑定下游目标、或排除）。
 * @param {number} pipelineId - 编排链路 ID
 * @param {Object} payload - 覆盖配置
 * @returns {Promise<Object>} 覆盖对象
 */
export async function upsertPipelineOverride(pipelineId, payload) {
  const id = normalizeOptionalId(pipelineId);
  if (!id) {
    const error = new Error('编排链路 ID 无效');
    error.status = 400;
    throw error;
  }
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const pipeline = db.prepare('SELECT id FROM deploy_pipelines WHERE id = ? AND team_id = ?').get(id, teamId);
  if (!pipeline) {
    const error = new Error('编排链路不存在');
    error.status = 404;
    throw error;
  }

  const sourceTargetId = normalizeOptionalId(payload?.sourceTargetId);
  const toStageId = normalizeOptionalId(payload?.toStageId);
  if (!sourceTargetId || !toStageId) {
    const error = new Error('sourceTargetId 与 toStageId 为必填项');
    error.status = 400;
    throw error;
  }
  const sourceTarget = db.prepare('SELECT id, project_type FROM deploy_targets WHERE id = ? AND team_id = ?').get(sourceTargetId, teamId);
  if (!sourceTarget || (sourceTarget.project_type || 'frontend') !== 'frontend') {
    const error = new Error('源部署目标不存在或不是前端项目');
    error.status = 400;
    throw error;
  }
  const toStage = db.prepare('SELECT id, server_id FROM deploy_pipeline_stages WHERE id = ? AND pipeline_id = ? AND team_id = ?').get(toStageId, id, teamId);
  if (!toStage) {
    const error = new Error('目标环境阶段不存在');
    error.status = 400;
    throw error;
  }

  const targetId = normalizeOptionalId(payload?.targetId);
  if (targetId) {
    const downstream = db.prepare('SELECT id, server_id, project_type FROM deploy_targets WHERE id = ? AND team_id = ?').get(targetId, teamId);
    if (!downstream || (downstream.project_type || 'frontend') !== 'frontend') {
      const error = new Error('绑定的下游部署目标不存在或不是前端项目');
      error.status = 400;
      throw error;
    }
    if (Number(downstream.server_id) !== Number(toStage.server_id)) {
      const error = new Error('绑定的下游部署目标不在该环境阶段对应的服务器上');
      error.status = 400;
      throw error;
    }
  }

  const syncMode = normalizePromotionSyncMode(payload?.syncMode, '');
  const excluded = payload?.excluded ? 1 : 0;
  const customRelativePath = String(payload?.customRelativePath || '').trim().replace(/^\/+|\/+$/g, '');
  const customDeployRoot = normalizeOptionalDeployRoot(payload?.customDeployRoot, '自定义下游部署目录');
  const ts = now();

  const existing = db
    .prepare('SELECT id, auto_sync FROM deploy_pipeline_overrides WHERE pipeline_id = ? AND source_target_id = ? AND to_stage_id = ? AND team_id = ?')
    .get(id, sourceTargetId, toStageId, teamId);

  const hasAutoSyncField = payload && Object.prototype.hasOwnProperty.call(payload, 'autoSync') && payload.autoSync !== undefined;
  const autoSync = hasAutoSyncField
    ? normalizeOverrideAutoSync(payload.autoSync)
    : existing
      ? normalizeOverrideAutoSync(existing.auto_sync)
      : AUTO_SYNC_OVERRIDE_VALUES.inherit;

  if (existing) {
    db.prepare(
      `UPDATE deploy_pipeline_overrides
       SET target_id = ?, sync_mode = ?, auto_sync = ?, excluded = ?, custom_relative_path = ?, custom_deploy_root = ?, updated_at = ?
       WHERE id = ? AND team_id = ?`
    ).run(targetId, syncMode, autoSync, excluded, customRelativePath, customDeployRoot, ts, Number(existing.id), teamId);
    const updated = db.prepare('SELECT * FROM deploy_pipeline_overrides WHERE id = ?').get(Number(existing.id));
    return mapOverrideRow(updated);
  }

  const res = db
    .prepare(
      `INSERT INTO deploy_pipeline_overrides
       (team_id, pipeline_id, source_target_id, to_stage_id, target_id, sync_mode, auto_sync, excluded, custom_relative_path, custom_deploy_root, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(teamId, id, sourceTargetId, toStageId, targetId, syncMode, autoSync, excluded, customRelativePath, customDeployRoot, ts, ts);
  const created = db.prepare('SELECT * FROM deploy_pipeline_overrides WHERE id = ?').get(Number(res.lastInsertRowid));
  return mapOverrideRow(created);
}

/**
 * 在单一数据库事务中批量更新多个应用的自动同步覆盖值（'' 跟随流转边 / 'on' 强制开启 / 'off' 强制关闭）。
 * 语义：
 * - 已有覆盖行：仅更新 `auto_sync` 与 `updated_at`，绝不改动 target_id / sync_mode / excluded / custom_* 字段；值相同记为 unchanged；
 * - 无覆盖行且目标为 'on' / 'off'：插入默认覆盖行并记为 updated；
 * - 无覆盖行且目标为 ''：不新建行，记为 unchanged；
 * - 事务中任一步抛错即整体 ROLLBACK 并上抛异常。
 * @param {number} pipelineId - 编排链路 ID
 * @param {number} toStageId - 目标下游阶段 ID
 * @param {''|'on'|'off'} autoSync - 严格校验后的自动同步覆盖值
 * @param {Array<{ sourceTargetId: number, projectName?: string }>} items - 已通过权限与范围校验的应用列表
 * @param {{ onAfterItemWrite?: (ctx: { index: number, item: Object, status: string }) => void }} [options={}] - 仅测试用的事务内钩子
 * @returns {Promise<Array<{ sourceTargetId: number, projectName: string, status: 'updated'|'unchanged' }>>} 每项落库结果
 */
export async function batchUpdatePipelineOverrideAutoSync(pipelineId, toStageId, autoSync, items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const pid = normalizeOptionalId(pipelineId);
  const stageId = normalizeOptionalId(toStageId);
  if (!pid || !stageId) {
    const error = new Error('编排链路 ID 或目标阶段 ID 无效');
    error.status = 400;
    throw error;
  }

  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const ts = now();
  const selectStage = db.prepare(
    'SELECT id FROM deploy_pipeline_stages WHERE id = ? AND pipeline_id = ? AND team_id = ?'
  );
  const selectExisting = db.prepare(
    'SELECT id, auto_sync FROM deploy_pipeline_overrides WHERE pipeline_id = ? AND source_target_id = ? AND to_stage_id = ? AND team_id = ?'
  );
  const updateOnlyAutoSync = db.prepare(
    'UPDATE deploy_pipeline_overrides SET auto_sync = ?, updated_at = ? WHERE id = ? AND team_id = ?'
  );
  const insertDefaultOverride = db.prepare(
    `INSERT INTO deploy_pipeline_overrides
     (team_id, pipeline_id, source_target_id, to_stage_id, target_id, sync_mode, auto_sync, excluded, custom_relative_path, custom_deploy_root, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, '', ?, 0, '', '', ?, ?)`
  );

  const testHook = typeof options?.onAfterItemWrite === 'function' && isTestHookAllowed()
    ? options.onAfterItemWrite
    : null;

  const outcomes = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    // 事务内再次核实目标阶段仍存在，防止校验后到写入前发生并发编排修改留下孤儿覆盖行
    const stageRow = selectStage.get(stageId, pid, teamId);
    if (!stageRow) {
      const error = new Error('编排已被修改，请刷新后重试');
      error.status = 409;
      error.code = 'stage_changed';
      throw error;
    }

    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const sourceTargetId = Number(item.sourceTargetId);
      const projectName = String(item.projectName || '');
      const existing = selectExisting.get(pid, sourceTargetId, stageId, teamId);
      let status = 'unchanged';

      if (existing) {
        const currentAutoSync = normalizeOverrideAutoSync(existing.auto_sync);
        if (currentAutoSync !== autoSync) {
          updateOnlyAutoSync.run(autoSync, ts, Number(existing.id), teamId);
          status = 'updated';
        }
      } else if (autoSync !== AUTO_SYNC_OVERRIDE_VALUES.inherit) {
        insertDefaultOverride.run(teamId, pid, sourceTargetId, stageId, autoSync, ts, ts);
        status = 'updated';
      }

      if (testHook) {
        testHook({ index, item, status });
      }
      outcomes.push({ sourceTargetId, projectName, status });
    }
    db.exec('COMMIT');
    return outcomes;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 忽略回滚清理时的二次异常
    }
    throw error;
  }
}

/**
 * 删除单项目例外覆盖规则（恢复继承链路默认规则）。
 * @param {number} pipelineId - 编排链路 ID
 * @param {number} overrideId - 覆盖记录 ID
 * @returns {Promise<{ deletedOverrides: number }>} 删除统计
 */
export async function deletePipelineOverride(pipelineId, overrideId) {
  const pid = normalizeOptionalId(pipelineId);
  const oid = normalizeOptionalId(overrideId);
  if (!pid || !oid) return { deletedOverrides: 0 };
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const res = db
    .prepare('DELETE FROM deploy_pipeline_overrides WHERE id = ? AND pipeline_id = ? AND team_id = ?')
    .run(oid, pid, teamId);
  return { deletedOverrides: Number(res.changes || 0) };
}

/**
 * 创建批量同步批次持久化记录。
 * @param {Object} payload - 批次参数
 * @returns {Promise<Object>} 创建后的批次对象
 */
export async function createPromotionBatch(payload) {
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const ts = now();
  db.prepare(
    `INSERT INTO deploy_promotion_batches
     (id, team_id, pipeline_id, from_stage_id, to_stage_id, status, operator, items_json, created_at, updated_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(payload.id),
    teamId,
    Number(payload.pipelineId),
    Number(payload.fromStageId),
    Number(payload.toStageId),
    String(payload.status || 'running'),
    String(payload.operator || ''),
    JSON.stringify(Array.isArray(payload.items) ? payload.items : []),
    ts,
    ts,
    String(payload.finishedAt || '')
  );
  return getPromotionBatch(payload.id);
}

/**
 * 更新批量同步批次状态与条目。
 * @param {string} batchId - 批次 ID
 * @param {Object} patch - 更新字段
 * @returns {Promise<Object|null>} 更新后的批次对象
 */
export async function updatePromotionBatch(batchId, patch = {}) {
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const current = await getPromotionBatch(batchId);
  if (!current) return null;
  const ts = now();
  db.prepare(
    `UPDATE deploy_promotion_batches
     SET status = ?, items_json = ?, updated_at = ?, finished_at = ?
     WHERE id = ? AND team_id = ?`
  ).run(
    patch.status ?? current.status,
    JSON.stringify(patch.items ?? current.items),
    ts,
    patch.finishedAt ?? current.finishedAt ?? '',
    String(batchId),
    teamId
  );
  return getPromotionBatch(batchId);
}

/**
 * 查询单个批量同步批次。
 * @param {string} batchId - 批次 ID
 * @returns {Promise<Object|null>} 批次对象
 */
export async function getPromotionBatch(batchId) {
  if (!batchId) return null;
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const row = db
    .prepare('SELECT * FROM deploy_promotion_batches WHERE id = ? AND team_id = ?')
    .get(String(batchId), teamId);
  return mapBatchRow(row);
}

/**
 * 查询编排链路最近批量同步记录。
 * @param {number} pipelineId - 编排链路 ID
 * @param {number} [limit=10] - 返回条数上限
 * @returns {Promise<Object[]>} 批次列表
 */
export async function listPromotionBatches(pipelineId, limit = 10) {
  const pid = normalizeOptionalId(pipelineId);
  if (!pid) return [];
  const db = await getDeployDb();
  const teamId = getRequestTeamId();
  const safeLimit = Math.min(Math.max(1, Number(limit || 10)), 50);
  const rows = db
    .prepare('SELECT * FROM deploy_promotion_batches WHERE pipeline_id = ? AND team_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(pid, teamId, safeLimit);
  return rows.map(mapBatchRow).filter(Boolean);
}
