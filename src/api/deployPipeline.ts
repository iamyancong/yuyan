/**
 * 前端多环境发布编排 API 客户端与契约类型。
 * @description 复用 src/api/deploy.ts 的统一 axios 实例、鉴权头与 NDJSON/SSE 进度流解析。
 */

import {
  consumeProgressStream,
  deployApiClient,
  fetchDeployProgress,
  getActiveDeployApiUrl,
  getDeployApiAuthHeaders,
  unwrapDeployResponse,
  type DeployProgressEvent,
  type DeployProgressOptions,
  type DeployRecord,
  type DeployTargetCleanupPreview,
} from './deploy';
import { CENTRAL_LIST_READ_TIMEOUT_MS } from '@/utils/centralReadRecovery';

/** 晋级同步模式 */
export type PromotionSyncMode = 'artifactSync' | 'rebuildCommit';

/** 单应用自动同步覆盖三态（'' 跟随流转边 / 'on' 强制开启 / 'off' 强制关闭） */
export type AutoSyncOverrideValue = '' | 'on' | 'off';

/** 自动同步执行状态 */
export type AutoSyncRunStatus =
  | 'pending'
  | 'running'
  | 'retry_wait'
  | 'success'
  | 'failed'
  | 'needs_confirmation'
  | 'skipped'
  | 'superseded'
  | 'interrupted';

/** 自动同步触发来源类型（空串为常规触发，reconcile 为重启后自动对账补同步） */
export type AutoSyncTriggerKind = '' | 'reconcile';

/** 阶段或单应用最近一次自动同步摘要 */
export interface StageAutoSyncLastRun {
  status: AutoSyncRunStatus | string;
  triggerKind?: AutoSyncTriggerKind | string;
  sourceRecordId: number;
  batchId: string;
  errorCode: string;
  lastError: string;
  attempts: number;
  updatedAt: string;
}

/** 编排阶段应用发现作用域模式 */
export type PipelineScopeMode = 'server' | 'root' | 'anchor';

/** 矩阵行差异状态 */
export type PipelineRowDiffStatus =
  | 'ahead'
  | 'aligned'
  | 'notDeployed'
  | 'sourceNotDeployed'
  | 'ambiguous'
  | 'excluded';

/** 下游目标映射状态 */
export type PipelineDownstreamStatus =
  | 'matched'
  | 'autoCreate'
  | 'ambiguous'
  | 'invalidPath'
  | 'excluded';

/** 编排阶段配置 */
export interface DeployPipelineStage {
  id: number;
  pipelineId: number;
  stageOrder: number;
  envLabel: string;
  scopeMode: PipelineScopeMode;
  baseDeployRoot: string;
  nginxInstanceId?: number;
  serverId: number;
  serverName: string;
  serverHost: string;
  anchorTargetId: number | null;
  anchorTargetName: string;
  anchorProjectPath: string;
  anchorDeployRoot: string;
  anchorApplicationKind: string;
  anchorNginxInstanceId: number;
  anchorVisitUrl: string;
  syncMode: PromotionSyncMode;
  autoSync?: boolean;
  autoSyncLastRun?: StageAutoSyncLastRun | null;
  positionX?: number | null;
  positionY?: number | null;
  createdAt: string;
  updatedAt: string;
}

/** 单项目例外覆盖配置 */
export interface DeployPipelineOverride {
  id: number;
  pipelineId: number;
  sourceTargetId: number;
  toStageId: number;
  targetId: number | null;
  syncMode: PromotionSyncMode | '';
  autoSync?: AutoSyncOverrideValue;
  excluded: boolean;
  customRelativePath: string;
  customDeployRoot: string;
  createdAt: string;
  updatedAt: string;
}

/** 发布编排链路 */
export interface DeployPipeline {
  id: number;
  teamId?: string;
  name: string;
  description: string;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  stages: DeployPipelineStage[];
  overrides: DeployPipelineOverride[];
}

/** 编排链路保存参数 */
export interface DeployPipelinePayload {
  name: string;
  description?: string;
  enabled?: boolean;
  createdBy?: string;
  stages: Array<{
    id?: number | null;
    envLabel: string;
    scopeMode?: PipelineScopeMode;
    baseDeployRoot?: string;
    nginxInstanceId?: number | null;
    serverId: number;
    anchorTargetId?: number | null;
    syncMode?: PromotionSyncMode;
    autoSync?: boolean;
    positionX?: number | null;
    positionY?: number | null;
  }>;
  /** 新建编排时可选附带的初始单项目覆盖规则（按 toStageOrder 关联目标阶段） */
  overrides?: Array<{
    sourceTargetId: number;
    toStageOrder?: number;
    targetId?: number | null;
    syncMode?: PromotionSyncMode | '';
    autoSync?: AutoSyncOverrideValue;
    excluded?: boolean;
    customRelativePath?: string;
    customDeployRoot?: string;
  }>;
}

/** 单项目覆盖保存参数 */
export interface DeployPipelineOverridePayload {
  sourceTargetId: number;
  toStageId: number;
  targetId?: number | null;
  syncMode?: PromotionSyncMode | '';
  autoSync?: AutoSyncOverrideValue;
  excluded?: boolean;
  customRelativePath?: string;
  customDeployRoot?: string;
}

/** 批量设置单应用自动同步覆盖请求参数 */
export interface BatchAutoSyncOverridePayload {
  toStageId: number;
  autoSync: AutoSyncOverrideValue;
  sourceTargetIds: number[];
}

/** 批量设置单应用自动同步覆盖单项状态 */
export type BatchAutoSyncOverrideItemStatus = 'updated' | 'unchanged' | 'failed';

/** 批量设置单应用自动同步覆盖单项结果 */
export interface BatchAutoSyncOverrideItemResult {
  sourceTargetId: number;
  projectName: string;
  status: BatchAutoSyncOverrideItemStatus;
  code?: string;
  message?: string;
}

/** 批量设置单应用自动同步覆盖响应结果 */
export interface BatchAutoSyncOverrideResult {
  pipelineId: number;
  toStageId: number;
  autoSync: AutoSyncOverrideValue;
  total: number;
  updated: number;
  unchanged: number;
  failed: number;
  results: BatchAutoSyncOverrideItemResult[];
}

/** 矩阵内目标摘要 */
export interface PipelineMatrixTargetSummary {
  id: number;
  projectId: number;
  projectName: string;
  projectDescription: string;
  projectPath: string;
  repositoryUrl: string;
  defaultBranch: string;
  envName: string;
  remark?: string;
  listenPort?: number;
  applicationKind: string;
  serverId: number;
  serverName: string;
  serverHost: string;
  deployRoot: string;
  uploadStrategy: string;
  visitUrl: string;
  managedByPipelineId: number | null;
  originTargetId: number | null;
}

/** 矩阵内线上版本摘要 */
export interface PipelineVersionSummary {
  recordId: number;
  commitSha: string;
  commitMessage: string;
  branch: string;
  action: string;
  operator: string;
  finishedAt: string;
  verifyStatus?: string | null;
}

/** 下游候选目标摘要 */
export interface PipelineCandidateTarget {
  id: number;
  projectName: string;
  envName: string;
  remark?: string;
  listenPort?: number;
  deployRoot: string;
  defaultBranch: string;
  applicationKind: string;
  managedByPipelineId: number | null;
}

/** 矩阵单行应用数据 */
export interface PipelineMatrixRow {
  key: string;
  role: 'anchor' | 'micro' | 'linked';
  relativePath: string;
  inBaseRoot?: boolean;
  sourceTarget: PipelineMatrixTargetSummary;
  sourceVersion: PipelineVersionSummary | null;
  downstreamStatus: PipelineDownstreamStatus;
  matchSource: string;
  downstreamTarget: PipelineMatrixTargetSummary | null;
  downstreamVersion: PipelineVersionSummary | null;
  derivedDeployRoot: string;
  willAutoCreateTarget: boolean;
  syncMode: PromotionSyncMode;
  autoSync?: boolean;
  autoSyncLastRun?: StageAutoSyncLastRun | null;
  candidates: PipelineCandidateTarget[];
  reason: string;
  diffStatus: PipelineRowDiffStatus;
  canPromote: boolean;
  override: DeployPipelineOverride | null;
}

/** 相邻阶段流转摘要 */
export interface PipelineTransitionSummary {
  fromStageId: number;
  toStageId: number;
  fromEnvLabel: string;
  toEnvLabel: string;
  fromServerId?: number;
  toServerId?: number;
  fromScopeMode?: PipelineScopeMode;
  toScopeMode?: PipelineScopeMode;
  fromBaseRoot?: string;
  toBaseRoot?: string;
  defaultSyncMode: PromotionSyncMode;
  autoSync?: boolean;
  autoSyncLastRun?: StageAutoSyncLastRun | null;
}

/** 基准目录候选 */
export interface PipelineBaseRootCandidate {
  path: string;
  reason: string;
  appCount: number;
  score: number;
}

/** 单台服务器编排画像 */
export interface PipelineServerProfile {
  serverId: number;
  serverName: string;
  serverHost: string;
  inferredEnvLabel: string;
  envRank: number;
  explicitEnv: boolean;
  frontendTargetCount: number;
  nonManagedTargetCount: number;
  recommendedBaseRoot: string;
  baseRootCandidates: PipelineBaseRootCandidate[];
  mainTargetId: number | null;
  mainTargetName: string;
}

/** 智能推荐编排条目 */
export interface PipelineSuggestion {
  key: string;
  name: string;
  description: string;
  score: number;
  sharedRepoCount: number;
  matchedByRule: boolean;
  ruleText: string;
  existingPipelineId: number | null;
  existingPipelineName: string;
  existingPipelineScopeMode: string;
  summary: {
    total: number;
    matched: number;
    autoCreate: number;
    needsAttention: number;
  };
  stages: Array<{
    envLabel: string;
    serverId: number;
    serverName: string;
    scopeMode: PipelineScopeMode;
    baseDeployRoot: string;
    syncMode: PromotionSyncMode;
  }>;
}

/** 智能推荐响应 */
export interface PipelineSuggestionsResult {
  suggestions: PipelineSuggestion[];
  serverProfiles: PipelineServerProfile[];
}

/** 草稿规则预览响应 */
export interface PipelineDraftPreviewResult {
  stages: Array<{
    id: number;
    stageOrder: number;
    envLabel: string;
    serverId: number;
    serverName: string;
    serverHost: string;
    scopeMode: PipelineScopeMode;
    baseDeployRoot: string;
    anchorTargetId: number | null;
    syncMode: PromotionSyncMode;
    recommendedBaseRoot: string;
    baseRootCandidates: PipelineBaseRootCandidate[];
  }>;
  transitions: Array<{
    fromStageOrder: number;
    toStageOrder: number;
    fromEnvLabel: string;
    toEnvLabel: string;
    fromServerName: string;
    toServerName: string;
    fromBaseRoot: string;
    toBaseRoot: string;
    recommendedFromBaseRoot: string;
    recommendedToBaseRoot: string;
    syncMode: PromotionSyncMode;
    summary: {
      total: number;
      matched: number;
      autoCreate: number;
      ambiguous: number;
      invalidPath: number;
      excluded: number;
      ahead: number;
      aligned: number;
      notDeployed: number;
      sourceNotDeployed: number;
    };
    rows: PipelineMatrixRow[];
  }>;
  existingPipeline: {
    id: number;
    name: string;
    scopeMode: PipelineScopeMode;
  } | null;
}

/** 编排版本对齐矩阵响应 */
export interface DeployPipelineMatrix {
  pipeline: DeployPipeline;
  activeTransition: PipelineTransitionSummary;
  transitions: PipelineTransitionSummary[];
  summary: {
    total: number;
    ahead: number;
    aligned: number;
    notDeployed: number;
    sourceNotDeployed: number;
    ambiguous: number;
    excluded: number;
  };
  rows: PipelineMatrixRow[];
}

/** 单个部署目标命中的下游编排上下文 */
export interface TargetPromotionContext {
  pipelineId: number;
  pipelineName: string;
  stageIndex: number;
  stages: Array<{
    id: number;
    stageOrder: number;
    envLabel: string;
    serverId: number;
    serverName: string;
    syncMode: PromotionSyncMode;
  }>;
  fromStage: { id: number; envLabel: string; serverId: number; serverName: string };
  toStage: { id: number; envLabel: string; serverId: number; serverName: string };
  role: 'anchor' | 'micro' | 'linked';
  relativePath: string;
  syncMode: PromotionSyncMode;
  downstreamStatus: PipelineDownstreamStatus;
  downstreamTarget: PipelineMatrixTargetSummary | null;
  derivedDeployRoot: string;
  willAutoCreateTarget: boolean;
  candidates: PipelineCandidateTarget[];
  reason: string;
  sourceVersion: PipelineVersionSummary | null;
  downstreamVersion: PipelineVersionSummary | null;
  diffStatus: PipelineRowDiffStatus;
  canPromote: boolean;
}

/** 单应用晋级预检结果 */
export interface PromotionPreviewResult {
  pipelineId: number;
  pipelineName: string;
  fromStage: { id: number; envLabel: string; serverId: number; serverName: string };
  toStage: { id: number; envLabel: string; serverId: number; serverName: string };
  role: 'anchor' | 'micro' | 'linked';
  relativePath: string;
  sourceTarget: {
    id: number;
    projectName: string;
    envName: string;
    defaultBranch: string;
    deployRoot: string;
    uploadStrategy: string;
  };
  sourceVersion: PipelineVersionSummary | null;
  downstreamTarget: {
    id: number;
    projectName: string;
    envName: string;
    deployRoot: string;
    uploadStrategy: string;
    visitUrl: string;
    managedByPipelineId: number | null;
  } | null;
  downstreamVersion: PipelineVersionSummary | null;
  derivedDeployRoot: string;
  willAutoCreateTarget: boolean;
  effectiveSyncMode: PromotionSyncMode;
  canExecute: boolean;
  warnings: string[];
  cleanupPreview: (DeployTargetCleanupPreview & { directoryExists?: boolean }) | null;
  cleanupPreviewError: string;
}

/** 单应用晋级执行请求参数 */
export interface PromoteTargetPayload {
  sourceTargetId: number;
  toStageId: number;
  expectedSourceRecordId?: number;
  modeOverride?: PromotionSyncMode;
  operator?: string;
  forceInstallDependencies?: boolean;
  extraCleanupNames?: string[];
  cleanReplaceConfirmed?: boolean;
  confirmedFingerprint?: string;
}

/** 批量预检单项 */
export interface BatchPromotionPreviewItem {
  sourceTargetId: number;
  projectName: string;
  ok: boolean;
  error?: string;
  preview?: PromotionPreviewResult;
}

/** 批量同步单项状态 */
export interface BatchPromotionItem {
  sourceTargetId: number;
  downstreamTargetId: number;
  projectName: string;
  role: string;
  syncMode: PromotionSyncMode;
  derivedDeployRoot: string;
  createdManagedTarget: boolean;
  sourceRecordId: number;
  sourceCommitSha: string;
  status: 'queued' | 'running' | 'success' | 'failed' | 'stopped';
  stage: string;
  percent: number;
  message: string;
  recordId: number;
  taskId: number | null;
  error: string;
  startedAt: string;
  finishedAt: string;
  liveEvents?: DeployProgressEvent[];
}

/** 批量同步批次状态 */
export interface BatchPromotionBatch {
  id: string;
  pipelineId: number;
  fromStageId: number;
  toStageId: number;
  status: 'running' | 'completed' | 'partial_failed' | 'failed';
  operator: string;
  items: BatchPromotionItem[];
  createdAt: string;
  updatedAt: string;
  finishedAt: string;
}

/** 获取全部编排链路 */
export const listDeployPipelines = (signal?: AbortSignal) =>
  deployApiClient
    .get('/pipelines', { signal, timeout: CENTRAL_LIST_READ_TIMEOUT_MS })
    .then(unwrapDeployResponse<DeployPipeline[]>);

/** 获取智能推荐的一键生成编排列表与服务器画像 */
export const getDeployPipelineSuggestions = (signal?: AbortSignal) =>
  deployApiClient
    .get('/pipelines/suggestions', { signal, timeout: CENTRAL_LIST_READ_TIMEOUT_MS })
    .then(unwrapDeployResponse<PipelineSuggestionsResult>);

/** 预览草稿编排配置的应用合并与路径映射规则 */
export const previewDraftDeployPipeline = (
  payload: {
    stages: DeployPipelinePayload['stages'];
    overrides?: DeployPipelinePayload['overrides'];
  },
  signal?: AbortSignal
) =>
  deployApiClient
    .post('/pipelines/preview-draft', payload, { signal, timeout: CENTRAL_LIST_READ_TIMEOUT_MS })
    .then(unwrapDeployResponse<PipelineDraftPreviewResult>);

/** 获取单条编排链路 */
export const getDeployPipeline = (id: number, signal?: AbortSignal) =>
  deployApiClient
    .get(`/pipelines/${id}`, { signal, timeout: CENTRAL_LIST_READ_TIMEOUT_MS })
    .then(unwrapDeployResponse<DeployPipeline>);

/** 新建编排链路 */
export const createDeployPipeline = (payload: DeployPipelinePayload) =>
  deployApiClient.post('/pipelines', payload).then(unwrapDeployResponse<DeployPipeline>);

/** 更新编排链路 */
export const updateDeployPipeline = (id: number, payload: DeployPipelinePayload) =>
  deployApiClient.put(`/pipelines/${id}`, payload).then(unwrapDeployResponse<DeployPipeline>);

/** 删除编排链路 */
export const deleteDeployPipeline = (id: number) =>
  deployApiClient.delete(`/pipelines/${id}`).then(unwrapDeployResponse<{ deletedPipelines: number }>);

/** 获取编排版本对齐矩阵 */
export const getDeployPipelineMatrix = (
  id: number,
  params?: { fromStageId?: number; toStageId?: number },
  signal?: AbortSignal
) =>
  deployApiClient
    .get(`/pipelines/${id}/matrix`, { params, signal, timeout: CENTRAL_LIST_READ_TIMEOUT_MS })
    .then(unwrapDeployResponse<DeployPipelineMatrix>);

/** 保存单项目例外覆盖规则 */
export const upsertDeployPipelineOverride = (pipelineId: number, payload: DeployPipelineOverridePayload) =>
  deployApiClient
    .put(`/pipelines/${pipelineId}/overrides`, payload)
    .then(unwrapDeployResponse<DeployPipelineOverride>);

/** 批量设置多个应用的自动同步覆盖规则 */
export const batchSetDeployPipelineOverrideAutoSync = (
  pipelineId: number,
  payload: BatchAutoSyncOverridePayload
) =>
  deployApiClient
    .put(`/pipelines/${pipelineId}/overrides/auto-sync-batch`, payload)
    .then(unwrapDeployResponse<BatchAutoSyncOverrideResult>);

/** 删除单项目例外覆盖规则 */
export const deleteDeployPipelineOverride = (pipelineId: number, overrideId: number) =>
  deployApiClient
    .delete(`/pipelines/${pipelineId}/overrides/${overrideId}`)
    .then(unwrapDeployResponse<{ deletedOverrides: number }>);

/** 查询单个目标命中的下游编排流转上下文 */
export const getTargetDeployPipelines = (targetId: number, signal?: AbortSignal) =>
  deployApiClient
    .get(`/targets/${targetId}/pipelines`, { signal, timeout: CENTRAL_LIST_READ_TIMEOUT_MS })
    .then(unwrapDeployResponse<TargetPromotionContext[]>);

/** 单应用晋级前预检 */
export const previewPipelinePromotion = (
  pipelineId: number,
  payload: { sourceTargetId: number; toStageId?: number; modeOverride?: PromotionSyncMode; skipCleanupProbe?: boolean },
  signal?: AbortSignal
) =>
  deployApiClient
    .post(`/pipelines/${pipelineId}/preview`, payload, { signal })
    .then(unwrapDeployResponse<PromotionPreviewResult>);

/**
 * 执行单应用晋级并消费实时 NDJSON/SSE 进度流。
 * @param pipelineId 编排链路 ID
 * @param payload 晋级参数
 * @param options 进度流回调
 * @returns 最终发布记录
 */
export async function promotePipelineTargetWithProgress(
  pipelineId: number,
  payload: PromoteTargetPayload,
  options: DeployProgressOptions = {}
): Promise<DeployRecord> {
  const url = await getActiveDeployApiUrl(`/pipelines/${pipelineId}/promote?stream=1`);
  const response = await fetchDeployProgress(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/x-ndjson',
      ...getDeployApiAuthHeaders(),
    },
    body: JSON.stringify(payload),
    signal: options.signal,
  });
  return consumeProgressStream<DeployRecord>(response, options);
}

/** 批量晋级前统一预检（Phase 4） */
export const previewBatchPipelinePromotion = (
  pipelineId: number,
  payload: { toStageId?: number; sourceTargetIds: number[] },
  signal?: AbortSignal
) =>
  deployApiClient
    .post(`/pipelines/${pipelineId}/batch-preview`, payload, { signal })
    .then(unwrapDeployResponse<{ items: BatchPromotionPreviewItem[] }>);

/** 发起批量同步任务（Phase 4） */
export const startBatchPipelinePromotion = (
  pipelineId: number,
  payload: {
    toStageId?: number;
    operator?: string;
    items: Array<{
      sourceTargetId: number;
      expectedSourceRecordId?: number;
      modeOverride?: PromotionSyncMode;
      extraCleanupNames?: string[];
      cleanReplaceConfirmed?: boolean;
      confirmedFingerprint?: string;
    }>;
  }
) =>
  deployApiClient
    .post(`/pipelines/${pipelineId}/batch-promote`, payload)
    .then(unwrapDeployResponse<BatchPromotionBatch>);

/** 查询批量同步批次最新状态（Phase 4） */
export const getBatchPipelinePromotion = (batchId: string, signal?: AbortSignal) =>
  deployApiClient
    .get(`/pipelines/batches/${encodeURIComponent(batchId)}`, { signal })
    .then(unwrapDeployResponse<BatchPromotionBatch>);

/** 重试批量同步中的失败项（Phase 4） */
export const retryBatchPipelinePromotionFailed = (batchId: string, payload?: { operator?: string }) =>
  deployApiClient
    .post(`/pipelines/batches/${encodeURIComponent(batchId)}/retry-failed`, payload || {})
    .then(unwrapDeployResponse<BatchPromotionBatch>);
