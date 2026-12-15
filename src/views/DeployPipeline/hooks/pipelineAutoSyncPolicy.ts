/**
 * 自动同步前端纯策略模块（零 Vue 运行时依赖，供画布边、检查器、矩阵表与 Node 单测共用）。
 * @description 负责：
 * 1. 自动同步覆盖值三态归一化（'' / 'on' / 'off'）与有效开关计算；
 * 2. 流转边是否支持开启自动同步的校验（仅复用产物直推可用）；
 * 3. 最近一次自动同步执行结果的状态文案、色阶与 tooltip 汇总；
 * 4. 矩阵行自动同步展示摘要与操作菜单项文案计算。
 */

import type {
  AutoSyncOverrideValue,
  BatchAutoSyncOverrideResult,
  PipelineMatrixRow,
  PromotionSyncMode,
  StageAutoSyncLastRun,
} from '@/api/deployPipeline';
import {
  DISABLED_REASONS,
  NO_PERMISSION_REASON,
  firstDisabledReason,
} from '../../../utils/disabledReason.ts';

/** 自动同步最近一次执行结果色阶 */
export type AutoSyncLastRunTone = 'success' | 'error' | 'warning' | 'processing' | 'default';

/** 自动同步最近一次执行结果展示模型 */
export interface AutoSyncLastRunDisplay {
  status: string;
  triggerKind: string;
  isReconcile: boolean;
  label: string;
  tone: AutoSyncLastRunTone;
  attempts: number;
  timeText: string;
  sourceNote: string;
  errorSummary: string;
  tooltip: string;
}

/** 检查器「各应用最近自动同步」列表展示项 */
export interface AppAutoSyncRunListItem {
  key: string;
  sourceTargetId: number;
  projectName: string;
  remark: string;
  display: AutoSyncLastRunDisplay;
  updatedAt: string;
}

/** 矩阵行自动同步展示模型 */
export interface RowAutoSyncDisplay {
  enabled: boolean;
  override: AutoSyncOverrideValue;
  isRebuildBlocked: boolean;
  tooltip: string;
}

/** 自动同步状态元信息映射 */
export const AUTO_SYNC_RUN_STATUS_META: Record<string, { label: string; tone: AutoSyncLastRunTone }> = {
  success: { label: '成功', tone: 'success' },
  failed: { label: '失败', tone: 'error' },
  needs_confirmation: { label: '需人工确认', tone: 'warning' },
  retry_wait: { label: '重试中', tone: 'processing' },
  running: { label: '同步中', tone: 'processing' },
  pending: { label: '待执行', tone: 'processing' },
  skipped: { label: '已跳过', tone: 'default' },
  superseded: { label: '已取代', tone: 'default' },
  interrupted: { label: '已中断', tone: 'warning' },
};

/** 仅支持复用产物直推的禁用提示文案 */
export const AUTO_SYNC_REBUILD_DISABLED_TIP = '自动同步仅支持复用产物直推';

/**
 * 自动同步覆盖三态选项及业务语义说明（用于批量设置菜单与提示）：
 * - ''（跟随流转边）：应用跟随所在流转边的自动同步开关（边开则自动，边关则手动）；
 * - 'on'（强制开启）：即使流转边开关关闭也会自动同步（仅复用产物直推生效；同 Commit 重建将跳过并写日志）；
 * - 'off'（强制关闭）：即使流转边开关开启也绝不自动同步。
 */
export interface AutoSyncOverrideOption {
  value: AutoSyncOverrideValue;
  title: string;
  label: string;
  description: string;
}

export const AUTO_SYNC_OVERRIDE_OPTIONS: readonly AutoSyncOverrideOption[] = [
  {
    value: '',
    title: '自动同步：跟随流转边',
    label: '跟随流转边',
    description: '跟随所在流转边开关（边开则自动，边关则手动）',
  },
  {
    value: 'on',
    title: '自动同步：强制开启',
    label: '强制开启',
    description: '边关时也自动同步（仅复用产物直推生效，同 Commit 重建将跳过并记日志）',
  },
  {
    value: 'off',
    title: '自动同步：强制关闭',
    label: '强制关闭',
    description: '即使流转边开启自动同步，该应用也绝不自动同步',
  },
] as const;

/** 批量自动同步设置失败码中文文案映射 */
export const BATCH_AUTO_SYNC_ERROR_CODE_LABELS: Record<string, string> = {
  target_not_found: '目标不存在或无权访问',
  not_frontend_target: '非前端部署目标',
  not_in_pipeline: '不在当前编排源环境范围内',
  write_failed: '批量保存失败（已回滚）',
};

/** 批量自动同步设置结果汇总 */
export interface BatchAutoSyncSummary {
  level: 'success' | 'warning' | 'error';
  message: string;
  failedLines: string[];
}

/**
 * 归一化单应用自动同步覆盖值（非法值统一回退为 '' 跟随流转边）。
 * @param value 原始覆盖值
 * @returns 归一化后的覆盖三态
 */
export function normalizeAutoSyncOverride(value: unknown): AutoSyncOverrideValue {
  if (value === 'on' || value === 'off') return value;
  return '';
}

/**
 * 判断流转边同步方式是否允许开启自动同步。
 * @param syncMode 同步模式
 * @returns 仅 artifactSync 返回 true，rebuildCommit 返回 false
 */
export function canEnableEdgeAutoSync(syncMode?: PromotionSyncMode | string | null): boolean {
  return (syncMode || 'artifactSync') !== 'rebuildCommit';
}

/**
 * 判断画布边当前是否允许点击切换自动同步开关：
 * 已开启时在任何同步模式下均允许关闭；仅当从关闭切换为开启时要求模式为复用产物直推。
 * @param syncMode 当前边同步模式
 * @param autoSync 当前是否已开启自动同步
 * @returns 是否允许切换
 */
export function canToggleEdgeAutoSync(
  syncMode?: PromotionSyncMode | string | null,
  autoSync?: boolean
): boolean {
  if (autoSync) return true;
  return canEnableEdgeAutoSync(syncMode);
}

/**
 * 计算应用级有效自动同步开关：强制开/关优先，否则继承流转边开关。
 * @param stageAutoSync 流转边（下游阶段）自动同步开关
 * @param overrideAutoSync 应用级覆盖三态
 * @returns 是否开启自动同步
 */
export function resolveEffectiveAutoSync(
  stageAutoSync: boolean | undefined,
  overrideAutoSync: unknown
): boolean {
  const normalized = normalizeAutoSyncOverride(overrideAutoSync);
  if (normalized === 'on') return true;
  if (normalized === 'off') return false;
  return Boolean(stageAutoSync);
}

/**
 * 获取应用级自动同步覆盖文案。
 * @param value 覆盖三态
 * @returns 中文短标签
 */
export function getAutoSyncOverrideLabel(value: unknown): string {
  const normalized = normalizeAutoSyncOverride(value);
  if (normalized === 'on') return '强制开启';
  if (normalized === 'off') return '强制关闭';
  return '跟随流转边';
}

/**
 * 格式化自动同步执行时间（本地时间 `YYYY-MM-DD HH:mm:ss`，纯 JS 实现，不依赖外部时间库）。
 * @param value ISO 时间字符串或时间戳
 * @returns 格式化时间，无效时返回空串或原字符串
 */
export function formatAutoSyncDateTime(value?: string | number | null): string {
  if (value === undefined || value === null || value === '') return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (num: number) => String(num).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * 截断错误摘要，压缩多余空白与换行，便于 tooltip 与紧凑面板展示。
 * @param rawError 原始错误信息
 * @param maxLength 最大字符长度
 * @returns 截断后的摘要
 */
export function summarizeAutoSyncError(rawError?: string | null, maxLength = 120): string {
  const compact = String(rawError || '').replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, Math.max(1, maxLength - 1))}…`;
}

/** 进行中的自动同步状态集合（重启补同步进行中时用于识别展示文案） */
const IN_PROGRESS_AUTO_SYNC_STATUSES = new Set(['pending', 'running', 'retry_wait']);

/**
 * 将后端返回的 `stage.autoSyncLastRun` 或矩阵行 `row.autoSyncLastRun` 映射为前端画布/检查器/矩阵展示结构。
 * @param lastRun 最近一次自动同步执行记录
 * @returns 展示元信息，无记录时返回 null
 */
export function formatAutoSyncLastRunMeta(
  lastRun?: StageAutoSyncLastRun | null
): AutoSyncLastRunDisplay | null {
  if (!lastRun || !String(lastRun.status || '').trim()) return null;
  const status = String(lastRun.status).trim();
  const triggerKind = String(lastRun.triggerKind || '').trim();
  const isReconcile = triggerKind === 'reconcile';
  const baseMapped = AUTO_SYNC_RUN_STATUS_META[status] || { label: status, tone: 'default' as const };

  let label = baseMapped.label;
  let tone: AutoSyncLastRunTone = baseMapped.tone;
  if (isReconcile && status === 'success') {
    label = '重启后已补同步';
    tone = 'success';
  } else if (isReconcile && IN_PROGRESS_AUTO_SYNC_STATUSES.has(status)) {
    label = '重启补同步中';
    tone = 'processing';
  }

  const attempts = Number.isFinite(Number(lastRun.attempts)) && Number(lastRun.attempts) > 0
    ? Math.trunc(Number(lastRun.attempts))
    : 0;
  const timeText = formatAutoSyncDateTime(lastRun.updatedAt);
  const errorSummary = summarizeAutoSyncError(lastRun.lastError);
  const sourceNote = isReconcile
    ? status === 'success'
      ? '服务重启后自动对账补同步'
      : `服务重启后自动对账补同步（当前状态：${baseMapped.label}）`
    : '';

  const lines: string[] = [
    `最近自动同步：${label}${attempts > 1 ? `（第 ${attempts} 次）` : ''}`,
  ];
  if (sourceNote) lines.push(`来源：${sourceNote}`);
  if (timeText) lines.push(`时间：${timeText}`);
  if (errorSummary) lines.push(`说明：${errorSummary}`);

  return {
    status,
    triggerKind,
    isReconcile,
    label,
    tone,
    attempts,
    timeText,
    sourceNote,
    errorSummary,
    tooltip: lines.join('\n'),
  };
}

/**
 * 从当前流转边的矩阵行中提取「各应用最近自动同步」列表（仅保留存在自动同步记录的应用，按最近更新时间倒序）。
 * @param rows 当前流转边矩阵行列表
 * @returns 检查器展示列表
 */
export function buildAppAutoSyncRunItems(
  rows?: readonly Pick<PipelineMatrixRow, 'key' | 'sourceTarget' | 'autoSyncLastRun'>[] | null
): AppAutoSyncRunListItem[] {
  if (!Array.isArray(rows) || !rows.length) return [];
  const items: AppAutoSyncRunListItem[] = [];
  for (const row of rows) {
    const display = formatAutoSyncLastRunMeta(row?.autoSyncLastRun);
    if (!display) continue;
    const sourceTargetId = Number(row?.sourceTarget?.id || 0);
    const projectName = String(row?.sourceTarget?.projectName || '').trim() || `目标 #${sourceTargetId}`;
    items.push({
      key: String(row?.key || sourceTargetId || projectName),
      sourceTargetId,
      projectName,
      remark: String(row?.sourceTarget?.remark || '').trim(),
      display,
      updatedAt: String(row?.autoSyncLastRun?.updatedAt || ''),
    });
  }
  return items.sort((a, b) => {
    const timeDiff = b.updatedAt.localeCompare(a.updatedAt);
    if (timeDiff !== 0) return timeDiff;
    return a.projectName.localeCompare(b.projectName);
  });
}

/**
 * 生成画布边编辑态「自动同步」按钮的悬浮提示。
 * @param syncMode 当前边同步模式
 * @param autoSync 当前边自动同步开关
 * @returns 提示文案
 */
export function getEdgeAutoSyncToggleTitle(
  syncMode?: PromotionSyncMode | string | null,
  autoSync?: boolean
): string {
  if (!canEnableEdgeAutoSync(syncMode)) {
    return autoSync
      ? `${AUTO_SYNC_REBUILD_DISABLED_TIP}（当前为开启状态，点击可关闭）`
      : AUTO_SYNC_REBUILD_DISABLED_TIP;
  }
  return autoSync
    ? '自动同步已开启：上游发布生效后自动同步到下游（点击关闭）'
    : '自动同步已关闭：点击开启，上游发布生效后自动同步到下游';
}

/**
 * 计算矩阵行「自动」标签的展示信息与提示文案。
 * @param input 行同步模式、行有效开关、边默认开关及行覆盖值
 * @returns 展示模型
 */
export function describeRowAutoSync(input: {
  syncMode?: PromotionSyncMode | string | null;
  rowAutoSync?: boolean;
  stageAutoSync?: boolean;
  overrideAutoSync?: unknown;
}): RowAutoSyncDisplay {
  const override = normalizeAutoSyncOverride(input.overrideAutoSync);
  const enabled = typeof input.rowAutoSync === 'boolean'
    ? input.rowAutoSync
    : resolveEffectiveAutoSync(input.stageAutoSync, override);
  const isRebuildBlocked = enabled && !canEnableEdgeAutoSync(input.syncMode);
  const sourceDesc = override === 'on' ? '应用强制开启' : '跟随流转边开启';
  const tooltip = !enabled
    ? `自动同步已关闭（${getAutoSyncOverrideLabel(override)}）`
    : isRebuildBlocked
      ? `自动同步已设为开启（${sourceDesc}），但当前为「同 Commit 重建」模式，实际触发时将跳过（${AUTO_SYNC_REBUILD_DISABLED_TIP}）`
      : `自动同步已开启（${sourceDesc}）：上游发布生效后自动同步到下游`;

  return {
    enabled,
    override,
    isRebuildBlocked,
    tooltip,
  };
}

/**
 * 计算矩阵顶部「批量设置」按钮的禁用原因：无权限 > 中心服务不可用 > 未勾选应用。空串表示可用。
 * @param ctx 只读态、中心不可用状态与当前已勾选数量
 * @returns 禁用原因，可用时返回空串
 */
export function resolveBatchAutoSyncReason(ctx: {
  readonly?: boolean;
  centralUnavailable?: boolean;
  selectedCount: number;
}): string {
  return firstDisabledReason([
    { when: Boolean(ctx.readonly), reason: NO_PERMISSION_REASON },
    { when: Boolean(ctx.centralUnavailable), reason: DISABLED_REASONS.centralUnavailable },
    { when: ctx.selectedCount <= 0, reason: '请先勾选要设置的应用' },
  ]);
}

/**
 * 将后端批量自动同步覆盖单项失败错误码转换为易读中文说明。
 * @param code 后端错误码
 * @param fallbackMessage 后端返回兜底消息
 * @returns 中文原因说明
 */
export function formatBatchAutoSyncFailureReason(code?: string, fallbackMessage?: string): string {
  const key = String(code || '').trim();
  if (key && BATCH_AUTO_SYNC_ERROR_CODE_LABELS[key]) {
    return BATCH_AUTO_SYNC_ERROR_CODE_LABELS[key];
  }
  return String(fallbackMessage || '').trim() || '设置失败';
}

/**
 * 汇总批量设置自动同步结果，区分全成功 / 部分失败 / 全部失败并生成失败明细行。
 * @param result 后端批量接口返回结果
 * @param label 目标模式中文名（如「跟随流转边」「强制开启」「强制关闭」）
 * @returns 展示级别、汇总提示与失败明细行
 */
export function summarizeBatchAutoSyncResult(
  result: Pick<BatchAutoSyncOverrideResult, 'total' | 'updated' | 'unchanged' | 'failed' | 'results'>,
  label: string
): BatchAutoSyncSummary {
  const failedLines = (result.results || [])
    .filter((item) => item.status === 'failed')
    .map((item) => {
      const name = String(item.projectName || '').trim() || `目标 #${item.sourceTargetId}`;
      const reason = formatBatchAutoSyncFailureReason(item.code, item.message);
      return `${name}：${reason}`;
    });

  if (result.failed === 0) {
    let message: string;
    if (result.updated > 0 && result.unchanged > 0) {
      message = `已将 ${result.updated} 个应用设为「${label}」（另有 ${result.unchanged} 个无需变更）`;
    } else if (result.updated > 0) {
      message = `已将 ${result.updated} 个应用设为「${label}」`;
    } else {
      message = `所选 ${result.total} 个应用均已是「${label}」，无需变更`;
    }
    return { level: 'success', message, failedLines: [] };
  }

  if (result.updated > 0 || result.unchanged > 0) {
    const parts: string[] = [];
    if (result.updated > 0) parts.push(`更新 ${result.updated} 个`);
    if (result.unchanged > 0) parts.push(`无变更 ${result.unchanged} 个`);
    parts.push(`失败 ${result.failed} 个`);
    return {
      level: 'warning',
      message: `批量设为「${label}」部分失败（${parts.join('，')}），已保留失败项勾选以便重试`,
      failedLines,
    };
  }

  return {
    level: 'error',
    message: `批量设为「${label}」失败（共 ${result.failed} 个应用）`,
    failedLines,
  };
}

/**
 * 按当前可见且可勾选的键集合裁剪已选列表（去重并保持原有顺序）。
 * @param selected 当前已选 ID 列表
 * @param validKeys 当前有效键集合
 * @returns 裁剪后的已选 ID 列表
 */
export function reconcileSelectedKeys(
  selected: readonly number[],
  validKeys: Iterable<number>
): number[] {
  const validSet = validKeys instanceof Set ? validKeys : new Set(validKeys);
  const seen = new Set<number>();
  const next: number[] = [];
  for (const id of selected || []) {
    if (validSet.has(id) && !seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  return next;
}

/**
 * 判断两组已选 ID 是否表示同一集合（顺序无关），用于避免表格受控同步产生回环事件。
 * @param a 列表 A
 * @param b 列表 B
 * @returns 是否集合相等
 */
export function areSelectedKeysEqual(a: readonly number[], b: readonly number[]): boolean {
  const setA = new Set(a || []);
  const setB = new Set(b || []);
  if (setA.size !== setB.size) return false;
  for (const id of setA) {
    if (!setB.has(id)) return false;
  }
  return true;
}

/**
 * 计算批量自动同步完成后的新选区：全部成功清空勾选；存在失败项时仅保留失败项 ID 便于重试。
 * @param result 批量接口返回结果
 * @returns 下一步应勾选的 sourceTargetId 列表
 */
export function nextSelectionAfterBatch(
  result: Pick<BatchAutoSyncOverrideResult, 'failed' | 'results'>
): number[] {
  if (!result || result.failed === 0) return [];
  const seen = new Set<number>();
  const failedIds: number[] = [];
  for (const item of result.results || []) {
    if (item.status === 'failed' && !seen.has(item.sourceTargetId)) {
      seen.add(item.sourceTargetId);
      failedIds.push(item.sourceTargetId);
    }
  }
  return failedIds;
}
