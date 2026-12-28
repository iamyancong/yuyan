import type {
  DeployRootOccupancy,
  DeployRootOption,
  DeployRootOptionsResult,
  DeployRootTargetLayout,
} from '../../../api/deploy';
import { normalizeApplicationKind, type ApplicationKind } from './applicationKindPolicy.ts';
import type { DeployApplicationDetection } from './deployRootProjectDetector';

/** AutoComplete 部署根目录候选。 */
export interface DeployRootSelectOption {
  value: string;
  label: string;
  section: '智能推荐' | '智能推荐 · 共享目录' | '共享目录' | '服务器应用' | '已占用' | '目录冲突';
  description: string;
  disabled: boolean;
  recommended: boolean;
  /** 兼容 DeployRootField 的 OccupiedCandidateItem 索引签名。 */
  [key: string]: unknown;
}

/** 当前表单待保存前端目标的上下文信息，用于判断嵌套关系。 */
export interface CurrentDeployTargetContext {
  applicationKind?: ApplicationKind;
  projectName?: string;
  projectDescription?: string;
}

/** 单个候选路径与同物理机已有目标的布局评估结果。 */
export interface DeployRootPathLayoutAssessment {
  status: 'available' | 'allowed_nested' | 'occupied' | 'conflict';
  disabled: boolean;
  section: '' | '已占用' | '目录冲突';
  description: string;
  hasAllowedChildren: boolean;
  hasAllowedAncestors: boolean;
}

/** 自动写入推荐值的判断上下文。 */
export interface DeployRootWritePolicyContext {
  responseSequence: number;
  activeSequence: number;
  autoManaged: boolean;
  preserveInitialEditValue: boolean;
  recommendation: string;
  recommendationDisabled: boolean;
}

/**
 * 规范化服务器部署绝对路径。
 * @param value 原始路径
 * @returns 去除末尾斜杠的路径
 */
export function normalizeDeployRoot(value?: string): string {
  const normalized = String(value || '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (normalized === '/') return '/';
  return normalized.replace(/\/$/, '');
}

/**
 * 判断当前前端表单目标是否为主应用（与后端 isMainDeployTarget 规则保持一致）。
 * 优先级：已解析的仓库识别结果 > 表单已有的 applicationKind > 名称/描述包含「主应用」（不区分大小写）。
 * @param detection 仓库识别结果
 * @param currentTarget 当前表单目标上下文
 * @returns 是否为主应用
 */
export function isCurrentDeployTargetMain(
  detection: DeployApplicationDetection | null,
  currentTarget?: CurrentDeployTargetContext | null
): boolean {
  const detectedKind = detection?.status === 'resolved'
    ? normalizeApplicationKind(detection.kind)
    : '';
  const effectiveKind = detectedKind || normalizeApplicationKind(currentTarget?.applicationKind);
  if (effectiveKind === 'main') return true;
  if (effectiveKind === 'micro') return false;
  const text = `${currentTarget?.projectName || ''} ${currentTarget?.projectDescription || ''}`.toLowerCase();
  return text.includes('主应用');
}

/**
 * 根据应用识别结果生成部署路径。
 * @param configuredRoot 服务器配置根目录
 * @param detection 项目识别结果
 * @returns 推荐路径
 */
export function createRecommendedDeployRoot(configuredRoot: string, detection: DeployApplicationDetection | null): string {
  const root = normalizeDeployRoot(configuredRoot);
  if (!root || detection?.status !== 'resolved') return '';
  if (detection.kind === 'main') return root;
  return detection.appName ? `${root}/${detection.appName}` : '';
}

/**
 * 比较两个规范化 POSIX 绝对路径之间的词法关系。
 */
function classifyPathRelation(
  targetPath: string,
  otherPath: string
): 'disjoint' | 'same' | 'target_ancestor' | 'other_ancestor' {
  if (!targetPath || !otherPath) return 'disjoint';
  if (targetPath === otherPath) return 'same';
  if (targetPath === '/' || otherPath.startsWith(`${targetPath}/`)) return 'target_ancestor';
  if (otherPath === '/' || targetPath.startsWith(`${otherPath}/`)) return 'other_ancestor';
  return 'disjoint';
}

/**
 * 格式化同路径前端占用说明（跨工作区时隐藏项目名称）。
 */
function formatSamePathOccupancy(
  entries: Array<{ sameWorkspace: boolean; projectName?: string; branch?: string; envName?: string }>
): string {
  const sameWorkspaceLabels = entries
    .filter((item) => item.sameWorkspace)
    .map((item) => [item.projectName, item.branch, item.envName].filter(Boolean).join(' · '))
    .filter(Boolean);
  const hasCrossWorkspace = entries.some((item) => !item.sameWorkspace);
  if (sameWorkspaceLabels.length && hasCrossWorkspace) {
    return `已由 ${sameWorkspaceLabels.join('；')} 及其他工作区目标 使用`;
  }
  if (sameWorkspaceLabels.length) {
    return `已由 ${sameWorkspaceLabels.join('；')} 使用`;
  }
  return '已被同服务器其他工作区的部署目标占用';
}

/**
 * 格式化目录占用信息（兼容仅返回 occupiedBy 的旧接口数据）。
 * @param item 服务器目录候选
 * @returns 占用摘要
 */
function formatOccupancy(item: DeployRootOption): string {
  const entries = (item.occupiedBy || []).map((target: DeployRootOccupancy) => ({
    sameWorkspace: !target.crossWorkspace,
    projectName: target.projectName,
    branch: target.branch,
    envName: target.envName,
  }));
  return formatSamePathOccupancy(entries);
}

/**
 * 评估候选部署目录与同物理服务器已有目标的占用与嵌套关系。
 * 规则与服务端保存校验一致：
 * - 同路径：一律禁用（前端标「已占用」，后端标「目录冲突」）；
 * - 与后端目标嵌套：一律禁用（标「目录冲突」）；
 * - 前端嵌套：当且仅当祖先一方为主应用时允许（不禁用，给出嵌套说明），否则禁用（标「目录冲突」）；
 * - 跨工作区目标绝不泄露对方项目名称。
 *
 * @param candidatePath 候选绝对路径
 * @param existingTargets 同物理机已有目标布局列表
 * @param currentIsMain 当前前端表单目标是否为主应用
 * @param fallbackItem 对应的服务器扫描项（用于兼容未提供 existingTargets 的场景）
 * @returns 布局评估结果
 */
export function assessDeployRootPathLayout(
  candidatePath: string,
  existingTargets: DeployRootTargetLayout[] | undefined,
  currentIsMain: boolean,
  fallbackItem?: DeployRootOption
): DeployRootPathLayoutAssessment {
  const normCandidate = normalizeDeployRoot(candidatePath);
  const backendConflicts: Array<{ relation: 'same' | 'target_ancestor' | 'other_ancestor'; target: DeployRootTargetLayout }> = [];
  const samePathFrontends: DeployRootTargetLayout[] = [];
  const rejectedNested: Array<{ relation: 'target_ancestor' | 'other_ancestor'; target: DeployRootTargetLayout }> = [];
  const allowedChildren: DeployRootTargetLayout[] = [];
  const allowedAncestors: DeployRootTargetLayout[] = [];

  if (Array.isArray(existingTargets)) {
    for (const other of existingTargets) {
      const normOther = normalizeDeployRoot(other.path);
      const relation = classifyPathRelation(normCandidate, normOther);
      if (relation === 'disjoint') continue;
      if (other.projectType === 'backend') {
        backendConflicts.push({ relation, target: other });
        continue;
      }
      if (relation === 'same') {
        samePathFrontends.push(other);
        continue;
      }
      if (relation === 'target_ancestor') {
        if (currentIsMain) {
          allowedChildren.push(other);
        } else {
          rejectedNested.push({ relation, target: other });
        }
        continue;
      }
      if (other.isMain) {
        allowedAncestors.push(other);
      } else {
        rejectedNested.push({ relation, target: other });
      }
    }
  }

  // 1. 优先报告后端冲突（同路径优先于嵌套）
  if (backendConflicts.length > 0) {
    backendConflicts.sort((a, b) => (a.relation === 'same' ? 0 : 1) - (b.relation === 'same' ? 0 : 1));
    const first = backendConflicts[0];
    const name = first.target.sameWorkspace ? String(first.target.projectName || '').trim() : '';
    const isSame = first.relation === 'same';
    const description = first.target.sameWorkspace && name
      ? (isSame ? `与后端目标「${name}」目录冲突，不可使用` : `与后端目标「${name}」目录重叠，保存将被拒绝`)
      : (isSame ? '与同服务器其他工作区的后端目标目录冲突，不可使用' : '与同服务器其他工作区的后端目标目录重叠，保存将被拒绝');
    return {
      status: 'conflict',
      disabled: true,
      section: '目录冲突',
      description,
      hasAllowedChildren: false,
      hasAllowedAncestors: false,
    };
  }

  // 2. 前端同路径占用（优先使用 existingTargets，无则回退 fallbackItem.occupied）
  if (samePathFrontends.length > 0) {
    return {
      status: 'occupied',
      disabled: true,
      section: '已占用',
      description: formatSamePathOccupancy(samePathFrontends),
      hasAllowedChildren: false,
      hasAllowedAncestors: false,
    };
  }
  if (!Array.isArray(existingTargets) && fallbackItem?.occupied) {
    return {
      status: 'occupied',
      disabled: true,
      section: '已占用',
      description: formatOccupancy(fallbackItem),
      hasAllowedChildren: false,
      hasAllowedAncestors: false,
    };
  }

  // 3. 被拒绝的前端嵌套（任一对祖先不是主应用）
  if (rejectedNested.length > 0) {
    const first = rejectedNested[0];
    const name = first.target.sameWorkspace ? String(first.target.projectName || '').trim() : '';
    let description = '';
    if (first.relation === 'other_ancestor') {
      description = first.target.sameWorkspace && name
        ? `位于非主应用「${name}」目录下，保存将被拒绝`
        : '位于同服务器其他工作区的非主应用目录下，保存将被拒绝';
    } else {
      description = first.target.sameWorkspace && name
        ? `目录内已有目标「${name}」，非主应用不可嵌套，保存将被拒绝`
        : '目录内已有同服务器其他工作区的部署目标，非主应用不可嵌套，保存将被拒绝';
    }
    return {
      status: 'conflict',
      disabled: true,
      section: '目录冲突',
      description,
      hasAllowedChildren: false,
      hasAllowedAncestors: false,
    };
  }

  // 4. 允许的嵌套（所有嵌套对的祖先都是主应用）
  if (allowedAncestors.length > 0 || allowedChildren.length > 0) {
    const notes: string[] = [];
    if (allowedAncestors.length > 0) {
      notes.push('位于主应用目录下');
    }
    if (allowedChildren.length > 0) {
      notes.push(allowedChildren.length > 1 ? `包含子应用（已有 ${allowedChildren.length} 个）` : '包含子应用');
    }
    return {
      status: 'allowed_nested',
      disabled: false,
      section: '',
      description: notes.join(' · '),
      hasAllowedChildren: allowedChildren.length > 0,
      hasAllowedAncestors: allowedAncestors.length > 0,
    };
  }

  return {
    status: 'available',
    disabled: false,
    section: '',
    description: '',
    hasAllowedChildren: false,
    hasAllowedAncestors: false,
  };
}

/**
 * 合并智能推荐与服务器真实应用目录。
 * @param serverResult 服务器目录响应
 * @param recommendedRoot 推荐路径
 * @param detection 项目识别结果
 * @param currentTarget 当前表单目标上下文（用于判定是否主应用及嵌套规则）
 * @returns AutoComplete 候选
 */
export function createDeployRootSelectOptions(
  serverResult: DeployRootOptionsResult | null,
  recommendedRoot: string,
  detection: DeployApplicationDetection | null,
  currentTarget?: CurrentDeployTargetContext | null
): DeployRootSelectOption[] {
  if (!serverResult) return [];
  const options: DeployRootSelectOption[] = [];
  const currentIsMain = isCurrentDeployTargetMain(detection, currentTarget);
  const existingTargets = serverResult.existingTargets;
  const recommendedItem = serverResult.items.find((item) => item.path === recommendedRoot);

  if (recommendedRoot) {
    const assessment = assessDeployRootPathLayout(recommendedRoot, existingTargets, currentIsMain, recommendedItem);
    const roleLabel = detection?.kind === 'main' ? '主应用根目录' : `微应用 ${detection?.appName || ''}`;
    const existsLabel = recommendedItem?.exists
      ? '服务器已存在'
      : recommendedItem
        ? '按已配置路径使用'
        : '发布时创建';

    if (assessment.disabled) {
      options.push({
        value: recommendedRoot,
        label: recommendedRoot,
        section: assessment.section || '已占用',
        description: assessment.description,
        disabled: true,
        recommended: true,
      });
    } else if (assessment.status === 'allowed_nested') {
      options.push({
        value: recommendedRoot,
        label: recommendedRoot,
        section: '智能推荐 · 共享目录',
        description: `${roleLabel} · ${assessment.description} · ${existsLabel}`,
        disabled: false,
        recommended: true,
      });
    } else {
      options.push({
        value: recommendedRoot,
        label: recommendedRoot,
        section: '智能推荐',
        description: `${roleLabel} · ${existsLabel}`,
        disabled: false,
        recommended: true,
      });
    }
  }

  serverResult.items.forEach((item) => {
    if (item.path === recommendedRoot) return;
    const assessment = assessDeployRootPathLayout(item.path, existingTargets, currentIsMain, item);
    if (assessment.disabled) {
      options.push({
        value: item.path,
        label: item.path,
        section: assessment.section || '已占用',
        description: assessment.description,
        disabled: true,
        recommended: false,
      });
      return;
    }
    const baseDescription = item.kind === 'root'
      ? item.exists
        ? `${item.hasIndexHtml ? '检测到主应用 index.html' : '服务器配置根目录'}`
        : '配置根目录暂不可读取，可继续手动使用'
      : item.exists
        ? `${item.name} · 已检测到 index.html`
        : `${item.name} · 当前目标已配置，服务器目录不存在`;
    if (assessment.status === 'allowed_nested') {
      options.push({
        value: item.path,
        label: item.path,
        section: '共享目录',
        description: `${baseDescription} · ${assessment.description}`,
        disabled: false,
        recommended: false,
      });
      return;
    }
    options.push({
      value: item.path,
      label: item.path,
      section: '服务器应用',
      description: baseDescription,
      disabled: false,
      recommended: false,
    });
  });
  return options;
}

/**
 * 判断异步识别结果是否仍属于当前表单签名。
 * @param responseSequence 响应序号
 * @param activeSequence 当前最新请求序号
 * @returns 是否允许提交响应
 */
export function isCurrentDeployRootRefresh(responseSequence: number, activeSequence: number): boolean {
  return responseSequence === activeSequence;
}

/**
 * 判断推荐路径是否可以自动写入表单。
 * @param context 自动写入上下文
 * @returns 是否写入
 */
export function shouldWriteDeployRootRecommendation(context: DeployRootWritePolicyContext): boolean {
  return isCurrentDeployRootRefresh(context.responseSequence, context.activeSequence)
    && context.autoManaged
    && !context.preserveInitialEditValue
    && Boolean(context.recommendation)
    && !context.recommendationDisabled;
}
