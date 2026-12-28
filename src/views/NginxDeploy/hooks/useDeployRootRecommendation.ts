import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { getDeployRootOptions, type DeployRootOptionsResult } from '@/api/deploy';
import { getFileContentIfExists, listRepositoryDirectory } from '@/api/gitlab';
import { createTreeAwareRepositoryReader } from './repositoryTreeReader';
import { detectDeployApplication, type DeployApplicationDetection } from './deployRootProjectDetector';
import {
  assessDeployRootPathLayout,
  createDeployRootSelectOptions,
  createRecommendedDeployRoot,
  isCurrentDeployRootRefresh,
  isCurrentDeployTargetMain,
  normalizeDeployRoot,
  shouldWriteDeployRootRecommendation,
  type DeployRootSelectOption,
} from './deployRootRecommendationPolicy';

export type { DeployRootSelectOption } from './deployRootRecommendationPolicy';

/** 部署根目录推荐器输入。 */
export interface DeployRootRecommendationProps {
  /** 所属弹窗是否处于打开状态（弹窗保活关闭期间暂停一切识别与远端扫描请求） */
  active?: boolean;
  modelValue?: string;
  projectType?: 'frontend' | 'backend';
  projectId?: number;
  projectName?: string;
  projectDescription?: string;
  applicationKind?: 'main' | 'micro' | '';
  defaultBranch?: string;
  serverId?: number;
  nginxInstanceId?: number;
  buildCommand?: string;
  artifactDir?: string;
  targetId?: number | null;
}

/** 模块级仓库识别缓存时长（5 分钟）与服务器目录候选缓存时长（60 秒），跨弹窗开关复用，消除重复 GitLab/SSH 瀑布 */
const DETECTION_CACHE_TTL_MS = 5 * 60_000;
const SERVER_OPTIONS_CACHE_TTL_MS = 60_000;

interface TimedCacheEntry<T> {
  promise: Promise<T>;
  expiresAt: number;
}

const sharedDetectionCache = new Map<string, TimedCacheEntry<DeployApplicationDetection>>();
const sharedServerOptionsCache = new Map<string, TimedCacheEntry<DeployRootOptionsResult>>();

/** 失效服务器目录候选前端缓存（保存/删除部署目标或变更服务器配置后调用） */
export function invalidateDeployRootServerOptionsCache(serverId?: number): void {
  if (!serverId) {
    sharedServerOptionsCache.clear();
    return;
  }
  const prefix = `${Number(serverId)}|`;
  for (const key of sharedServerOptionsCache.keys()) {
    if (key.startsWith(prefix)) sharedServerOptionsCache.delete(key);
  }
}

/** 清空部署根目录推荐模块级缓存（登出或切换账号/团队时调用） */
export function clearDeployRootRecommendationCache(): void {
  sharedDetectionCache.clear();
  sharedServerOptionsCache.clear();
}

/** 部署根目录推荐器事件。 */
export interface DeployRootRecommendationEmit {
  (event: 'update:modelValue', value: string): void;
  (event: 'detectedKind', value: 'main' | 'micro' | ''): void;
}

/** 从未知异常中提取适合表单展示的短消息。 */
function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return '请求失败';
}

/**
 * 管理部署根目录的仓库识别、服务器候选与手动输入保护。
 * @param props 响应式组件属性
 * @param emit 双向绑定事件
 * @returns 部署根目录交互状态
 */
export function useDeployRootRecommendation(
  props: Readonly<DeployRootRecommendationProps>,
  emit: DeployRootRecommendationEmit
) {
  const loading = ref(false);
  const hint = ref('请选择项目、分支和服务器以智能识别部署目录');
  const lastServerResult = ref<DeployRootOptionsResult | null>(null);
  const lastDetection = ref<DeployApplicationDetection | null>(null);
  const recommendation = ref('');
  const autoManaged = ref(true);
  const options = computed<DeployRootSelectOption[]>(() =>
    createDeployRootSelectOptions(
      lastServerResult.value,
      recommendation.value,
      lastDetection.value,
      {
        applicationKind: props.applicationKind,
        projectName: props.projectName,
        projectDescription: props.projectDescription,
      }
    )
  );
  const canApplyRecommendation = computed(() => {
    const option = options.value.find((item) => item.value === recommendation.value);
    return Boolean(recommendation.value && !option?.disabled);
  });
  const displayedHint = computed(() => {
    const currentPath = normalizeDeployRoot(props.modelValue);
    const occupiedOption = options.value.find((item) => item.disabled && normalizeDeployRoot(item.value) === currentPath);
    if (occupiedOption) return `${currentPath} ${occupiedOption.description}，请选择其他目录`;
    if (currentPath && lastServerResult.value?.existingTargets?.length) {
      const currentIsMain = isCurrentDeployTargetMain(lastDetection.value, {
        applicationKind: props.applicationKind,
        projectName: props.projectName,
        projectDescription: props.projectDescription,
      });
      const assessment = assessDeployRootPathLayout(currentPath, lastServerResult.value.existingTargets, currentIsMain);
      if (assessment.disabled) return `${currentPath} ${assessment.description}，请选择其他目录`;
    }
    return hint.value;
  });
  let refreshSequence = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let completedInitialRefresh = false;
  let lastRefreshSignature = '';
  let focusBaseline = '';
  let filterActive = false;

  /** 构建仓库识别缓存键 */
  const buildDetectionCacheKey = () => [
    Number(props.projectId || 0),
    String(props.defaultBranch || ''),
    String(props.buildCommand || ''),
    props.artifactDir || '',
    props.projectName || '',
    props.projectDescription || '',
  ].join('|');

  /** 构建服务器目录候选缓存键 */
  const buildServerCacheKey = () => [
    Number(props.serverId || 0),
    Number(props.nginxInstanceId || 0) || 0,
    Number(props.targetId || 0) || 0,
  ].join('|');

  /** 判断当前参数是否全部命中模块级有效缓存 */
  const hasFreshCaches = () => {
    const now = Date.now();
    const det = sharedDetectionCache.get(buildDetectionCacheKey());
    const srv = sharedServerOptionsCache.get(buildServerCacheKey());
    return Boolean(det && det.expiresAt > now && srv && srv.expiresAt > now);
  };

  /** 获取带模块级 TTL 缓存的项目识别结果。 */
  const loadDetection = () => {
    const projectId = Number(props.projectId || 0);
    const defaultBranch = String(props.defaultBranch || '');
    const buildCommand = String(props.buildCommand || '');
    const artifactDir = props.artifactDir;
    const projectName = props.projectName;
    const projectDescription = props.projectDescription;
    const cacheKey = buildDetectionCacheKey();
    const cached = sharedDetectionCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.promise;
    const reader = createTreeAwareRepositoryReader({
      listDirectory: (dir) => listRepositoryDirectory(projectId, dir, defaultBranch),
      readFile: async (filePath) => {
        const result = await getFileContentIfExists(projectId, filePath, defaultBranch);
        return result?.content ?? null;
      },
    });
    const request = detectDeployApplication({
      buildCommand,
      artifactDir,
      projectName,
      projectDescription,
      readFile: reader,
    }).catch((error) => {
      sharedDetectionCache.delete(cacheKey);
      throw error;
    });
    sharedDetectionCache.set(cacheKey, {
      promise: request,
      expiresAt: Date.now() + DETECTION_CACHE_TTL_MS,
    });
    return request;
  };

  /** 获取带模块级 TTL 缓存的服务器目录结果。 */
  const loadServerOptions = () => {
    const serverId = Number(props.serverId || 0);
    const nginxInstanceId = Number(props.nginxInstanceId || 0) || undefined;
    const excludeTargetId = Number(props.targetId || 0) || undefined;
    const cacheKey = buildServerCacheKey();
    const cached = sharedServerOptionsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.promise;
    const request = getDeployRootOptions(serverId, {
      nginxInstanceId,
      excludeTargetId,
    }).then((result) => {
      // 存在扫描警告时缩短缓存时间至 5 秒，避免失败态长期粘滞
      if (result?.scanWarning) {
        sharedServerOptionsCache.set(cacheKey, {
          promise: Promise.resolve(result),
          expiresAt: Date.now() + 5_000,
        });
      }
      return result;
    }).catch((error) => {
      sharedServerOptionsCache.delete(cacheKey);
      throw error;
    });
    sharedServerOptionsCache.set(cacheKey, {
      promise: request,
      expiresAt: Date.now() + SERVER_OPTIONS_CACHE_TTL_MS,
    });
    return request;
  };

  /** 将可用且未占用的推荐值写回 Formily。 */
  const applyRecommendation = () => {
    const value = recommendation.value;
    const option = options.value.find((item) => item.value === value);
    if (!value || option?.disabled) return;
    autoManaged.value = true;
    emit('update:modelValue', value);
  };

  /** 刷新仓库识别与服务器应用目录。 */
  const refresh = async () => {
    const sequence = ++refreshSequence;
    if (props.projectType !== 'frontend') {
      loading.value = false;
      lastServerResult.value = null;
      lastDetection.value = null;
      recommendation.value = '';
      hint.value = '';
      emit('detectedKind', '');
      return;
    }
    if (!props.projectId || !props.defaultBranch || !props.serverId) {
      loading.value = false;
      lastServerResult.value = null;
      lastDetection.value = null;
      recommendation.value = '';
      hint.value = '请选择项目、分支和服务器以智能识别部署目录';
      emit('detectedKind', '');
      return;
    }

    loading.value = true;
    hint.value = '正在读取分支配置和服务器应用目录...';
    const [detectionResult, serverResult] = await Promise.allSettled([loadDetection(), loadServerOptions()]);
    if (!isCurrentDeployRootRefresh(sequence, refreshSequence)) return;
    loading.value = false;
    const detection = detectionResult.status === 'fulfilled' ? detectionResult.value : null;
    const server = serverResult.status === 'fulfilled' ? serverResult.value : null;

    if (detection?.status === 'resolved' && (detection.kind === 'main' || detection.kind === 'micro')) {
      emit('detectedKind', detection.kind);
    } else {
      emit('detectedKind', '');
    }

    const nextRecommendation = createRecommendedDeployRoot(server?.configuredRoot || '', detection);
    lastServerResult.value = server;
    lastDetection.value = detection;
    recommendation.value = nextRecommendation;
    const recommendedOption = options.value.find((item) => item.value === nextRecommendation);

    if (detectionResult.status === 'rejected' && serverResult.status === 'rejected') {
      hint.value = `项目配置读取失败：${getErrorMessage(detectionResult.reason)}；服务器目录读取失败：${getErrorMessage(serverResult.reason)}，可直接输入绝对路径`;
    } else if (detectionResult.status === 'rejected') {
      hint.value = `项目分支配置读取失败：${getErrorMessage(detectionResult.reason)}，可从服务器应用中选择或直接输入`;
    } else if (serverResult.status === 'rejected') {
      hint.value = `服务器目录读取失败：${getErrorMessage(serverResult.reason)}，可直接输入绝对路径`;
    } else if (server?.scanWarning) {
      hint.value = `服务器目录暂不可读取：${server.scanWarning}；已保留配置根目录，可继续手动输入和保存`;
    } else if (detection?.status === 'unresolved') {
      hint.value = `${detection.reason}，请从服务器应用中选择或直接输入`;
    } else if (recommendedOption?.disabled) {
      hint.value = `${nextRecommendation} ${recommendedOption.description || '已被其他部署目标占用'}，请选择其他目录`;
    } else if (nextRecommendation) {
      hint.value = `${detection?.reason || '已识别项目目录'}${server?.truncated ? '；服务器目录较多，仅显示前 200 项' : ''}`;
    } else {
      hint.value = '未生成安全的推荐目录，请直接输入绝对路径';
    }

    const preserveInitialEditValue = Boolean(props.targetId && !completedInitialRefresh);
    completedInitialRefresh = true;
    if (shouldWriteDeployRootRecommendation({
      responseSequence: sequence,
      activeSequence: refreshSequence,
      autoManaged: autoManaged.value,
      preserveInitialEditValue,
      recommendation: nextRecommendation,
      recommendationDisabled: Boolean(recommendedOption?.disabled),
    })) {
      emit('update:modelValue', nextRecommendation);
    }
  };

  /** 延迟刷新，避免编辑构建命令时逐键发起请求，同时避免在弹窗初次挂载时争抢关键渲染帧。 */
  const scheduleRefresh = () => {
    if (props.active === false) {
      refreshSequence += 1;
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      loading.value = false;
      return;
    }

    const nextSignature = [
      props.projectType || '',
      Number(props.projectId || 0),
      String(props.defaultBranch || ''),
      Number(props.serverId || 0),
      Number(props.nginxInstanceId || 0),
      String(props.buildCommand || ''),
      String(props.artifactDir || ''),
      String(props.projectName || ''),
      String(props.projectDescription || ''),
      Number(props.targetId || 0),
    ].join('|');
    if (nextSignature === lastRefreshSignature) return;
    lastRefreshSignature = nextSignature;

    /** 依赖一变化就让在途响应失效，不能等待防抖结束后再递增代次。 */
    refreshSequence += 1;
    emit('detectedKind', '');
    if (refreshTimer) clearTimeout(refreshTimer);

    // 若当前环境非前端项目，或者尚未满足项目、分支、服务器基础条件，不启动网络定时器，立即清空状态
    if (props.projectType !== 'frontend') {
      loading.value = false;
      lastServerResult.value = null;
      lastDetection.value = null;
      recommendation.value = '';
      hint.value = '';
      return;
    }
    if (!props.projectId || !props.defaultBranch || !props.serverId) {
      loading.value = false;
      lastServerResult.value = null;
      lastDetection.value = null;
      recommendation.value = '';
      hint.value = '请选择项目、分支和服务器以智能识别部署目录';
      return;
    }

    // 命中双缓存在下一微任务直接填充，免去 300ms 人工延迟
    if (hasFreshCaches()) {
      refreshTimer = null;
      void refresh();
      return;
    }

    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refresh();
    }, 300);
  };

  /** 处理字段输入；只有可用推荐值继续保持自动管理。 */
  const handleValueChange = (value: string) => {
    const nextValue = String(value || '');
    filterActive = nextValue !== focusBaseline;
    const recommendedOption = options.value.find((item) => item.recommended && item.value === nextValue);
    autoManaged.value = Boolean(recommendedOption && !recommendedOption.disabled);
    emit('update:modelValue', nextValue);
  };

  /** 处理下拉选择；选择智能推荐时继续保持自动管理。 */
  const handleSelect = (value: string, option: DeployRootSelectOption) => {
    if (option?.disabled) return;
    focusBaseline = value;
    filterActive = false;
    autoManaged.value = Boolean(option?.recommended);
    emit('update:modelValue', value);
  };

  /** 按路径和说明搜索候选。 */
  const filterOption = (input: string, option?: DeployRootSelectOption) => {
    if (!filterActive) return true;
    const keyword = String(input || '').trim().toLowerCase();
    if (!keyword) return true;
    return `${option?.value || ''} ${option?.description || ''}`.toLowerCase().includes(keyword);
  };

  /** 记录本次聚焦基线，初次展开时展示全部服务器候选。 */
  const handleFocus = () => {
    focusBaseline = String(props.modelValue || '');
    filterActive = false;
  };

  // 弹窗重新打开或切换编辑目标时重置初次保护态（适配弹窗实例保活）
  watch(
    () => [props.active, props.targetId] as const,
    ([isActive], prev) => {
      const wasActive = prev?.[0];
      if (isActive === false) {
        refreshSequence += 1;
        lastRefreshSignature = '';
        if (refreshTimer) {
          clearTimeout(refreshTimer);
          refreshTimer = null;
        }
        loading.value = false;
        return;
      }
      if (wasActive === false || (prev && prev[1] !== props.targetId)) {
        completedInitialRefresh = false;
        autoManaged.value = true;
        lastRefreshSignature = '';
      }
    }
  );

  watch(
    () => [
      props.active,
      props.projectType,
      props.projectId,
      props.defaultBranch,
      props.serverId,
      props.nginxInstanceId,
      props.buildCommand,
      props.artifactDir,
      props.projectName,
      props.projectDescription,
      props.targetId,
    ],
    scheduleRefresh,
    { immediate: true }
  );

  onBeforeUnmount(() => {
    refreshSequence += 1;
    if (refreshTimer) clearTimeout(refreshTimer);
  });

  return {
    loading,
    hint: displayedHint,
    options,
    recommendation,
    autoManaged,
    canApplyRecommendation,
    applyRecommendation,
    filterOption,
    handleFocus,
    handleSelect,
    handleValueChange,
  };
}
