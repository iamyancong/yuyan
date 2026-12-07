/**
 * 部署目标编辑弹窗秒开预填充与缓存/运行态去重策略（纯函数，可直接供 node --test 单测）。
 */

import type { DeployProgressSnapshot, DeployTarget } from '@/api/deploy';
import type { GitLabBranch, GitLabProject } from '@/api/gitlab';

/** 默认服务器列表缓存新鲜度（毫秒）：命中期间打开弹窗直接复用内存列表，免去阻断式 /servers 请求 */
export const SERVER_LIST_FRESH_TTL_MS = 60_000;

/**
 * 判断服务器列表缓存是否仍处于新鲜窗口。
 * @param serverCount 当前已缓存服务器数量
 * @param loadedAt 最近一次成功加载时间戳（毫秒）
 * @param now 当前时间戳（毫秒）
 * @param ttlMs 新鲜窗口时长（毫秒）
 * @returns 是否新鲜可用
 */
export function isServerListFresh(
  serverCount: number,
  loadedAt: number,
  now = Date.now(),
  ttlMs = SERVER_LIST_FRESH_TTL_MS
): boolean {
  return serverCount > 0 && loadedAt > 0 && now - loadedAt < ttlMs;
}

/**
 * 从已有部署目标构造轻量 GitLabProject 种子对象。
 * @description 编辑弹窗点击瞬间立即向项目下拉框注入当前项，实现 0ms 回显项目名称而非数字 ID，
 * 彻底解除对远程 GitLab /projects 列表或 /projects/:id 详情接口的打开阻断。
 * @param target 部署目标
 * @returns 轻量项目对象，缺少有效 projectId 时返回 null
 */
export function buildSeedProjectFromTarget(
  target: Pick<
    DeployTarget,
    'projectId' | 'projectName' | 'projectDescription' | 'projectPath' | 'repositoryUrl' | 'defaultBranch' | 'projectSource'
  > | null | undefined
): GitLabProject | null {
  const projectId = Number(target?.projectId || 0);
  if (!projectId) return null;
  const projectPath = String(target?.projectPath || '').trim();
  const projectName = String(target?.projectName || '').trim() || projectPath.split('/').pop() || `项目 #${projectId}`;
  const pathLeaf = projectPath.split('/').pop() || projectName;
  const topics = target?.projectSource === 'ops' ? ['yuyan-ops'] : [];
  return {
    id: projectId,
    name: projectName,
    name_with_namespace: projectPath || projectName,
    path: pathLeaf,
    path_with_namespace: projectPath || projectName,
    description: String(target?.projectDescription || '').trim(),
    http_url_to_repo: String(target?.repositoryUrl || '').trim(),
    default_branch: String(target?.defaultBranch || 'dev').trim() || 'dev',
    tag_list: topics,
    topics,
  } as GitLabProject;
}

/**
 * 从已保存的分支名构造轻量 GitLabBranch 种子对象，确保分支下拉框 0ms 即时回显。
 * @param branchName 已保存的分支名称
 * @returns 轻量分支对象，空串返回 null
 */
export function buildSeedBranchFromTarget(branchName?: string | null): GitLabBranch | null {
  const name = String(branchName || '').trim();
  if (!name) return null;
  return {
    name,
    default: false,
  } as GitLabBranch;
}

/**
 * 提取单条运行态快照用于视图展示的关键签名。
 * @param snapshot 运行态快照
 * @returns 轻量比较签名
 */
function buildRuntimeSnapshotSignature(snapshot?: DeployProgressSnapshot | null): string {
  if (!snapshot) return '';
  const events = Array.isArray(snapshot.events) ? snapshot.events : [];
  let latestStageKey = '';
  let latestStagePercent = -1;
  let latestStageMessage = '';
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i];
    if (evt?.type === 'stage') {
      latestStageKey = String(evt.stage || '');
      latestStagePercent = Number(evt.percent ?? -1);
      latestStageMessage = String(evt.message || '');
      break;
    }
  }
  return [
    snapshot.running ? '1' : '0',
    snapshot.taskId ?? '',
    snapshot.action || '',
    snapshot.operator || '',
    snapshot.startedAt || '',
    snapshot.currentStage || '',
    snapshot.queued ? '1' : '0',
    snapshot.queuePosition ?? 0,
    snapshot.queueReason || '',
    snapshot.runningCount ?? 0,
    snapshot.maxConcurrent ?? 0,
    latestStageKey,
    latestStagePercent,
    latestStageMessage,
  ].join('|');
}

/** 判断是否允许接收表单视图回流值变更的上下文 */
export interface TargetFormEchoGuardContext {
  /** 弹窗当前是否打开 */
  modalOpen: boolean;
  /** 表单是否正处于开窗初始化或目标切换填充期 */
  initializing: boolean;
  /** 程序化同步 Formily（setValues / setFieldState display 切换）的重入抑制深度 */
  suppressDepth: number;
}

/**
 * 判断是否应接收来自 Formily onFormValuesChange / 子控件的表单值回流。
 * @description 弹窗预热挂载（modalOpen=false）、开窗初始化（initializing=true）或程序化切换字段 display='none'
 * （suppressDepth>0）期间，Formily 会同步触发 onFormValuesChange 并回抛尚未覆写的旧默认值；
 * 此时必须丢弃回流，防止将刚 populate 的目标编辑数据反向覆盖回默认值。
 * @param context 回流门禁上下文
 * @returns 是否允许回写到外层 reactive targetForm
 */
export function shouldAcceptTargetFormEcho(context: TargetFormEchoGuardContext): boolean {
  return Boolean(context.modalOpen && !context.initializing && context.suppressDepth <= 0);
}

/**
 * 浅比较两份运行态快照字典在 UI 展示语义上是否完全一致。
 * @description 空字典 `{}` 与 `{}` 比较返回 true，避免 SSE / 轮询空闲刷新引发整表 N 行无效重算。
 * @param prev 上一次运行态字典
 * @param next 新运行态字典
 * @returns 是否等价（true 时无需触发响应式赋值）
 */
export function areRuntimeSnapshotsEqual(
  prev: Record<number, DeployProgressSnapshot>,
  next: Record<number, DeployProgressSnapshot>
): boolean {
  if (prev === next) return true;
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  if (prevKeys.length !== nextKeys.length) return false;
  if (prevKeys.length === 0) return true;
  for (const key of prevKeys) {
    if (!Object.prototype.hasOwnProperty.call(next, key)) return false;
    const prevItem = prev[Number(key)];
    const nextItem = next[Number(key)];
    if (prevItem === nextItem) continue;
    if (buildRuntimeSnapshotSignature(prevItem) !== buildRuntimeSnapshotSignature(nextItem)) {
      return false;
    }
  }
  return true;
}
