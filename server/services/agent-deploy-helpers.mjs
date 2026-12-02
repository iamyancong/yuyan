/**
 * Agent 部署查询、预检、诊断与回滚保护辅助函数。
 * @description 供 agent-command-service 复用，聚焦纯数据转换、安全校验与 GitLab 远程分支比对。
 */

import { diagnoseBuildFailure } from '../shared/build-failure-diagnosis.mjs';
import { redactAgentText, redactAgentValue } from './agent-security.mjs';
import { countUnpushedCommits, normalizeRepositoryUrl } from './agent-workspace-service.mjs';
import { verifyPublishCleanupGate } from './deploy-cleanup-policy.mjs';
import { summarizeFailedRecordLogs } from './deploy-error-summary.mjs';
import { isGitlabHostAllowed, normalizeGitlabHostValue } from './gitlab-host-policy.mjs';

const NON_PRODUCTION_ENV_PATTERNS = [
  /预生产|准生产|非生产|预发布|测试|开发|联调|演示|沙箱/,
  /(?:^|[^a-z0-9])(?:pre[-_]?prod|preprod|non[-_]?prod|nonprod|staging|stage|uat|sit|qa|dev|test|demo|sandbox)(?:$|[^a-z0-9])/i,
];
const PRODUCTION_ENV_PATTERNS = [
  /生产|正式|线上/,
  /(?:^|[^a-z0-9])(?:prod|production|prd|online|live)(?:$|[^a-z0-9])/i,
];

/**
 * 判断部署环境名称是否属于生产环境（用于 MCP 回滚强制审批策略）。
 * @param {unknown} envName 部署环境名称
 * @returns {boolean} 是否生产环境
 */
export function isProductionEnvironmentName(envName) {
  const normalized = String(envName || '').trim();
  if (!normalized) return false;
  if (NON_PRODUCTION_ENV_PATTERNS.some((pattern) => pattern.test(normalized))) return false;
  return PRODUCTION_ENV_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * 判断部署目标是否属于当前已授权工作区。
 * @param {Record<string, unknown>} target 部署目标
 * @param {Record<string, unknown>} workspace 当前工作区信息
 * @returns {boolean} 是否匹配
 */
export function isTargetWorkspaceMatch(target, workspace) {
  const targetRepository = normalizeRepositoryUrl(target?.repositoryUrl || '');
  const workspaceRepository = normalizeRepositoryUrl(workspace?.remoteUrl || '');
  const repositoryMatched = Boolean(targetRepository && workspaceRepository && targetRepository === workspaceRepository);
  const fallbackMatched = !targetRepository && (
    String(target?.projectPath || '') === String(workspace?.projectName || '')
    || String(target?.projectName || '') === String(workspace?.projectName || '')
  );
  return repositoryMatched || fallbackMatched;
}

/**
 * 按环境名称筛选目标列表：优先大小写无关精确匹配，无精确结果时降级子串匹配。
 * @param {Array<Record<string, unknown>>} targets 目标列表
 * @param {unknown} envName 环境筛选词
 * @returns {Array<Record<string, unknown>>} 匹配目标
 */
export function filterTargetsByEnvName(targets, envName) {
  const keyword = String(envName || '').trim().toLowerCase();
  if (!keyword) return Array.isArray(targets) ? targets : [];
  const list = Array.isArray(targets) ? targets : [];
  const exact = list.filter((item) => String(item?.envName || '').trim().toLowerCase() === keyword);
  if (exact.length > 0) return exact;
  return list.filter((item) => String(item?.envName || '').trim().toLowerCase().includes(keyword));
}

/**
 * 比较实际 Commit SHA 与调用方期望 Commit SHA（支持 7-40 位前缀或完整 SHA）。
 * @param {unknown} actualSha 实际 SHA
 * @param {unknown} expectedSha 期望 SHA
 * @returns {boolean} 是否匹配
 */
export function matchesCommitShaPrefix(actualSha, expectedSha) {
  const actual = String(actualSha || '').trim().toLowerCase();
  const expected = String(expectedSha || '').trim().toLowerCase();
  if (!actual || !expected || expected.length < 7) return false;
  return actual === expected || actual.startsWith(expected);
}

/**
 * 计算发布记录耗时（毫秒）。
 * @param {unknown} startedAt 开始时间 ISO 字符串
 * @param {unknown} finishedAt 结束时间 ISO 字符串
 * @returns {number|null} 耗时毫秒数
 */
export function computeDurationMs(startedAt, finishedAt) {
  const start = Date.parse(String(startedAt || ''));
  const end = Date.parse(String(finishedAt || ''));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

/**
 * 生成结构化脱敏发布记录摘要。
 * @param {Record<string, unknown>|null} record 原始发布记录
 * @returns {Record<string, unknown>|null} 记录摘要
 */
export function buildRecordSummary(record) {
  if (!record || typeof record !== 'object') return null;
  const verifyStatus = record.verifyStatus ?? record.verifyResult?.status ?? null;
  return redactAgentValue({
    recordId: Number(record.id || record.recordId || 0),
    targetId: Number(record.targetId || 0),
    action: String(record.action || 'deploy'),
    status: String(record.status || ''),
    branch: String(record.branch || ''),
    commitSha: String(record.commitSha || ''),
    commitMessage: String(record.commitMessage || ''),
    commitAuthor: String(record.commitAuthor || ''),
    operator: String(record.operator || ''),
    startedAt: String(record.startedAt || ''),
    finishedAt: String(record.finishedAt || ''),
    durationMs: computeDurationMs(record.startedAt, record.finishedAt),
    verifyStatus,
    errorSummary: record.errorSummary || null,
    isCurrentVersion: Boolean(record.isCurrentVersion),
    canRollback: Boolean(record.canRollback),
    backupRecordId: Number(record.backupRecordId || 0) || null,
  });
}

/**
 * 生成部署目标摘要信息。
 * @param {Record<string, unknown>} target 部署目标
 * @returns {Record<string, unknown>} 目标摘要
 */
export function buildTargetBrief(target) {
  return redactAgentValue({
    id: Number(target?.id || 0),
    projectName: String(target?.projectName || ''),
    projectType: String(target?.projectType || 'frontend'),
    envName: String(target?.envName || ''),
    defaultBranch: String(target?.defaultBranch || ''),
    serverName: String(target?.serverName || ''),
    visitUrl: String(target?.visitUrl || ''),
  });
}

/**
 * 归一化单条发布目标的 currentVersion 字段。
 * @param {Record<string, unknown>} target 目标对象
 * @returns {Record<string, unknown>} 含 currentVersion 的目标对象
 */
export function normalizeTargetWithCurrentVersion(target) {
  const safeTarget = redactAgentValue(target || {});
  const current = safeTarget.currentVersion && typeof safeTarget.currentVersion === 'object'
    ? {
        recordId: Number(safeTarget.currentVersion.recordId || 0),
        commitSha: String(safeTarget.currentVersion.commitSha || ''),
        commitMessage: String(safeTarget.currentVersion.commitMessage || ''),
        finishedAt: String(safeTarget.currentVersion.finishedAt || ''),
        verifyStatus: safeTarget.currentVersion.verifyStatus ?? null,
      }
    : null;
  return {
    ...safeTarget,
    currentVersion: current && current.recordId ? current : null,
  };
}

/**
 * 过滤、截取并脱敏发布记录日志。
 * @param {unknown[]} logs 原始日志列表
 * @param {{ logLevel?: 'error'|'warn'|'all', stage?: string, tailLines?: number }} [options] 过滤选项
 * @returns {{ logs: Array<Record<string, unknown>>, totalLogs: number, filteredLogs: number, returnedLines: number, truncated: boolean }} 过滤结果
 */
export function filterAndRedactRecordLogs(logs, options = {}) {
  const source = Array.isArray(logs) ? logs : [];
  const logLevel = ['error', 'warn', 'all'].includes(options.logLevel) ? options.logLevel : 'all';
  const stageFilter = String(options.stage || '').trim().toLowerCase();
  const tailLines = Math.min(1000, Math.max(1, Number(options.tailLines || 200)));

  const filtered = source.filter((entry) => {
    const level = String(entry?.level || 'info').toLowerCase();
    if (logLevel === 'error' && level !== 'error') return false;
    if (logLevel === 'warn' && !['error', 'warn', 'warning'].includes(level)) return false;
    if (stageFilter && String(entry?.stage || '').trim().toLowerCase() !== stageFilter) return false;
    return true;
  });

  const tail = filtered.slice(-tailLines).map((entry) => redactAgentValue({
    timestamp: String(entry?.timestamp || ''),
    level: String(entry?.level || 'info'),
    stage: String(entry?.stage || ''),
    ...(entry?.source ? { source: String(entry.source) } : {}),
    ...(entry?.code ? { code: String(entry.code) } : {}),
    message: redactAgentText(entry?.message ?? ''),
  }));

  return {
    logs: tail,
    totalLogs: source.length,
    filteredLogs: filtered.length,
    returnedLines: tail.length,
    truncated: filtered.length > tail.length,
  };
}

/**
 * 基于发布记录与日志生成脱敏根因摘要与共享诊断结论。
 * @param {Record<string, unknown>} record 发布记录详情（含 logs）
 * @returns {{ errorSummary: Record<string, unknown>|null, diagnosis: Record<string, unknown>|null }} 诊断数据
 */
export function buildDeployRecordDiagnosis(record) {
  const logs = Array.isArray(record?.logs) ? record.logs : [];
  const rawErrorSummary = record?.errorSummary
    || (record?.status === 'failed' ? summarizeFailedRecordLogs(logs) : null);
  const errorSummary = rawErrorSummary ? redactAgentValue(rawErrorSummary) : null;

  let rawDiagnosis = null;
  if (logs.length > 0 && (record?.status === 'failed' || logs.some((item) => item?.level === 'error'))) {
    try {
      rawDiagnosis = diagnoseBuildFailure(logs, { record });
    } catch {
      rawDiagnosis = null;
    }
  }
  if (!rawDiagnosis) {
    return { errorSummary, diagnosis: null };
  }
  const excerpt = rawDiagnosis.excerpt || rawDiagnosis.detail || '';
  const keyLine = String(excerpt).split('\n').map((line) => line.trim()).find(Boolean) || rawDiagnosis.title || '';
  const diagnosis = redactAgentValue({
    stage: String(rawDiagnosis.stage || ''),
    category: String(rawDiagnosis.category || ''),
    title: String(rawDiagnosis.title || ''),
    ...(rawDiagnosis.violation ? { violation: String(rawDiagnosis.violation) } : {}),
    ...(rawDiagnosis.fileLocation ? { fileLocation: String(rawDiagnosis.fileLocation) } : {}),
    ...(rawDiagnosis.failedCommand ? { failedCommand: String(rawDiagnosis.failedCommand) } : {}),
    ...(rawDiagnosis.failedStep ? { failedStep: String(rawDiagnosis.failedStep) } : {}),
    ...(rawDiagnosis.exitCode !== undefined ? { exitCode: rawDiagnosis.exitCode } : {}),
    ...(rawDiagnosis.lineIndex !== undefined ? { lineIndex: Number(rawDiagnosis.lineIndex) } : {}),
    ...(keyLine ? { keyLine } : {}),
    ...(excerpt ? { excerpt } : {}),
    ...(rawDiagnosis.suggestion ? { suggestion: String(rawDiagnosis.suggestion) } : {}),
    ...(rawDiagnosis.otherErrorCount ? { otherErrorCount: Number(rawDiagnosis.otherErrorCount) } : {}),
  });
  return { errorSummary, diagnosis };
}

/**
 * 构建 yuyan_get_deploy_status 的统一返回结构。
 * @param {{ target: Record<string, unknown>, progress: Record<string, unknown>|null, latestRecord: Record<string, unknown>|null, operation?: Record<string, unknown>|null }} input 输入
 * @returns {Record<string, unknown>} 发布状态快照
 */
export function buildDeployStatusPayload({ target, progress, latestRecord, operation = null }) {
  const running = Boolean(progress?.running);
  const events = Array.isArray(progress?.events) ? progress.events : [];
  let latestStageEvent = null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'stage') {
      latestStageEvent = events[i];
      break;
    }
  }
  const activeTask = running
    ? redactAgentValue({
        running: true,
        taskId: progress?.taskId ?? progress?.operationId ?? null,
        action: String(progress?.action || 'deploy'),
        stage: String(progress?.currentStage || latestStageEvent?.stage || 'running'),
        percent: Number(progress?.percent ?? latestStageEvent?.percent ?? 0),
        message: String(progress?.stageMessage || latestStageEvent?.message || ''),
        detail: String(latestStageEvent?.detail || ''),
        operator: String(progress?.operator || '未知操作人'),
        startedAt: String(progress?.startedAt || ''),
        queued: Boolean(progress?.queued),
        queuePosition: Number(progress?.queuePosition || 0),
        queueReason: String(progress?.queueReason || ''),
        recentLogs: events
          .filter((item) => item?.type === 'log')
          .slice(-10)
          .map((item) => ({
            timestamp: String(item.timestamp || ''),
            level: String(item.level || 'info'),
            stage: String(item.stage || ''),
            message: redactAgentText(item.message || ''),
          })),
      })
    : null;

  const latestSummary = buildRecordSummary(latestRecord);
  const operationSummary = operation
    ? redactAgentValue({
        id: operation.id,
        toolName: operation.toolName,
        status: operation.status,
        progress: operation.progress || null,
        error: operation.error || null,
        updatedAt: operation.updatedAt,
      })
    : null;

  let nextAction = '目标当前空闲，暂无发布记录。';
  if (running) {
    nextAction = `目标当前正在执行 ${activeTask.action}（阶段：${activeTask.stage}，操作人：${activeTask.operator}），请稍后再次查询进度或等待完成。`;
  } else if (operation?.status === 'pending_approval') {
    nextAction = '任务等待雨燕桌面端人工审批，请用户在雨燕中确认后再继续查询。';
  } else if (latestSummary?.status === 'failed') {
    nextAction = `最近一次发布失败（记录 #${latestSummary.recordId}），请调用 yuyan_get_deploy_record 获取失败日志与诊断结论。`;
  } else if (latestSummary?.verifyStatus === 'failed') {
    nextAction = `最近一次发布验证未通过（记录 #${latestSummary.recordId}），请调用 yuyan_get_deploy_record 排查并用 yuyan_list_target_versions 确认可回滚版本。`;
  } else if (latestSummary?.status === 'success') {
    nextAction = `目标当前空闲，最近一次发布成功（记录 #${latestSummary.recordId}，Commit ${(latestSummary.commitSha || '').slice(0, 8) || '-'}）。`;
  }

  return {
    target: buildTargetBrief(target),
    running,
    activeTask,
    latestRecord: latestSummary,
    ...(operationSummary ? { operation: operationSummary } : {}),
    nextAction,
  };
}

/**
 * 构建目标版本与可回滚版本列表。
 * @param {Record<string, unknown>} target 部署目标
 * @param {Array<Record<string, unknown>>} records 原始发布记录列表（按时间倒序）
 * @param {{ limit?: number, backupRecord?: Record<string, unknown>|null }} [options] 选项
 * @returns {Record<string, unknown>} 版本快照
 */
export function buildTargetVersionsPayload(target, records, options = {}) {
  const limit = Math.min(50, Math.max(1, Number(options.limit || 10)));
  const allRecords = Array.isArray(records) ? records : [];
  const successRecords = allRecords.filter((item) => item?.status === 'success');
  const currentRaw = successRecords.find((item) => item.isCurrentVersion) || successRecords[0] || null;
  const currentVersion = buildRecordSummary(currentRaw);

  let rollbackTarget = null;
  let rollbackUnavailableReason = '';
  if (!currentRaw) {
    rollbackUnavailableReason = '当前目标暂无成功发布记录，无法回滚';
  } else if (currentRaw.canRollback) {
    const backupId = Number(currentRaw.backupRecordId || 0);
    const backupRaw = options.backupRecord
      || allRecords.find((item) => Number(item?.id) === backupId)
      || null;
    rollbackTarget = redactAgentValue({
      rollbackRecordId: Number(currentRaw.id),
      restoreToRecordId: Number(backupRaw?.id || backupId || 0),
      commitSha: String(backupRaw?.commitSha || ''),
      commitMessage: String(backupRaw?.commitMessage || ''),
      commitAuthor: String(backupRaw?.commitAuthor || ''),
      branch: String(backupRaw?.branch || ''),
      operator: String(backupRaw?.operator || ''),
      finishedAt: String(backupRaw?.finishedAt || backupRaw?.startedAt || ''),
    });
  } else if (currentRaw.action === 'rollback') {
    rollbackUnavailableReason = '当前线上版本为回滚记录，MCP 不开放撤销回滚操作';
  } else {
    rollbackUnavailableReason = '当前线上版本没有可恢复的备份记录，无法回滚';
  }

  const versions = successRecords.slice(0, limit).map((item) => buildRecordSummary(item));
  return {
    target: buildTargetBrief(target),
    currentVersion,
    canRollback: Boolean(currentRaw?.canRollback),
    rollbackTarget,
    ...(rollbackUnavailableReason ? { rollbackUnavailableReason } : {}),
    versions,
    totalSuccessRecords: successRecords.length,
  };
}

/**
 * 脱敏并裁剪部署环境配置，绝不暴露 Nacos 凭据。
 * @param {Record<string, unknown>} environment 环境对象
 * @returns {Record<string, unknown>} 脱敏环境摘要
 */
export function sanitizeDeployEnvironment(environment) {
  return redactAgentValue({
    id: Number(environment?.id || 0),
    name: String(environment?.name || ''),
    gatewayTargetId: Number(environment?.gatewayTargetId || 0) || null,
    gatewayPublicUrl: String(environment?.gatewayPublicUrl || ''),
    nacosServerAddr: String(environment?.nacosServerAddr || ''),
    nacosConsoleUrl: String(environment?.nacosConsoleUrl || ''),
    nacosNamespace: String(environment?.nacosNamespace || ''),
    nacosGroup: String(environment?.nacosGroup || ''),
    status: String(environment?.status || 'unknown'),
    lastCheckedAt: String(environment?.lastCheckedAt || ''),
    createdAt: String(environment?.createdAt || ''),
    updatedAt: String(environment?.updatedAt || ''),
  });
}

/**
 * 构造雨燕界面部署目标深链。
 * @param {Record<string, unknown>} target 部署目标
 * @returns {string} 界面深链
 */
export function buildCleanupUiDeepLink(target) {
  const params = new URLSearchParams();
  if (target?.targetId || target?.id) params.set('targetId', String(target.targetId || target.id));
  if (target?.projectId) params.set('projectId', String(target.projectId));
  if (target?.projectName) params.set('projectName', String(target.projectName));
  return `#/deploy?${params.toString()}`;
}

/**
 * 评估预检阶段的 #49 清理范围门禁。
 * @param {{ target: Record<string, unknown>, preview?: Record<string, unknown>|null, previewError?: Error|null }} input 输入
 * @returns {Record<string, unknown>} cleanup_gate 检查项
 */
export function evaluateCleanupGateCheck({ target, preview = null, previewError = null }) {
  const uiDeepLink = buildCleanupUiDeepLink(target);
  if (target?.projectType === 'backend') {
    return {
      key: 'cleanup_gate',
      passed: true,
      message: '后端部署目标不适用前端清空替换门禁',
    };
  }
  if (String(target?.uploadStrategy || 'overlayKeepAssets') !== 'cleanReplace') {
    return {
      key: 'cleanup_gate',
      passed: true,
      message: '当前为保留资产覆盖模式，不受共享根清理门禁拦截',
    };
  }
  if (previewError) {
    return {
      key: 'cleanup_gate',
      passed: false,
      code: previewError.code || 'cleanup_preview_failed',
      message: `无法完成服务器清理范围预检（${redactAgentText(previewError.message || '请求失败')}），请先在雨燕界面确认发布一次`,
      details: { uiDeepLink },
    };
  }
  if (preview?.riskLevel === 'block') {
    return {
      key: 'cleanup_gate',
      passed: false,
      code: 'deploy_root_blocked',
      message: `${redactAgentText(preview.riskReason || '部署目录命中高风险阻断规则')}；请先在雨燕界面检查部署目录配置`,
      details: {
        riskLevel: preview.riskLevel,
        riskReason: redactAgentText(preview.riskReason || ''),
        uiDeepLink,
      },
    };
  }
  const currentFingerprint = String(preview?.scopeFingerprint || '');
  const savedFingerprint = String(target?.cleanupConfirmedFingerprint || '')
    || (preview?.matchesConfirmed && currentFingerprint ? currentFingerprint : '');
  const gate = verifyPublishCleanupGate({
    isCleanReplace: true,
    isSharedRoot: Boolean(preview?.isSharedRoot),
    currentFingerprint,
    confirmedFingerprint: '',
    savedFingerprint,
    cleanReplaceConfirmed: false,
    extraCleanupNames: [],
  });
  if (gate.allowed) {
    return {
      key: 'cleanup_gate',
      passed: true,
      message: preview?.isSharedRoot
        ? '共享根目录清理清单指纹未变化，满足 #49 自动放行条件'
        : '独立目录清空替换模式，满足清理门禁条件',
      details: {
        isSharedRoot: Boolean(preview?.isSharedRoot),
        matchesConfirmed: Boolean(preview?.matchesConfirmed),
        scopeFingerprint: currentFingerprint,
      },
    };
  }
  return {
    key: 'cleanup_gate',
    passed: false,
    code: gate.code || 'cleanup_gate_blocked',
    message: `${gate.reason || '清理范围未确认或已发生变化'}。请先在雨燕界面确认发布一次（${uiDeepLink}）`,
    details: redactAgentValue({
      isSharedRoot: Boolean(preview?.isSharedRoot),
      matchesConfirmed: Boolean(preview?.matchesConfirmed),
      scopeFingerprint: currentFingerprint,
      scopeDiff: preview?.scopeDiff || null,
      lastConfirmedAt: preview?.lastConfirmedAt || target?.cleanupConfirmedAt || '',
      uiDeepLink,
    }),
  };
}

/**
 * 解析目标在 GitLab API 中使用的项目标识。
 * @param {Record<string, unknown>} target 部署目标
 * @returns {string} 项目 ID 或命名空间路径
 */
function resolveGitlabProjectRef(target) {
  if (Number(target?.projectId) > 0) return String(Number(target.projectId));
  const projectPath = String(target?.projectPath || '').trim();
  if (projectPath.includes('/')) return projectPath;
  const normalized = normalizeRepositoryUrl(target?.repositoryUrl || '');
  const slashIndex = normalized.indexOf('/');
  return slashIndex >= 0 ? normalized.slice(slashIndex + 1) : projectPath;
}

/**
 * 校验本地工作区 HEAD 是否已推送到 GitLab 远程目标分支。
 * @param {{ target: Record<string, unknown>, branch: string, workspace: Record<string, unknown>, settings: Record<string, unknown>, fetchImpl?: typeof fetch }} input 输入
 * @returns {Promise<{ check: Record<string, unknown>, remoteCommitSha: string, unpushedCount: number|null }>} 检查结果
 */
export async function checkRemoteBranchCommit({ target, branch, workspace, settings, fetchImpl = fetch }) {
  const localCommitSha = String(workspace?.commitSha || '').trim();
  const safeBranch = String(branch || '').trim();
  if (!safeBranch) {
    return {
      check: { key: 'commit_pushed', passed: false, message: '未指定发布分支，无法校验远程分支 HEAD' },
      remoteCommitSha: '',
      unpushedCount: null,
    };
  }
  const gitlabBase = normalizeGitlabHostValue(settings?.gitlabHost || '');
  const projectRef = resolveGitlabProjectRef(target);
  if (!gitlabBase || !projectRef) {
    return {
      check: {
        key: 'commit_pushed',
        passed: false,
        message: '缺少 GitLab 地址或项目标识，无法校验本地提交是否已推送',
        details: { localCommitSha, remoteCommitSha: '', branch: safeBranch },
      },
      remoteCommitSha: '',
      unpushedCount: null,
    };
  }
  if (!isGitlabHostAllowed(gitlabBase, { matchOrigin: true })) {
    return {
      check: {
        key: 'commit_pushed',
        passed: false,
        message: 'GitLab 地址不在服务端允许列表内，无法校验远程分支 HEAD',
        details: { localCommitSha, remoteCommitSha: '', branch: safeBranch },
      },
      remoteCommitSha: '',
      unpushedCount: null,
    };
  }
  const url = `${gitlabBase}/api/v4/projects/${encodeURIComponent(projectRef)}/repository/branches/${encodeURIComponent(safeBranch)}`;
  const timeoutMs = Number(process.env.YUYAN_GITLAB_REQUEST_TIMEOUT_MS || 3000);
  try {
    const response = await fetchImpl(url, {
      headers: {
        Accept: 'application/json',
        ...(settings?.gitlabToken ? { 'PRIVATE-TOKEN': String(settings.gitlabToken) } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 404) {
      return {
        check: {
          key: 'commit_pushed',
          passed: false,
          code: 'remote_branch_not_found',
          message: `远程分支 ${safeBranch} 不存在，中央无法拉取代码，请先推送分支`,
          details: { localCommitSha, remoteCommitSha: '', branch: safeBranch, branchMissing: true },
        },
        remoteCommitSha: '',
        unpushedCount: null,
      };
    }
    if (!response.ok) {
      return {
        check: {
          key: 'commit_pushed',
          passed: false,
          code: 'remote_branch_check_failed',
          message: `查询 GitLab 远程分支 ${safeBranch} 失败（HTTP ${response.status}），请确认代码已推送后重试`,
          details: { localCommitSha, remoteCommitSha: '', branch: safeBranch, status: response.status },
        },
        remoteCommitSha: '',
        unpushedCount: null,
      };
    }
    const body = await response.json().catch(() => null);
    const remoteCommitSha = String(body?.commit?.id || '').trim();
    const remoteCommitTitle = String(body?.commit?.title || '').trim();
    if (!remoteCommitSha) {
      return {
        check: {
          key: 'commit_pushed',
          passed: false,
          code: 'remote_branch_empty',
          message: `未能从 GitLab 读取远程分支 ${safeBranch} 的 HEAD Commit`,
          details: { localCommitSha, remoteCommitSha: '', branch: safeBranch },
        },
        remoteCommitSha: '',
        unpushedCount: null,
      };
    }
    if (localCommitSha && remoteCommitSha.toLowerCase() === localCommitSha.toLowerCase()) {
      return {
        check: {
          key: 'commit_pushed',
          passed: true,
          message: `本地提交 ${localCommitSha.slice(0, 8)} 已推送到远程分支 ${safeBranch}`,
          details: {
            localCommitSha,
            remoteCommitSha,
            remoteCommitTitle: redactAgentText(remoteCommitTitle),
            branch: safeBranch,
            unpushedCount: 0,
          },
        },
        remoteCommitSha,
        unpushedCount: 0,
      };
    }
    const unpushedCount = await countUnpushedCommits(workspace?.workspacePath, remoteCommitSha, safeBranch);
    const shortRemote = remoteCommitSha.slice(0, 8);
    const shortLocal = localCommitSha.slice(0, 8) || '未知';
    const message = Number.isInteger(unpushedCount) && unpushedCount > 0
      ? `本地有 ${unpushedCount} 个提交未推送，中央将按远程 HEAD（${shortRemote}）构建；请先 git push，或在用户确认仍按远程 HEAD 发布后传入 expectedCommitSha=${remoteCommitSha}`
      : `本地提交（${shortLocal}）与远程分支 ${safeBranch} HEAD（${shortRemote}）不一致，中央将按远程 HEAD（${shortRemote}）构建；请同步分支，或在用户确认仍按远程 HEAD 发布后传入 expectedCommitSha=${remoteCommitSha}`;
    return {
      check: {
        key: 'commit_pushed',
        passed: false,
        code: 'unpushed_commits',
        severity: 'warning',
        message,
        details: {
          localCommitSha,
          remoteCommitSha,
          remoteCommitTitle: redactAgentText(remoteCommitTitle),
          branch: safeBranch,
          unpushedCount,
          recommendedExpectedCommitSha: remoteCommitSha,
        },
      },
      remoteCommitSha,
      unpushedCount,
    };
  } catch (error) {
    return {
      check: {
        key: 'commit_pushed',
        passed: false,
        code: 'remote_branch_check_failed',
        message: `无法连接 GitLab 校验远程分支 ${safeBranch}（${redactAgentText(error?.message || '网络异常')}），请确认代码已推送后重试`,
        details: { localCommitSha, remoteCommitSha: '', branch: safeBranch },
      },
      remoteCommitSha: '',
      unpushedCount: null,
    };
  }
}
