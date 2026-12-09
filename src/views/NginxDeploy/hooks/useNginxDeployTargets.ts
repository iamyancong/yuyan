import { computed, h, nextTick, reactive, ref, watch, type Ref } from 'vue';
import { Modal, message } from 'ant-design-vue';
import { ExclamationCircleOutlined } from '@ant-design/icons-vue';
import { setCachedDeployTargets } from '@/services/deployAssetCache';
import { isReadonlyNginxRole } from '../components/NginxConfigDrawer/historyPolicy';
import {
  createDeployTarget,
  deleteDeployTarget,
  getNextNginxInstancePort,
  getBackendServiceStatus,
  getBackendServiceLogs,
  inspectBackendTarget,
  listDeployTargets,
  runBackendServiceAction,
  syncNginxSite,
  updateDeployTarget,
  listDeployJdks,
  listDeployEnvironments,
  type DeployServer,
  type DeployTarget,
  type DeployTargetPayload,
  type DeployTargetQuery,
  type DeployProjectSource,
  type NginxInstance,
  type BuildJdk,
  type ServerJavaRuntime,
  type DeployEnvironment,
} from '@/api/deploy';
import {
  DEFAULT_ARTIFACT_DIR,
  DEFAULT_BUILD_COMMAND,
  DEFAULT_INSTALL_COMMAND,
  DEFAULT_BACKEND_INSTALL_COMMAND,
  DEFAULT_BACKEND_BUILD_COMMAND,
  DEFAULT_BACKEND_ARTIFACT_PATTERN,
  DEFAULT_PRESERVE_SUB_DIRS,
  DEFAULT_BACKEND_OPENAPI_COMMAND,
  DEFAULT_BACKEND_OPENAPI_OUTPUT_PATH,
  DEFAULT_PROJECT_SOURCE,
  DEFAULT_UPLOAD_STRATEGY,
  TEST_ENV_NAME,
  applyProjectTemplate,
  targetFormSchema,
  resolveBackendTemplateValues,
  recommendTemplateForProject,
  detectBackendTemplateKey,
  type BackendTemplateKey,
} from '../constant';
import { normalizeApplicationKind, shouldShowListenPort } from './applicationKindPolicy';
import {
  hydrateSchemaSelectOptions,
} from '@/utils/selectOptions';
import {
  PROJECT_SELECT_DROPDOWN_CLASS,
  normalizeProjectSource,
  useDeployProjectOptions,
  renderTwoLineSelectOption,
} from './useDeployProjectOptions';
import { useSiteConflictCheck } from './useSiteConflictCheck';
import type { DeployProjectContext, DeployTargetProjectDraft, FormilyCoreInstance, FormilyRef, RefreshActiveTabOptions, RuntimeAwareDeployTarget, TargetFilterForm } from '../types';
import {
  createBranchOptions,
  createProjectDraftFromContext,
  createProjectDraftFromGitLab,
  createServerOptionsFromTargets,
  createTargetServerDefaults,
  formatServerLabel,
  getErrorMessage,
  getPreferredNginxInstance,
  getVisibleNginxInstances,
  isMainDeployProject,
  syncSelectFieldState,
} from '../utils';
import { isSharedDeployRoot } from '../components/PublishConfirmModal/cleanupPreviewPolicy';
import { useNginxDeployContext } from './useNginxDeployContext';
import { normalizeDeployRoot } from './deployRootRecommendationPolicy';
import {
  clearDeployRootRecommendationCache,
  invalidateDeployRootServerOptionsCache,
} from './useDeployRootRecommendation';
import {
  buildSeedBranchFromTarget,
  buildSeedProjectFromTarget,
  isServerListFresh,
  shouldAcceptTargetFormEcho,
} from './targetEditModalPolicy';
import { useTargetRuntime } from './useTargetRuntime';
import { BACKEND_SERVICE_STATUS_CONCURRENCY, mapWithConcurrency } from './targetRuntimePolicy';
import { filterDeployTargets } from './targetFilterPolicy';
import { normalizeListenPort, syncVisitUrlWithListenPort } from './visitUrlPortPolicy';
import {
  buildListenPortSyncPlan,
  formatAmbiguousListenPortsHint,
  parseNginxListenPorts,
  resolveListenPortSuggestion,
} from './nginxListenSyncPolicy';
import { confirmListenPortSync } from './listenPortSyncPrompt';
import { createNginxInstanceFilterOptions, resolveInstanceFilterAfterServerChange } from './targetInstancePolicy';
import { useTargetNginxConf } from './useTargetNginxConf';
import {
  findDuplicateDeployTarget,
  getDuplicateDeployTargetId,
  isDuplicateDeployTargetError,
  resolveTargetSaveBuildMemoryMb,
} from './deployTargetSavePolicy';

export { resolveTargetSaveBuildMemoryMb };

/** 部署目标 Hook 参数 */
interface UseNginxDeployTargetsParams {
  project: DeployProjectContext;
  ensureLoggedIn: () => boolean;
  refreshActiveTab: (options?: RefreshActiveTabOptions) => Promise<void>;
  servers: Ref<DeployServer[]>;
  /** 服务器列表最近一次成功加载时间（毫秒），用于弹窗复用缓存免去阻断请求 */
  serversLoadedAt?: Ref<number>;
  refreshServerList: () => Promise<void>;
  projectType: Ref<'all' | 'frontend' | 'backend'>;
  authState?: Readonly<Ref<{ token?: string | null }>>;
}

/**
 * 构建部署目标表单默认值。
 * @param project 当前路由项目上下文
 * @returns 部署目标表单初始值
 */
const createDefaultTargetForm = (project: DeployProjectContext): DeployTargetPayload => ({
  projectSource: DEFAULT_PROJECT_SOURCE,
  projectId: project.projectId,
  projectName: project.projectName,
  projectDescription: project.projectDescription,
  projectPath: project.projectPath,
  repositoryUrl: project.repositoryUrl,
  defaultBranch: project.defaultBranch,
  envName: TEST_ENV_NAME,
  applicationKind: '',
  serverId: undefined,
  nginxInstanceId: 0,
  deployRoot: '',
  nginxConfPath: '',
  nginxSiteManaged: false,
  listenPort: 0,
  serverName: '_',
  enableNginxTest: false,
  enableNginxReload: false,
  installCommand: DEFAULT_INSTALL_COMMAND,
  buildCommand: DEFAULT_BUILD_COMMAND,
  buildMemoryMb: 0,
  artifactDir: DEFAULT_ARTIFACT_DIR,
  preserveSubDirs: DEFAULT_PRESERVE_SUB_DIRS,
  uploadStrategy: DEFAULT_UPLOAD_STRATEGY,
  backupKeepCount: null,
  backupMaxSizeMb: null,
  backupTtlDays: null,
  hashedAssetDirs: '',
  visitUrl: '',
  remark: '',
});

/**
 * 从 JDK 别名或名称中提取 Java 主版本号字符串
 * @param alias JDK 别名或名称
 * @returns Java 主版本号，如 "8", "11", "17", "21" 或空字符串
 */
function parseMajorVersionFromAlias(alias?: string): string {
  const str = String(alias || '').trim();
  if (!str) return '';
  // 兼容 1.8 -> 8, 1.7 -> 7, 1.6 -> 6
  if (/^1\.[678]$/.test(str)) {
    return str.split('.')[1];
  }
  // 匹配类似 "Java 8", "JDK 8", "8" 等中的版本号数字
  const match = str.match(/(?:java|openjdk|jdk)?\s*(\d+)/i);
  if (match) {
    const num = Number(match[1]);
    // 兼容 1.8.x 的前缀情况
    if (num === 1) {
      const matchSub = str.match(/1\.([6789])/);
      if (matchSub) return matchSub[1];
    }
    return String(num);
  }
  return '';
}

/**
 * 管理部署目标列表、筛选和配置表单。
 * @description 通过 Provide/Inject 上下文与微 Hooks 裂变进行了深度重构。原巨无霸 Hook 大幅减负。
 * @param params 可选的认证、刷新和服务器依赖（不传时默认使用 NginxDeployContext）
 * @returns 部署目标数据、表单状态和操作方法
 */
export function useNginxDeployTargets(params?: UseNginxDeployTargetsParams) {
  // 优先使用传入的 params，无传入时使用 context 注入，平滑保障向后兼容性
  const fallbackContext = useNginxDeployContext;
  const getContext = () => {
    try {
      return fallbackContext();
    } catch {
      return null;
    }
  };
  const context = getContext();

  const activeProject = params?.project ?? context?.project!;
  const ensureLoggedIn = params?.ensureLoggedIn ?? context?.ensureLoggedIn!;
  const refreshActiveTab = params?.refreshActiveTab ?? context?.refreshActiveTab!;
  const servers = params?.servers ?? context?.servers!;
  const serversLoadedAt = params?.serversLoadedAt;
  const refreshServerList = params?.refreshServerList ?? context?.refreshServerList!;
  const projectType = params?.projectType ?? context?.projectType!;
  const authState = params?.authState ?? context?.authState;
  /** viewer 角色只能查看、对比、下载 Nginx 配置，不能保存或恢复 */
  const nginxConfigReadonly = computed(() =>
    isReadonlyNginxRole(String(context?.userRole?.value || (authState?.value as { role?: string } | undefined)?.role || ''))
  );

  const {
    projectLoading,
    searchLoading,
    branchLoading,
    branchProjectId,
    projectSource: activeProjectSource,
    projects: deployProjects,
    branches: deployBranches,
    projectOptions,
    branchOptions,
    loadProjects,
    searchProjects,
    resetSearch,
    findProject,
    ensureProjectLoaded,
    seedEditSelection,
    clearProjectOptionsCache,
    loadBranches,
    searchBranches,
    resolveDefaultBranch,
  } = useDeployProjectOptions();

  const targetSaving = ref(false);
  const targetFormLoading = ref(false);
  const targets = ref<DeployTarget[]>([]);
  const allTargets = ref<DeployTarget[]>([]);
  const jdks = ref<BuildJdk[]>([]);
  const deployEnvironments = ref<DeployEnvironment[]>([]);
  const serviceLogOpen = ref(false);
  const serviceLogLoading = ref(false);
  const serviceLogTarget = ref<DeployTarget | null>(null);
  const serviceLogContent = ref('');
  const javaManagerOpen = ref(false);
  const javaManagerServerId = ref(0);
  const environmentManagerOpen = ref(false);
  let targetListRefreshSequence = 0;
  let targetModalOpenSequence = 0;
  let managedDefaultsSequence = 0;
  let serviceLogSequence = 0;
  let initialEditUpdatedAt = '';
  let initialEditBranch: Pick<DeployTarget, 'projectId' | 'projectSource' | 'defaultBranch'> | null = null;
  let backendOptionsLoaded = false;
  let backendOptionsPromise: Promise<boolean> | null = null;

  const targetFilterForm = reactive<TargetFilterForm>({
    projectKeyword: activeProject?.projectName || '',
    branch: undefined,
    serverId: undefined,
    nginxInstanceId: undefined,
  });

  const targetModalOpen = ref(false);
  const activeTargetId = ref<number | null>(null);
  const initialEditBuildMemoryMb = ref<number | null>(null);
  const targetFormRef = ref<FormilyRef | null>(null);
  const initializingTargetForm = ref(false);
  /** 程序化写入 Formily（setValues / setFieldState 切换 display）时的回流抑制重入深度 */
  let formEchoSuppressDepth = 0;
  const syncingProjectId = ref<number | null>(null);
  /** 防止 handleTargetProjectSourceChange 被 watcher 和 onChange 重复触发 */
  let changingProjectSource = false;
  const targetForm = reactive<DeployTargetPayload>(createDefaultTargetForm(activeProject));

  // ==========================================
  // 核心战役 2.1: 引入裂变出来的子 Hooks
  // ==========================================
  
  // 站点域名与端口冲突预检 Hook
  const { confirmIfConflict } = useSiteConflictCheck();

  let domainChangeRefreshTimer: number | null = null;

  // 运行态 SSE 实时订阅与自适应轮询子 Hook
  const {
    targetRuntimeSnapshots,
    confirmedRuntimeTargetIds,
    targetRuntimeLoading,
    getTargetRuntimeSnapshot,
    setTargetRuntimeSnapshot,
    clearTargetRuntimeSnapshot,
    ensureTargetIdle,
    refreshTargetRuntimeSnapshots,
    startTargetRuntimePolling,
    stopTargetRuntimePolling,
    cancelPendingRequests,
  } = useTargetRuntime(targets, {
    onDomainChange: ({ domains, targetIds }) => {
      if (targetSaving.value || targetModalOpen.value) return;
      if (domains.includes('targets') || domains.includes('records') || domains.includes('pipelines')) {
        if (domainChangeRefreshTimer !== null) window.clearTimeout(domainChangeRefreshTimer);
        domainChangeRefreshTimer = window.setTimeout(() => {
          domainChangeRefreshTimer = null;
          void refreshActiveTab({ silent: true }).catch(() => undefined);
          // 发布结束时会连续推送多个领域变化，1.5 秒合并为一次后台刷新，进行中的同查询请求会被复用
        }, 1500);
        return;
      }
      if (domains.includes('backend-status') && targetIds.length) {
        const matchedTargets = targets.value.filter(
          (target) => target.projectType === 'backend' && targetIds.includes(target.id),
        );
        if (matchedTargets.length) void refreshBackendServiceStatuses(matchedTargets);
      }
    },
  });

  // Nginx 配置文件读写与校验子 Hook
  const {
    nginxTargetId,
    openNginxConfig,
    handleSaveNginxConf,
    handleTestNginxConf,
  } = useTargetNginxConf(ensureTargetIdle, ensureLoggedIn, {
    onConfigSaved: (targetId, content, previousContent) => {
      void promptListenPortSyncAfterNginxSave(targetId, content, previousContent);
    },
  });

  /**
   * 「保存并重载」Nginx 配置成功后：从刚保存的文本解析 listen（不再 SSH），
   * 与部署目标记录的监听端口比较，变了才询问是否同步；取消则什么都不改。
   * @param targetId 部署目标 ID
   * @param content 刚保存的配置
   * @param previousContent 保存前的配置基线；listen 端口集合没变时不打扰
   */
  const promptListenPortSyncAfterNginxSave = async (targetId: number, content: string, previousContent?: string) => {
    const cachedTarget = [...allTargets.value, ...targets.value].find((item) => Number(item.id) === Number(targetId));
    if (!cachedTarget || cachedTarget.projectType === 'backend') return;
    const suggestion = resolveListenPortSuggestion({
      currentListenPort: cachedTarget.listenPort,
      nextPorts: parseNginxListenPorts(content),
      previousPorts: previousContent === undefined ? undefined : parseNginxListenPorts(previousContent),
    });
    if (suggestion.kind === 'ambiguous') {
      message.warning(formatAmbiguousListenPortsHint(suggestion.ports), 6);
      return;
    }
    if (suggestion.kind !== 'suggest') return;
    const plan = buildListenPortSyncPlan(suggestion, String(cachedTarget.visitUrl || ''));
    if (!(await confirmListenPortSync(suggestion, plan))) return;
    try {
      // 以服务端最新数据为底，只改监听端口和访问地址，避免用旧缓存覆盖别处刚改的字段
      const latestTargets = await listDeployTargets();
      const latestTarget = latestTargets.find((item) => Number(item.id) === Number(targetId));
      if (!latestTarget) {
        message.error('部署目标不存在或已被删除，未同步监听端口');
        return;
      }
      if (!(await ensureTargetIdle(latestTarget, '同步监听端口'))) return;
      const latestPlan = buildListenPortSyncPlan(
        { ...suggestion, from: normalizeListenPort(latestTarget.listenPort) },
        String(latestTarget.visitUrl || '')
      );
      const payload = {
        ...latestTarget,
        expectedUpdatedAt: latestTarget.updatedAt,
        serverName: latestTarget.nginxServerName || '_',
        listenPort: latestPlan.listenPort,
        visitUrl: latestPlan.visitUrl,
      } as DeployTargetPayload;
      // 不回传构建内存，保持服务端已有值（与编辑保存「未改动则不传」一致）
      delete (payload as Partial<DeployTargetPayload>).buildMemoryMb;
      const savedTarget = await updateDeployTarget(targetId, payload);
      const patchTarget = <T extends DeployTarget>(item: T): T => (
        Number(item.id) === Number(targetId) ? { ...item, ...savedTarget } : item
      );
      allTargets.value = allTargets.value.map(patchTarget);
      targets.value = targets.value.map(patchTarget);
      message.success(`部署目标监听端口已同步为 ${latestPlan.listenPort}`);
      try {
        await refreshActiveTab({ force: true });
      } catch (refreshError) {
        message.warning(`监听端口已同步，但列表刷新失败：${getErrorMessage(refreshError)}。请手动刷新查看最新配置`);
      }
    } catch (error) {
      message.error(`同步监听端口失败：${getErrorMessage(error)}`);
    }
  };

  // ==========================================

  /** 部署目标表单双向绑定模型（直接透传响应式 targetForm，避免每次读写浅拷贝引发 Formily setValues 乒乓重绘） */
  const targetFormModel = computed<DeployTargetPayload>({
    get: () => targetForm,
    set: (values) => {
      Object.assign(targetForm, values || {});
    },
  });

  /**
   * 带运行态快照的部署目标表格数据。
   * @deprecated 请使用稳定的 targets 列表绑定表格，运行态快照由单元格通过 ID 从 targetRuntimeSnapshots 响应式读取
   */
  const runtimeTargets = computed<RuntimeAwareDeployTarget[]>(() =>
    targets.value.map((target) => ({
      ...target,
      runtimeSnapshot: targetRuntimeSnapshots.value[target.id],
    }))
  );

  /** 部署目标表单稳定 Schema，避免下拉状态变化时重建表单 */
  const targetSchema = hydrateSchemaSelectOptions(JSON.parse(JSON.stringify(targetFormSchema)));

  const targetServerFilterOptions = computed(() => {
    if (servers?.value?.length) {
      return servers.value.map((server) => ({
        label: renderTwoLineSelectOption({ title: server.name, description: server.host }),
        title: server.name,
        searchKey: `${server.name} ${server.host}`,
        value: server.id,
      }));
    }
    return createServerOptionsFromTargets(allTargets.value.length ? allTargets.value : targets.value);
  });

  const targetBranchFilterOptions = computed(() => {
    const serverId = Number(targetFilterForm.serverId || 0);
    const projectTypeTargets = projectType.value === 'all'
      ? allTargets.value
      : allTargets.value.filter((target) => target.projectType === projectType.value);
    const filteredTargets = serverId
      ? projectTypeTargets.filter((target) => Number(target.serverId || 0) === serverId)
      : projectTypeTargets;
    return createBranchOptions(filteredTargets).map((opt) => {
      const name = String(opt.value);
      return {
        label: renderTwoLineSelectOption({ title: name, description: '代码分支' }),
        title: name,
        searchKey: `${name} 代码分支`,
        value: name,
      };
    });
  });

  /** 「Nginx 实例」筛选项：跟随所选服务器，后端项目不参与（#47） */
  const targetInstanceFilterOptions = computed(() => {
    const frontendTargets = allTargets.value.filter((target) => target.projectType !== 'backend');
    return createNginxInstanceFilterOptions(frontendTargets, targetFilterForm.serverId).map((option) => {
      const title = option.instanceTitle || option.title;
      const description = option.description || '';
      return {
        ...option,
        label: renderTwoLineSelectOption({ title, description }),
        title,
        searchKey: [title, description, option.label].filter(Boolean).join(' '),
      };
    });
  });

  const targetNginxInstanceOptions = computed(() => {
    const server = servers.value.find((item) => item.id === Number(targetForm.serverId));
    return getVisibleNginxInstances(server).map((instance) => {
      const typeLabel = instance.instanceType === 'managed' ? '系统托管' : '外部已有';
      const desc = `${typeLabel} · 绑定 ${instance.targetCount || 0} 个项目`;
      return {
        label: renderTwoLineSelectOption({ title: instance.name, description: desc }),
        title: instance.name,
        searchKey: `${instance.name} ${desc}`,
        value: instance.id,
      };
    });
  });

  /** 当前项目是否有效 */
  const hasProjectContext = computed(() => Boolean(activeProject?.projectId && activeProject?.projectName && activeProject?.repositoryUrl));

  /** 获取当前项目来源 */
  const getCurrentProjectSource = (): DeployProjectSource => normalizeProjectSource(targetForm.projectSource);

  /** 同步部署目标弹窗项目来源状态 */
  const syncTargetProjectSourceFieldState = () => {
    targetFormRef.value?.setFieldState?.('projectSource', (state: any) => {
      state.componentProps = {
        ...(state.componentProps || {}),
        onChange: handleTargetProjectSourceChange,
        disabled: targetForm.projectType === 'backend',
      };
    });
  };

  /** 处理部署目标项目搜索输入 */
  const handleTargetProjectSearch = (keyword: string) => {
    searchProjects(keyword, getCurrentProjectSource());
  };

  /** 同步部署目标弹窗项目下拉状态 */
  const syncTargetProjectFieldState = () => {
    const source = getCurrentProjectSource();
    syncSelectFieldState(targetFormRef.value, 'projectId', projectOptions.value, {
      loading: projectLoading.value,
      showSearch: true,
      filterOption: false,
      optionLabelProp: 'title',
      placeholder: source === 'gitlab' ? '请输入 GitLab 仓库名称搜索或选择' : '请输入平台应用名称搜索或选择',
      class: 'project-select',
      popupClassName: PROJECT_SELECT_DROPDOWN_CLASS,
      listItemHeight: 56,
      listHeight: 280,
      autocapitalize: 'none',
      autocorrect: 'off',
      spellcheck: false,
      onSearch: handleTargetProjectSearch,
      onChange: handleTargetProjectChange,
    });
  };

  /** 同步部署目标弹窗分支下拉状态 */
  const syncTargetBranchFieldState = () => {
    syncSelectFieldState(targetFormRef.value, 'defaultBranch', branchOptions.value, {
      loading: branchLoading.value,
      disabled: !targetForm.projectId,
      showSearch: true,
      optionFilterProp: 'searchKey',
      optionLabelProp: 'title',
      class: 'project-select',
      popupClassName: PROJECT_SELECT_DROPDOWN_CLASS,
      listItemHeight: 56,
      listHeight: 280,
      autocapitalize: 'none',
      autocorrect: 'off',
      spellcheck: false,
      placeholder: targetForm.projectId ? '请选择分支' : '请先选择项目',
      onSearch: searchBranches,
    });
  };

  /** 同步部署目标弹窗服务器下拉状态 */
  const syncTargetServerFieldState = () => {
    syncSelectFieldState(targetFormRef.value, 'serverId', targetServerFilterOptions.value, {
      showSearch: true,
      optionFilterProp: 'searchKey',
      optionLabelProp: 'title',
      class: 'project-select',
      popupClassName: PROJECT_SELECT_DROPDOWN_CLASS,
      listItemHeight: 56,
      listHeight: 280,
      placeholder: '请选择部署服务器',
    });
  };

  /** 同步部署目标弹窗 Nginx 实例下拉状态 */
  const syncTargetNginxInstanceFieldState = () => {
    const hasOptions = targetNginxInstanceOptions.value.length > 0;
    syncSelectFieldState(targetFormRef.value, 'nginxInstanceId', targetNginxInstanceOptions.value, {
      disabled: !targetForm.serverId || !hasOptions,
      showSearch: true,
      optionFilterProp: 'searchKey',
      optionLabelProp: 'title',
      class: 'project-select',
      popupClassName: PROJECT_SELECT_DROPDOWN_CLASS,
      placeholder: !targetForm.serverId ? '请先选择部署服务器' : hasOptions ? '请选择 Nginx 实例' : '请先在 Nginx 管理新增托管实例',
    });
  };

  /** 同步共享环境依赖下拉状态。 */
  const syncTargetEnvironmentFieldState = () => {
    syncSelectFieldState(
      targetFormRef.value,
      'environmentId',
      deployEnvironments.value.map((item) => {
        const desc = [item.nacosServerAddr, item.nacosNamespace].filter(Boolean).join(' · ') || '共享环境依赖配置';
        return {
          label: renderTwoLineSelectOption({ title: item.name, description: desc }),
          title: item.name,
          value: item.id,
          searchKey: [item.name, item.nacosServerAddr, item.nacosNamespace].filter(Boolean).join(' '),
        };
      }),
      {
        allowClear: true,
        showSearch: true,
        optionFilterProp: 'searchKey',
        optionLabelProp: 'title',
        class: 'project-select',
        popupClassName: PROJECT_SELECT_DROPDOWN_CLASS,
        listItemHeight: 56,
        listHeight: 280,
        placeholder: '可选；选择后继承 Nacos/Gateway 配置',
        onChange: (value?: number) => {
          const environment = deployEnvironments.value.find((item) => item.id === Number(value || 0));
          if (environment) selectDeployEnvironment(environment);
        },
      }
    );
  };

  /** 刷新本机构建 JDK 列表。成功返回 true，失败返回 false 并静默置空。 */
  const refreshBuildJdks = async (): Promise<boolean> => {
    try {
      const list = await listDeployJdks();
      jdks.value = Array.isArray(list) ? list : [];
      return true;
    } catch {
      jdks.value = [];
      return false;
    }
  };

  /** 刷新共享环境依赖配置并同步表单下拉。成功返回 true，失败返回 false 并静默置空。 */
  const refreshDeployEnvironments = async (): Promise<boolean> => {
    try {
      const list = await listDeployEnvironments();
      deployEnvironments.value = Array.isArray(list) ? list : [];
      return true;
    } catch {
      deployEnvironments.value = [];
      return false;
    } finally {
      syncTargetEnvironmentFieldState();
    }
  };

  /**
   * 按需加载后端表单选项（构建 JDK 列表与共享环境列表）。
   * 仅在尚未加载过或上次失败时发起请求，并对并发请求进行复用去重。
   * 永不 reject，只有两者都成功才标记 backendOptionsLoaded = true。
   */
  const ensureBackendFormOptions = async (options?: { force?: boolean }): Promise<boolean> => {
    if (backendOptionsLoaded && !options?.force) return true;
    if (backendOptionsPromise) return backendOptionsPromise;

    backendOptionsPromise = (async () => {
      try {
        const [jdkOk, envOk] = await Promise.all([refreshBuildJdks(), refreshDeployEnvironments()]);
        backendOptionsLoaded = Boolean(jdkOk && envOk);
        return backendOptionsLoaded;
      } finally {
        backendOptionsPromise = null;
      }
    })();

    return await backendOptionsPromise;
  };

  /** 使用选中的共享环境依赖配置。 */
  const selectDeployEnvironment = (environment: DeployEnvironment) => {
    Object.assign(targetForm, {
      environmentId: environment.id,
      nacosServerAddr: environment.nacosServerAddr,
      nacosConsoleUrl: environment.nacosConsoleUrl,
      nacosNamespace: environment.nacosNamespace,
      nacosGroup: environment.nacosGroup,
      gatewayUrl: environment.gatewayPublicUrl,
    });
    syncTargetFormValues();
    environmentManagerOpen.value = false;
  };

  /** 打开共享环境依赖管理抽屉。 */
  const openEnvironmentManager = () => {
    environmentManagerOpen.value = true;
  };

  /** 打开 Java 环境管理抽屉。 */
  const openJavaManager = () => {
    javaManagerServerId.value = Number(targetForm.serverId || servers.value[0]?.id || 0);
    javaManagerOpen.value = true;
  };

  /** 使用选中的本机构建 JDK。 */
  const selectBuildJdk = (jdk: BuildJdk) => {
    targetForm.buildJdkId = jdk.id;
    targetForm.jdkId = jdk.id;
    syncTargetFormValues();
    javaManagerOpen.value = false;
  };

  /** 使用选中的服务器 Java 运行时。 */
  const selectServerRuntime = (runtime: ServerJavaRuntime) => {
    targetForm.serverJavaRuntimeId = runtime.id;
    targetForm.runtimeJavaHome = runtime.homePath;
    targetForm.runtimeJavaVersion = runtime.javaVersion || String(runtime.majorVersion || '');
    syncTargetFormValues();
    javaManagerOpen.value = false;
  };

  /** 在程序化同步 Formily 期间抑制 onFormValuesChange 回流，避免 display='none' 或分步写入反写覆盖 targetForm */
  const withSuppressedFormEcho = <T>(fn: () => T): T => {
    formEchoSuppressDepth += 1;
    try {
      return fn();
    } finally {
      formEchoSuppressDepth = Math.max(0, formEchoSuppressDepth - 1);
    }
  };

  /**
   * 增量接收表单视图回流的值变更（仅在弹窗打开、初始化完成且非程序化同步期间生效）。
   * @param values 表单回流值
   */
  const updateTargetForm = (values: Partial<DeployTargetPayload>) => {
    if (!shouldAcceptTargetFormEcho({
      modalOpen: targetModalOpen.value,
      initializing: initializingTargetForm.value,
      suppressDepth: formEchoSuppressDepth,
    })) {
      return;
    }
    const target = targetForm as Record<string, any>;
    for (const [key, value] of Object.entries(values || {})) {
      if (target[key] !== value) {
        target[key] = value;
      }
    }
  };

  /** 同步托管站点相关的字段显隐状态（仅在目标值变化时写入，避免无效字段通知；全程抑制 Formily display='none' 引发的旧值回流） */
  const syncTargetNginxSiteManagedState = () => {
    withSuppressedFormEcho(() => {
      const isFrontend = targetForm.projectType !== 'backend';
      const server = servers.value.find((item) => item.id === Number(targetForm.serverId));
      const instance = getSelectedNginxInstance(server);
      const isManagedInstance = Boolean(instance?.instanceType === 'managed');
      const isManagedSite = Boolean(isFrontend && isManagedInstance);

      // 非托管实例强制关闭平台托管开关并同步值
      if (!isManagedInstance && targetForm.nginxSiteManaged) {
        targetForm.nginxSiteManaged = false;
        targetFormRef.value?.setValues?.({ nginxSiteManaged: false });
      }

      const setDisplayIfChanged = (fieldPath: string, visible: boolean) => {
        const nextDisplay = visible ? 'visible' : 'none';
        targetFormRef.value?.setFieldState?.(fieldPath, (state: any) => {
          if (state.display !== nextDisplay) {
            state.display = nextDisplay;
          }
        });
      };

      // 只有托管实例才显示「平台管理站点」开关，已有实例一律隐藏
      setDisplayIfChanged('nginxSiteManaged', isManagedSite);
      // 访问地址对所有前端目标通用可见
      setDisplayIfChanged('visitUrl', isFrontend);
      // 监听端口按应用类型和托管状态决定显隐：微应用（非托管站点）隐藏，后端隐藏，其余显示
      const showListenPortField = shouldShowListenPort({
        projectType: targetForm.projectType,
        applicationKind: targetForm.applicationKind,
        nginxSiteManaged: targetForm.nginxSiteManaged,
      });
      setDisplayIfChanged('listenPort', showListenPortField);
      // server_name 仅在托管实例且开启托管时显示作为配置参数
      const showNginxConfigFields = Boolean(isManagedSite && targetForm.nginxSiteManaged);
      setDisplayIfChanged('serverName', showNginxConfigFields);
    });
  };

  /** 同步上传策略共享根提示文案 */
  const syncUploadStrategySharedNotice = () => {
    if (targetForm.projectType === 'backend') return;
    const server = servers.value.find((item) => item.id === Number(targetForm.serverId));
    const instance = getSelectedNginxInstance(server);
    const isShared = isSharedDeployRoot({
      target: targetForm,
      allServerTargets: allTargets.value.filter((t) => Number(t.serverId) === Number(targetForm.serverId)),
      nginxInstance: instance,
    });
    const nextDescription = isShared
      ? '检测到当前部署根可能是共享目录，默认推荐覆盖上传，避免误删子应用或同目录文件'
      : undefined;
    targetFormRef.value?.setFieldState?.('uploadStrategy', (state: any) => {
      if (state.description !== nextDescription) {
        state.description = nextDescription;
      }
    });
  };

  /** 提取 Formily 底层核心表单实例（兼容 ref 包装与直传对象） */
  const resolveCoreForm = (): FormilyCoreInstance | undefined => {
    const raw = targetFormRef.value?.form;
    if (!raw) return undefined;
    if ('value' in raw) return raw.value;
    return raw as FormilyCoreInstance;
  };

  /** 在 Formily 单次事务批处理中执行多项字段状态/值同步，并全程抑制回流避免旧值反向覆盖 targetForm */
  const runInTargetFormBatch = (fn: () => void) => {
    withSuppressedFormEcho(() => {
      const coreForm = resolveCoreForm();
      if (typeof coreForm?.batch === 'function') {
        coreForm.batch(fn);
        return;
      }
      fn();
    });
  };

  /** 同步部署目标表单值到 Formily 内部状态 */
  const syncTargetFormValues = (options: { overwrite?: boolean; clearErrors?: boolean } = {}) => {
    runInTargetFormBatch(() => {
      const coreForm = resolveCoreForm();
      if (options.clearErrors) {
        coreForm?.clearErrors?.('*');
      }
      if (options.overwrite && typeof coreForm?.setValues === 'function') {
        coreForm.setValues({ ...targetForm }, 'overwrite');
      } else {
        targetFormRef.value?.setValues?.({ ...targetForm });
      }
      syncUploadStrategySharedNotice();
    });
  };

  /** 一次性批量同步弹窗全部下拉选项、字段显隐与表单值（将 8 次离散更新合并为 1 次渲染） */
  const syncAllTargetFormFields = (options: { overwrite?: boolean; clearErrors?: boolean } = {}) => {
    if (!targetFormRef.value) return;
    runInTargetFormBatch(() => {
      syncTargetProjectSourceFieldState();
      syncTargetProjectFieldState();
      syncTargetBranchFieldState();
      syncTargetServerFieldState();
      syncTargetNginxInstanceFieldState();
      syncTargetNginxSiteManagedState();
      if (targetForm.projectType === 'backend') {
        syncTargetEnvironmentFieldState();
      }
      const coreForm = resolveCoreForm();
      if (options.clearErrors) {
        coreForm?.clearErrors?.('*');
      }
      if (options.overwrite && typeof coreForm?.setValues === 'function') {
        coreForm.setValues({ ...targetForm }, 'overwrite');
      } else {
        targetFormRef.value?.setValues?.({ ...targetForm });
      }
      syncUploadStrategySharedNotice();
    });
  };

  /**
   * 读取部署目标表单当前值。
   * @returns 最新表单快照
   */
  const getTargetFormSnapshot = () => {
    const values = (targetFormRef.value?.getValues?.() || {}) as Partial<DeployTargetPayload>;
    return { ...targetForm, ...values };
  };

  /**
   * 获取部署目标列表查询参数。
   * @returns 部署目标查询参数
   */
  const getTargetQueryParams = (): DeployTargetQuery => {
    const queryParams: DeployTargetQuery = {};
    const projectKeyword = String(targetFilterForm.projectKeyword || '').trim();
    if (hasProjectContext.value && projectKeyword === activeProject.projectName.trim()) {
      queryParams.projectId = activeProject.projectId;
      queryParams.projectPath = activeProject.projectPath;
    } else if (projectKeyword) {
      queryParams.projectKeyword = projectKeyword;
    }
    if (targetFilterForm.branch) queryParams.branch = targetFilterForm.branch;
    if (targetFilterForm.serverId) queryParams.serverId = Number(targetFilterForm.serverId);
    if (targetFilterForm.nginxInstanceId && projectType.value !== 'backend') queryParams.nginxInstanceId = Number(targetFilterForm.nginxInstanceId);
    if (projectType.value && projectType.value !== 'all') {
      queryParams.projectType = projectType.value;
    }
    return queryParams;
  };

  /**
   * 获取部署目标服务器筛选默认值。
   * @returns 首个服务器筛选值
   */
  const getDefaultTargetServerFilter = (): number | undefined => {
    const firstValue = targetServerFilterOptions.value[0]?.value;
    const normalizedValue = Number(firstValue || 0);
    return normalizedValue || undefined;
  };

  /**
   * 确保部署目标服务器筛选默认选中首个选项。
   * @returns 是否更新了服务器筛选值
   */
  const ensureTargetServerFilter = (): boolean => {
    const options = targetServerFilterOptions.value;
    if (hasProjectContext.value && !targetFilterForm.serverId) return false;
    if (!options.length) {
      if (!targetFilterForm.serverId) return false;
      targetFilterForm.serverId = undefined;
      return true;
    }
    const currentServerId = Number(targetFilterForm.serverId || 0);
    const hasCurrentServer = options.some((option) => Number(option.value) === currentServerId);
    if (currentServerId && hasCurrentServer) return false;
    targetFilterForm.serverId = getDefaultTargetServerFilter();
    return true;
  };

  /**
   * 获取新增部署目标时默认选中的项目。
   * @returns 项目快照
   */
  const getDefaultTargetProject = (): DeployTargetProjectDraft | null => {
    const source = getCurrentProjectSource();
    if (source === 'ops' && hasProjectContext.value) {
      const matchedProject = findProject(source, activeProject.projectId);
      return matchedProject ? createProjectDraftFromGitLab(matchedProject, source) : createProjectDraftFromContext(activeProject);
    }
    const firstProject = deployProjects.value[0];
    return firstProject ? createProjectDraftFromGitLab(firstProject, source) : null;
  };

  /**
   * 获取服务器默认 Nginx 实例。
   * @param server 部署服务器
   * @returns Nginx 实例
   */
  const getDefaultNginxInstance = (server?: DeployServer): NginxInstance | undefined => {
    return getPreferredNginxInstance(server);
  };

  /**
   * 获取当前表单选中的 Nginx 实例。
   * @param server 部署服务器
   * @returns Nginx 实例
   */
  const getSelectedNginxInstance = (server?: DeployServer): NginxInstance | undefined => {
    if (!server) return undefined;
    return server.nginxInstances?.find((instance) => instance.id === Number(targetForm.nginxInstanceId)) || getDefaultNginxInstance(server);
  };

  /**
   * 根据服务器和项目名刷新部署路径默认值。
   * @param server 部署服务器
   * @param appName 项目名
   */
  const applyTargetServerDefaults = (server: DeployServer | undefined, appName: string, nginxInstance = getSelectedNginxInstance(server)) => {
    if (!server || !appName) return;
    const isEditMode = activeTargetId.value !== null;
    const prevEnableNginxTest = targetForm.enableNginxTest;
    const prevEnableNginxReload = targetForm.enableNginxReload;
    const prevNginxSiteManaged = targetForm.nginxSiteManaged;
    const prevListenPort = targetForm.listenPort;
    const prevVisitUrl = targetForm.visitUrl;
    const prevServerName = targetForm.serverName;
    const previousDeployRoot = String(targetForm.deployRoot || '').trim();
    Object.assign(
      targetForm,
      createTargetServerDefaults(
        server,
        appName,
        applyProjectTemplate,
        nginxInstance,
        {
          projectName: targetForm.projectName,
          projectDescription: targetForm.projectDescription || '',
        },
        allTargets.value.length ? allTargets.value : targets.value
      )
    );

    // 无论新增还是编辑，均保留现有的校验与重载开关状态，避免被服务器命令的存在性强行重置为开
    targetForm.enableNginxTest = prevEnableNginxTest;
    targetForm.enableNginxReload = prevEnableNginxReload;

    // 编辑已有部署目标时，保留已有的站点托管与端口配置，防止被默认推导覆盖
    if (isEditMode) {
      targetForm.nginxSiteManaged = prevNginxSiteManaged;
      targetForm.listenPort = prevListenPort;
      targetForm.visitUrl = prevVisitUrl;
      if (prevServerName) {
        targetForm.serverName = prevServerName;
      }
    }

    if (targetForm.projectType === 'backend') {
      const backendRoot = String(server.defaultBackendRoot || '').replace(/\/+$/, '');
      const serviceDir = String(targetForm.serviceName || appName)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-');
      targetForm.deployRoot = previousDeployRoot && backendRoot && (previousDeployRoot === backendRoot || previousDeployRoot.startsWith(`${backendRoot}/`))
        ? previousDeployRoot
        : backendRoot && serviceDir ? `${backendRoot}/${serviceDir}` : '';
    } else {
      /** 前端部署目录由代码标识与服务器目录共同推荐，服务端默认值只负责其余字段。 */
      targetForm.deployRoot = previousDeployRoot;
    }
    if (!isEditMode && nginxInstance?.instanceType !== 'managed') {
      targetForm.listenPort = 0;
    }

    // 新建目标时：如果判断为共享根，上传策略默认推荐并选中「覆盖上传（保留旧资源）」
    if (!isEditMode && targetForm.projectType !== 'backend') {
      const isShared = isSharedDeployRoot({
        target: targetForm,
        allServerTargets: allTargets.value.filter((t) => Number(t.serverId) === Number(targetForm.serverId)),
        nginxInstance,
      });
      if (isShared) {
        targetForm.uploadStrategy = 'overlayKeepAssets';
      }
    }
  };

  /**
   * 根据托管 Nginx 服务器补齐站点端口和访问地址。
   * @param server 部署服务器
   */
  const applyManagedNginxDefaults = async (server: DeployServer | undefined, nginxInstance = getSelectedNginxInstance(server)) => {
    if (targetForm.projectType === 'backend') {
      targetForm.nginxSiteManaged = false;
      targetForm.listenPort = 0;
      targetForm.visitUrl = '';
      return;
    }
    // 编辑已有部署目标时，保留原有的站点管理与端口配置，严禁使用新建推导规则覆盖
    if (activeTargetId.value !== null) return;
    if (!server || !nginxInstance || nginxInstance.instanceType !== 'managed' || !nginxInstance.initializedAt || nginxInstance.status === 'uninitialized') return;
    if (!isMainDeployProject(targetForm)) {
      targetForm.nginxSiteManaged = false;
      targetForm.listenPort = 0;
      syncTargetFormValues();
      return;
    }
    if (!targetForm.listenPort) {
      const sequence = ++managedDefaultsSequence;
      const session = targetModalOpenSequence;
      const bindingKey = () => [targetForm.projectId, targetForm.projectType, targetForm.serverId, targetForm.nginxInstanceId].join(':');
      const originalBinding = bindingKey();
      const result = await getNextNginxInstancePort(nginxInstance.id);
      if (sequence !== managedDefaultsSequence || session !== targetModalOpenSequence || !targetModalOpen.value ||
        bindingKey() !== originalBinding || server.id !== targetForm.serverId ||
        getSelectedNginxInstance(server)?.id !== nginxInstance.id ||
        targetForm.listenPort) return;
      targetForm.listenPort = result.port;
    }
    targetForm.nginxSiteManaged = true;
    targetForm.serverName = targetForm.serverName || '_';
    targetForm.visitUrl = `http://${server.host}:${targetForm.listenPort}`;
    syncTargetFormValues();
  };

  /**
   * 将项目快照写入部署目标表单。
   * @param draft 项目快照
   */
  const applyTargetProjectDraft = (draft: DeployTargetProjectDraft) => {
    Object.assign(targetForm, {
      projectSource: draft.projectSource,
      projectId: draft.projectId,
      projectName: draft.projectName,
      projectDescription: draft.projectDescription,
      projectPath: draft.projectPath,
      repositoryUrl: draft.repositoryUrl,
      defaultBranch: draft.defaultBranch,
      applicationKind: '',
    });
  };

  /**
   * 重置部署目标表单。
   * @param options.keepInitializing 为 true 时由调用方（如 openCreateTarget）在 nextTick 后统一释放初始化保护锁，防止开窗前同步触发业务 watcher
   */
  const resetTargetForm = (options: { keepInitializing?: boolean } = {}) => {
    const source = hasProjectContext.value ? 'ops' : DEFAULT_PROJECT_SOURCE;
    activeProjectSource.value = source;
    initializingTargetForm.value = true;
    for (const key of Object.keys(targetForm)) Reflect.deleteProperty(targetForm, key);
    targetForm.projectSource = source;
    const selectedProject = getDefaultTargetProject();
    activeTargetId.value = null;
    initialEditBuildMemoryMb.value = null;
    initialEditUpdatedAt = '';
    initialEditBranch = null;
    const initialProjectType = projectType.value !== 'all' ? projectType.value : 'frontend';
    const recommendedTemplate = recommendTemplateForProject(selectedProject?.projectName || '');
    const templateValues = resolveBackendTemplateValues(recommendedTemplate, selectedProject?.projectName || '');

    const initialInstallCmd = initialProjectType === 'backend' ? DEFAULT_BACKEND_INSTALL_COMMAND : DEFAULT_INSTALL_COMMAND;
    const initialBuildCmd = initialProjectType === 'backend' ? templateValues.buildCommand : DEFAULT_BUILD_COMMAND;
    const initialArtifact = initialProjectType === 'backend' ? templateValues.artifactPattern : DEFAULT_ARTIFACT_DIR;

    Object.assign(targetForm, {
      projectSource: source,
      projectId: selectedProject?.projectId || 0,
      projectName: selectedProject?.projectName || '',
      projectDescription: selectedProject?.projectDescription || '',
      projectPath: selectedProject?.projectPath || '',
      repositoryUrl: selectedProject?.repositoryUrl || '',
      defaultBranch: selectedProject?.defaultBranch || '',
      envName: TEST_ENV_NAME,
      applicationKind: '',
      serverId: undefined,
      nginxInstanceId: 0,
      deployRoot: '',
      nginxConfPath: '',
      nginxSiteManaged: false,
      listenPort: 0,
      serverName: '_',
      enableNginxTest: false,
      enableNginxReload: false,
      installCommand: initialInstallCmd,
      buildCommand: initialBuildCmd,
      buildMemoryMb: 0,
      artifactDir: initialArtifact,
      preserveSubDirs: DEFAULT_PRESERVE_SUB_DIRS,
      uploadStrategy: DEFAULT_UPLOAD_STRATEGY,
      backupKeepCount: null,
      backupMaxSizeMb: null,
      backupTtlDays: null,
      hashedAssetDirs: '',
      visitUrl: '',
      remark: '',
      projectType: initialProjectType,
      backendTemplate: initialProjectType === 'backend' ? recommendedTemplate : undefined,
      jdkId: undefined,
      buildJdkId: undefined,
      requiredJdkAlias: '',
      serverJavaRuntimeId: undefined,
      serviceRole: 'application',
      environmentId: undefined,
      serviceName: selectedProject?.projectName || '',
      runtimeJavaHome: '',
      runtimeJavaVersion: '',
      serverPort: initialProjectType === 'backend' ? templateValues.serverPort : 8080,
      processMode: 'pid',
      springProfiles: '',
      externalConfigPath: '',
      jvmOptions: '',
      appArgs: '',
      stopTimeoutSeconds: 30,
      startupTimeoutSeconds: 120,
      healthCheckPath: initialProjectType === 'backend' ? templateValues.healthCheckPath : '/actuator/health',
      nacosServerAddr: '',
      nacosConsoleUrl: '',
      nacosNamespace: '',
      nacosGroup: 'DEFAULT_GROUP',
      requireNacosRegistration: false,
      gatewayUrl: '',
      gatewayProbePath: '',
      artifactPattern: initialProjectType === 'backend' ? templateValues.artifactPattern : '',
      openapiCommand: initialProjectType === 'backend' ? templateValues.openapiCommand : '',
      openapiOutputPath: initialProjectType === 'backend' ? templateValues.openapiOutputPath : '',
    });
    if (!options.keepInitializing) {
      initializingTargetForm.value = false;
      syncTargetFormValues();
    }
  };

  /**
   * 根据表单项目 ID 同步项目详情和分支选项。
   * @param projectId 项目 ID
   * @param options 同步选项
   */
  const syncTargetProject = async (projectId: number, options: { resetPaths?: boolean } = {}) => {
    const normalizedProjectId = Number(projectId || 0);
    const source = getCurrentProjectSource();
    const currentValues = getTargetFormSnapshot();
    const selectedProject = findProject(source, normalizedProjectId);
    if (!selectedProject) {
      if (syncingProjectId.value === normalizedProjectId) {
        syncingProjectId.value = null;
      }
      return;
    }
    syncingProjectId.value = normalizedProjectId;
    try {
      const draft = createProjectDraftFromGitLab(selectedProject, source);
      applyTargetProjectDraft({ ...draft, defaultBranch: '' });
      const retainedServerId = Number(currentValues.serverId || targetForm.serverId || 0);
      targetForm.serverId = retainedServerId > 0 ? retainedServerId : undefined;
      targetForm.nginxInstanceId = Number(currentValues.nginxInstanceId || targetForm.nginxInstanceId || 0);
      syncTargetFormValues();
      const branchRequest = loadBranches(normalizedProjectId, { ensure: [draft.defaultBranch] });
      await nextTick();
      syncTargetBranchFieldState();
      await branchRequest;
      if (branchProjectId.value !== normalizedProjectId || targetForm.projectId !== normalizedProjectId || getCurrentProjectSource() !== source) return;
      const nextBranch = resolveDefaultBranch(draft.defaultBranch);
      applyTargetProjectDraft({ ...draft, defaultBranch: nextBranch });
      if (options.resetPaths !== false) {
        const selectedServer = servers.value.find((server) => server.id === Number(targetForm.serverId));
        const selectedInstance = getSelectedNginxInstance(selectedServer);
        applyTargetServerDefaults(selectedServer, draft.projectName, selectedInstance);
        await applyManagedNginxDefaults(selectedServer, selectedInstance);
      }
      await nextTick();
      syncTargetBranchFieldState();
      syncTargetNginxInstanceFieldState();
      syncTargetFormValues();
    } catch (error: any) {
      targetForm.defaultBranch = '';
      await nextTick();
      syncTargetBranchFieldState();
      syncTargetFormValues();
      message.error(getErrorMessage(error));
    } finally {
      if (syncingProjectId.value === normalizedProjectId) {
        syncingProjectId.value = null;
      }
    }
  };

  /**
   * 处理部署目标项目来源变化。
   * @param value 选中的项目来源
   */
  async function handleTargetProjectSourceChange(value?: string) {
    const nextSource = normalizeProjectSource(value);
    if (initializingTargetForm.value || !targetModalOpen.value) return;
    // 防重入：避免 onChange 回调和 watch(projectSource) 同时触发
    if (changingProjectSource) return;
    changingProjectSource = true;
    resetSearch();
    activeProjectSource.value = nextSource;
    targetForm.projectSource = nextSource;
    syncingProjectId.value = null;
    Object.assign(targetForm, {
      projectId: undefined,
      projectName: '',
      projectDescription: '',
      projectPath: '',
      repositoryUrl: '',
      defaultBranch: '',
    });
    await loadBranches(0);
    syncTargetFormValues();
    syncTargetProjectFieldState();
    syncTargetBranchFieldState();
    try {
      const projectList = await loadProjects(nextSource);
      await nextTick();
      syncTargetProjectFieldState();
      const firstProject = projectList[0];
      if (firstProject) {
        // 提前设置 syncingProjectId，阻止 watch(projectId) 重复触发 syncTargetProject
        syncingProjectId.value = firstProject.id;
        await syncTargetProject(firstProject.id);
      } else {
        syncTargetFormValues();
        syncTargetBranchFieldState();
      }
    } catch (error: any) {
      message.error(getErrorMessage(error));
    } finally {
      changingProjectSource = false;
    }
  }

  /**
   * 处理部署目标项目选择变化。
   * @param value 选中的 GitLab 项目 ID
   */
  function handleTargetProjectChange(value?: string | number) {
    const nextProjectId = Number(value || 0);
    if (initializingTargetForm.value || !targetModalOpen.value || !nextProjectId) return;
    syncingProjectId.value = nextProjectId;
    if (Number(targetForm.projectId) !== nextProjectId) {
      targetForm.projectId = nextProjectId;
    }
    void syncTargetProject(nextProjectId);
  }

  /**
   * 刷新部署目标列表。
   * @description 只请求一次全量目标（同时作为分支选项、目录占用校验的元数据），筛选在前端完成；
   * 原先有筛选时最多 3 次请求（筛选结果、全量、默认服务器重查），现固定 1 次。
   */
  const refreshTargetList = async (signal?: AbortSignal) => {
    const refreshSequence = ++targetListRefreshSequence;
    const completeTargetList = await listDeployTargets(undefined, signal);
    if (signal?.aborted || refreshSequence !== targetListRefreshSequence) return;
    allTargets.value = completeTargetList;
    const scopeKey = `${(authState?.value as any)?.accountId || ''}:${(authState?.value as any)?.teamId || ''}`;
    setCachedDeployTargets(completeTargetList, scopeKey);
    ensureTargetServerFilter();
    targetFilterForm.nginxInstanceId = resolveInstanceFilterAfterServerChange(targetFilterForm.nginxInstanceId, targetInstanceFilterOptions.value);
    const targetList = filterDeployTargets(completeTargetList, getTargetQueryParams());
    targets.value = targetList;
    startTargetRuntimePolling();
    /** 运行态独立探测，不占用中央列表恢复预算；徽章稍后更新，失败由运行态轮询退避处理。 */
    void refreshTargetRuntimeSnapshots(targetList);
    if (signal?.aborted || refreshSequence !== targetListRefreshSequence) return;
    /** 后端服务探测同样不阻塞列表，失败在目标上保留 unknown 状态和错误详情。 */
    void refreshBackendServiceStatuses(targetList);
  };

  /** 当前一轮后端服务状态探测的取消控制器，新一轮刷新开始时取消旧探测 */
  let backendStatusAbortController: AbortController | null = null;

  /**
   * 从目标服务器刷新后端服务真实状态。
   * @description 限制前端并发，新一轮刷新会取消上一轮未完成的探测；
   * 中央服务按目标缓存并合并并发请求，多人同时打开页面不会放大 SSH 次数。
   * @param sourceTargets 需要探测的目标列表
   */
  const refreshBackendServiceStatuses = async (sourceTargets: DeployTarget[]) => {
    backendStatusAbortController?.abort();
    const controller = new AbortController();
    backendStatusAbortController = controller;
    const backendTargets = sourceTargets.filter((target) => target.projectType === 'backend');
    await mapWithConcurrency(backendTargets, BACKEND_SERVICE_STATUS_CONCURRENCY, async (target) => {
      if (controller.signal.aborted) return;
      try {
        const status = await getBackendServiceStatus(target.id, { signal: controller.signal });
        if (controller.signal.aborted) return;
        Object.assign(target, {
          serviceStatus: status.status,
          serviceStatusOutput: status.output,
          serviceStatusAt: status.checkedAt,
          directUrl: status.directUrl || target.directUrl,
          nacosStatus: status.nacosStatus || target.nacosStatus,
        });
      } catch (error: any) {
        if (controller.signal.aborted) return;
        target.serviceStatus = 'unknown';
        target.serviceStatusOutput = getErrorMessage(error);
      }
    });
    if (backendStatusAbortController === controller) backendStatusAbortController = null;
  };

  /** 打开新增部署目标弹窗（已有服务器缓存时直接复用，项目/分支/后端选项并行加载） */
  const openCreateTarget = async () => {
    if (!ensureLoggedIn()) return;
    if (targetSaving.value || (targetFormLoading.value && targetModalOpen.value)) return;
    targetModalOpenSequence += 1;
    const currentSeq = targetModalOpenSequence;

    resetSearch();
    const source = hasProjectContext.value ? 'ops' : DEFAULT_PROJECT_SOURCE;
    seedEditSelection({ source, project: null, branch: null });
    const hasCachedServers = servers.value.length > 0;
    const serversFresh = isServerListFresh(servers.value.length, serversLoadedAt?.value || 0);
    const hasCachedProjects = deployProjects.value.length > 0 || hasProjectContext.value;

    // 立即打开弹窗，预先重置骨架默认值；若表单实例已预热挂载，先在隐藏态覆写再切 open=true 避免首帧闪动
    // keepInitializing=true 保证 initializingTargetForm 持续覆盖至 nextTick 之后，避免切换项目/策略时误触发业务 watcher
    resetTargetForm({ keepInitializing: true });
    const hasMountedForm = Boolean(targetFormRef.value);
    if (hasCachedServers && hasCachedProjects && hasMountedForm) {
      syncAllTargetFormFields({ overwrite: true, clearErrors: true });
    }
    targetModalOpen.value = true;
    targetFormLoading.value = !(hasCachedServers && hasCachedProjects);

    try {
      // 若服务器列表已存在缓存则不阻断，仅过期时静默刷新；无缓存时与其他依赖并行拉取
      const serverPromise = hasCachedServers
        ? (serversFresh ? Promise.resolve() : refreshServerList().catch(() => undefined))
        : refreshServerList();
      const projectPromise = loadProjects(source);
      const backendOptionsPromiseLocal = targetForm.projectType === 'backend'
        ? ensureBackendFormOptions()
        : Promise.resolve(true);

      if (hasCachedServers && hasCachedProjects) {
        // 热缓存秒开：弹窗与表单值已在当前帧同步落盘；仍需等待一次微任务让 Vue 冲刷本轮重置引发的 watcher，再释放初始化锁
        await nextTick();
        if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
        if (!hasMountedForm) {
          syncAllTargetFormFields({ overwrite: true, clearErrors: true });
        }
        initializingTargetForm.value = false;
        targetFormLoading.value = false;
        void Promise.allSettled([serverPromise, projectPromise, backendOptionsPromiseLocal]).then(() => {
          if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
          if (targetForm.projectType === 'backend') syncTargetEnvironmentFieldState();
        });
        if (targetForm.projectId) {
          const projectIdToLoad = Number(targetForm.projectId);
          void loadBranches(projectIdToLoad, { ensure: [targetForm.defaultBranch] })
            .then(() => {
              if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
              if (Number(targetForm.projectId) !== projectIdToLoad) return;
              if (!deployBranches.value.some((branch) => branch.name === targetForm.defaultBranch)) {
                targetForm.defaultBranch = resolveDefaultBranch(targetForm.defaultBranch);
                syncTargetFormValues();
              }
              syncTargetBranchFieldState();
            })
            .catch(() => undefined);
        }
        return;
      }

      // 冷启动路径：并行拉取服务器、项目与后端选项，不再串行等待
      await Promise.all([
        hasCachedServers ? Promise.resolve() : serverPromise,
        projectPromise,
        backendOptionsPromiseLocal,
      ]);
      if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
      if (!servers.value.length) {
        message.warning('请先新增独立服务器');
        targetModalOpen.value = false;
        return;
      }
      if (!deployProjects.value.length && !hasProjectContext.value) {
        message.warning('暂无可选择的平台应用，请先在平台应用列表确认应用');
        targetModalOpen.value = false;
        return;
      }
      // 数据准备就绪后，填充完整的默认表单数据（保留初始化锁直至 nextTick 冲刷完毕）
      resetTargetForm({ keepInitializing: true });
      await nextTick();
      if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
      syncAllTargetFormFields({ overwrite: true, clearErrors: true });

      // 分支加载不再阻断主弹窗释放，改为分支下拉框自身 loading 指示
      if (targetForm.projectId) {
        const projectIdToLoad = Number(targetForm.projectId);
        void loadBranches(projectIdToLoad, { ensure: [targetForm.defaultBranch] })
          .then(() => {
            if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
            if (Number(targetForm.projectId) !== projectIdToLoad) return;
            if (!deployBranches.value.some((branch) => branch.name === targetForm.defaultBranch)) {
              targetForm.defaultBranch = resolveDefaultBranch(targetForm.defaultBranch);
              syncTargetFormValues();
            }
            syncTargetBranchFieldState();
          })
          .catch(() => undefined);
      }
    } catch (error: any) {
      if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
      message.error(getErrorMessage(error));
      targetModalOpen.value = false; // 加载异常时自动关闭弹窗
    } finally {
      if (currentSeq === targetModalOpenSequence) {
        initializingTargetForm.value = false;
        targetFormLoading.value = false;
      }
    }
  };

  /** 将指定部署目标的标准编辑字段归一化写入 targetForm（先回退基础默认值，防止弹窗保活切换目标时残留旧字段）。 */
  const populateEditTargetForm = (target: DeployTarget, targetSource: DeployProjectSource) => {
    const cleanBase: Partial<DeployTargetPayload> = {
      ...createDefaultTargetForm(activeProject),
      backendTemplate: undefined,
      jdkId: undefined,
      buildJdkId: undefined,
      requiredJdkAlias: '',
      serverJavaRuntimeId: undefined,
      serviceRole: 'application',
      environmentId: undefined,
      serviceName: '',
      runtimeJavaHome: '',
      runtimeJavaVersion: '',
      serverPort: 8080,
      processMode: 'pid',
      springProfiles: '',
      externalConfigPath: '',
      jvmOptions: '',
      appArgs: '',
      stopTimeoutSeconds: 30,
      startupTimeoutSeconds: 120,
      healthCheckPath: '/actuator/health',
      nacosServerAddr: '',
      nacosConsoleUrl: '',
      nacosNamespace: '',
      nacosGroup: 'DEFAULT_GROUP',
      requireNacosRegistration: false,
      gatewayUrl: '',
      gatewayProbePath: '',
      artifactPattern: '',
      openapiCommand: '',
      openapiOutputPath: '',
    };
    Object.assign(targetForm, cleanBase, target, {
      projectSource: targetSource,
      serverName: target.nginxServerName || '_',
      applicationKind: normalizeApplicationKind(target.applicationKind),
    });
    if (targetForm.projectType === 'backend') {
      targetForm.requiredJdkAlias = parseMajorVersionFromAlias(targetForm.requiredJdkAlias);
      targetForm.backendTemplate = target.backendTemplate || detectBackendTemplateKey({
        buildCommand: target.buildCommand,
        artifactDir: target.artifactDir,
        artifactPattern: target.artifactPattern,
      });
    }
    const selectedServer = servers.value.find((server) => server.id === Number(targetForm.serverId));
    if (!targetForm.nginxInstanceId && selectedServer) {
      targetForm.nginxInstanceId = getDefaultNginxInstance(selectedServer)?.id || 0;
    }
    if (selectedServer) {
      const currentInstance = getSelectedNginxInstance(selectedServer);
      if (currentInstance?.instanceType !== 'managed') {
        targetForm.nginxSiteManaged = false;
      }
    }
  };

  /**
   * 打开编辑部署目标弹窗（0ms 秒开：直接用目标行数据与内存服务器缓存即时回填并解锁交互，
   * 运行态校验、GitLab 项目列表、分支列表及过期服务器同步均改为并行非阻断水合）。
   * @param target 部署目标
   */
  const openEditTarget = async (target: DeployTarget) => {
    if (!ensureLoggedIn()) return;
    if (!target.updatedAt) {
      message.warning('缺少部署目标配置版本，请刷新列表后重新编辑');
      return;
    }
    if (targetSaving.value || (targetFormLoading.value && targetModalOpen.value)) return;
    const cachedRuntime = getTargetRuntimeSnapshot(target);
    if (cachedRuntime?.running) {
      message.warning(`${target.projectName || '当前部署目标'}正在发布或回滚，暂不可编辑`);
      return;
    }

    targetModalOpenSequence += 1;
    const currentSeq = targetModalOpenSequence;

    resetSearch();
    activeTargetId.value = target.id;
    initialEditUpdatedAt = target.updatedAt;
    initialEditBuildMemoryMb.value = Math.min(
      Math.max(0, Math.floor(Number(target.buildMemoryMb ?? 0) || 0)),
      65536
    );
    initializingTargetForm.value = true;
    const targetSource = normalizeProjectSource(target.projectSource);
    initialEditBranch = { projectId: target.projectId, projectSource: targetSource, defaultBranch: target.defaultBranch };
    activeProjectSource.value = targetSource;

    // 1. 立即用行内数据向项目与分支下拉框注入秒开种子，0ms 即可正确回显名称而非数字 ID
    seedEditSelection({
      source: targetSource,
      project: buildSeedProjectFromTarget(target),
      branch: buildSeedBranchFromTarget(target.defaultBranch),
    });
    populateEditTargetForm(target, targetSource);

    const hasCachedServers = servers.value.length > 0;
    const serversFresh = isServerListFresh(servers.value.length, serversLoadedAt?.value || 0);
    // 若表单实例已完成静默预热或已保活挂载，先在 display:none 隐藏态一次性覆写表单值，
    // 再切换 open=true，确保首帧呈现即完整数据且零动画期布局抖动
    const hasMountedForm = Boolean(targetFormRef.value);
    if (hasCachedServers && hasMountedForm) {
      syncAllTargetFormFields({ overwrite: true, clearErrors: true });
    }
    targetModalOpen.value = true;
    // 已有服务器列表缓存时不展示全屏阻塞遮罩，弹窗立即完全可交互
    targetFormLoading.value = !hasCachedServers;

    // 2. 并行发起远端运行态复检（不阻塞开窗；若确实并发运行中则自动提示并关闭；保存前也会再次复检）
    const idlePromise = ensureTargetIdle(target, '编辑');
    void idlePromise.then((idle) => {
      if (!idle && currentSeq === targetModalOpenSequence && targetModalOpen.value) {
        targetModalOpen.value = false;
      }
    });

    // 3. 后台并行水合项目列表、分支列表、后端环境选项与过期服务器列表（彻底消除 5 步串行瀑布）
    const hydrateAuxiliaryOptions = () => {
      // GitLab 默认项目列表：命中 10 分钟缓存直接 0ms 返回；未命中时使用 simple=true 后台静默拉取
      void loadProjects(targetSource)
        .then(() => {
          if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
          syncTargetProjectFieldState();
        })
        .catch(() => undefined);

      // 当前项目分支列表：命中 60 秒缓存 0ms 返回；未命中时仅分支下拉框自身展示 loading
      if (target.projectId) {
        void loadBranches(Number(target.projectId), { ensure: [target.defaultBranch] })
          .then(() => {
            if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
            syncTargetBranchFieldState();
          })
          .catch(() => undefined);
      }

      // 后端部署目标：按需并行拉取本机 JDK 与共享环境列表
      if (target.projectType === 'backend') {
        void ensureBackendFormOptions()
          .then(() => {
            if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
            syncTargetEnvironmentFieldState();
          })
          .catch(() => undefined);
      }

      // 服务器缓存超过 60 秒时后台静默更新，不打断用户编辑
      if (hasCachedServers && !serversFresh) {
        void refreshServerList()
          .then(() => {
            if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
            syncTargetServerFieldState();
            syncTargetNginxInstanceFieldState();
            syncTargetNginxSiteManagedState();
          })
          .catch(() => undefined);
      }
    };

    try {
      if (!hasCachedServers) {
        await refreshServerList();
        if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
        populateEditTargetForm(target, targetSource);
      }

      // 无论是否已预热，都必须等待一次 nextTick 让本轮 populateEditTargetForm 变更触发的所有 Vue watcher
      // （如 uploadStrategy 共享根切换二次确认、serverId/projectType 联动等）在 initializingTargetForm=true 下冲刷完毕，
      // 严禁在同步帧直接释放锁导致切换编辑另一条数据时误弹“切换上传策略提示”
      await nextTick();
      if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
      if (!hasCachedServers || !hasMountedForm) {
        syncAllTargetFormFields({ overwrite: true, clearErrors: true });
      }
      initializingTargetForm.value = false;
      targetFormLoading.value = false;
      // 将后台辅助网络请求延后一帧，避免与弹窗首帧绘制争抢主线程与 WebView 连接
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => {
          if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
          hydrateAuxiliaryOptions();
        });
      } else {
        hydrateAuxiliaryOptions();
      }
    } catch (error: any) {
      if (currentSeq !== targetModalOpenSequence || !targetModalOpen.value) return;
      message.error(getErrorMessage(error));
      targetModalOpen.value = false;
    } finally {
      if (currentSeq === targetModalOpenSequence) {
        initializingTargetForm.value = false;
        targetFormLoading.value = false;
      }
    }
  };

  /** 使用仓库中的 POM、bootstrap 和 smart-doc 配置回填后端目标。 */
  const inspectActiveBackendTarget = async () => {
    const targetId = activeTargetId.value;
    const session = targetModalOpenSequence;
    if (!targetId) {
      message.info('请先保存部署目标，再检测仓库配置');
      return;
    }
    const saved = allTargets.value.find((target) => target.id === targetId) ?? targets.value.find((target) => target.id === targetId);
    const draft = getTargetFormSnapshot();
    if (!saved || saved.projectId !== draft.projectId || saved.repositoryUrl !== draft.repositoryUrl) {
      message.info('请先保存新的仓库关联，再检测项目配置');
      return;
    }
    const isCurrent = () => session === targetModalOpenSequence && targetModalOpen.value &&
      targetForm.projectId === draft.projectId && targetForm.defaultBranch === draft.defaultBranch;
    await ensureBackendFormOptions();
    if (!isCurrent()) return;
    targetFormLoading.value = true;
    try {
      const inspection = await inspectBackendTarget(
        targetId,
        draft.defaultBranch,
        String(authState?.value?.token || '')
      );
      if (!isCurrent()) return;
      const matchedJdk = jdks.value.find((jdk) => jdk.status === 'available' && Number(jdk.majorVersion) === Number(inspection.javaMajorVersion));
      const detectedTemplate: BackendTemplateKey = inspection.starterModule
        ? (inspection.starterModule === 'valuation-outsourced-starter' ? 'yss-valuation-outsourced' : 'maven-multi-module-starter')
        : 'spring-boot-single-jar';

      Object.assign(targetForm, {
        backendTemplate: detectedTemplate,
        serviceName: inspection.applicationName || targetForm.serviceName,
        serverPort: inspection.serverPort || targetForm.serverPort,
        healthCheckPath: inspection.healthCheckPath || targetForm.healthCheckPath,
        buildCommand: inspection.buildCommand || targetForm.buildCommand,
        artifactDir: inspection.artifactPattern || targetForm.artifactDir,
        artifactPattern: inspection.artifactPattern || targetForm.artifactPattern,
        openapiCommand: inspection.openapiCommand || targetForm.openapiCommand,
        openapiOutputPath: inspection.openapiOutputPath || targetForm.openapiOutputPath,
        buildJdkId: matchedJdk?.id || targetForm.buildJdkId,
        runtimeJavaVersion: inspection.javaMajorVersion ? String(inspection.javaMajorVersion) : targetForm.runtimeJavaVersion,
      });
      syncTargetFormValues();
      message.success(matchedJdk ? `检测完成，已匹配 Java ${inspection.javaMajorVersion}` : `检测完成，请配置 Java ${inspection.javaMajorVersion} 构建 JDK`);
    } catch (error: any) {
      if (isCurrent()) message.error(getErrorMessage(error));
    } finally {
      if (session === targetModalOpenSequence) targetFormLoading.value = false;
    }
  };

  /** 保存部署目标 */
  const saveTarget = async () => {
    if (!ensureLoggedIn()) return;
    if (!targetModalOpen.value || targetFormLoading.value || targetSaving.value || branchLoading.value || syncingProjectId.value) return;
    if (!targetFormRef.value?.submit) return;
    const session = targetModalOpenSequence;
    const targetId = activeTargetId.value;
    const isCurrent = () => session === targetModalOpenSequence && targetModalOpen.value && activeTargetId.value === targetId;
    targetSaving.value = true;
    let submittedValues: DeployTargetPayload;
    try {
      submittedValues = await targetFormRef.value.submit() as DeployTargetPayload;
    } catch {
      /** Formily 会在字段旁展示客户端校验反馈。 */
      if (isCurrent()) targetSaving.value = false;
      return;
    }
    if (!isCurrent()) return;
    let payload: DeployTargetPayload = { ...targetForm, ...submittedValues };
    const editing = targetId !== null;

    const finishSaveSuccess = async (savedTarget: DeployTarget, payloadToUse: DeployTargetPayload, isEditing: boolean) => {
      if (isCurrent()) {
        targetSaving.value = false;
        targetModalOpen.value = false;
      }
      invalidateDeployRootServerOptionsCache(Number(payloadToUse.serverId || savedTarget.serverId || 0) || undefined);
      let refreshError: unknown;
      try {
        await refreshActiveTab({ force: true });
      } catch (error) {
        refreshError = error;
      }
      const isManagedTarget = Boolean(payloadToUse.projectType !== 'backend' && payloadToUse.nginxSiteManaged);
      const hint = isManagedTarget ? '，点击更新站点配置使其生效' : '';
      const persistedLabel = isEditing ? `部署目标已更新${hint}` : `部署目标已新增${hint}`;
      if (refreshError) {
        message.warning(`${persistedLabel}，但列表刷新失败：${getErrorMessage(refreshError)}。请手动刷新查看最新配置`);
      } else {
        message.success(persistedLabel);
      }
    };

    try {
      const values = submittedValues;
      const installCommand = normalizeCommandText(values.installCommand ?? targetForm.installCommand);
      const buildCommand = normalizeCommandText(values.buildCommand ?? targetForm.buildCommand);
      const resolvedBuildMemoryMb = resolveTargetSaveBuildMemoryMb({
        isEditing: editing,
        initialBuildMemoryMb: initialEditBuildMemoryMb.value,
        currentBuildMemoryMb: values.buildMemoryMb ?? targetForm.buildMemoryMb,
      });
      const isBackend = (values.projectType || targetForm.projectType) === 'backend';
      const resolvedApplicationKind = isBackend
        ? ''
        : normalizeApplicationKind(values.applicationKind ?? targetForm.applicationKind);
      payload = {
        ...targetForm,
        ...values,
        projectSource: normalizeProjectSource(values.projectSource || targetForm.projectSource),
        envName: editing ? targetForm.envName : TEST_ENV_NAME,
        expectedUpdatedAt: editing ? initialEditUpdatedAt : undefined,
        applicationKind: resolvedApplicationKind,
        enableNginxTest: Boolean(values.enableNginxTest ?? targetForm.enableNginxTest),
        enableNginxReload: Boolean(values.enableNginxReload ?? targetForm.enableNginxReload),
        uploadStrategy: values.uploadStrategy || targetForm.uploadStrategy || DEFAULT_UPLOAD_STRATEGY,
        backupKeepCount: values.backupKeepCount ?? null,
        backupMaxSizeMb: values.backupMaxSizeMb ?? null,
        backupTtlDays: values.backupTtlDays ?? null,
        hashedAssetDirs: String(values.hashedAssetDirs ?? targetForm.hashedAssetDirs ?? '').trim(),
        installCommand,
        buildCommand,
        buildMemoryMb: resolvedBuildMemoryMb,
      };
      if (resolvedBuildMemoryMb === undefined) {
        delete (payload as Partial<DeployTargetPayload>).buildMemoryMb;
      }
      if (!payload.projectId || !payload.projectName || !payload.repositoryUrl) {
        message.warning(payload.projectSource === 'gitlab' ? '请选择 GitLab 仓库' : '请选择平台应用');
        return;
      }
      if (!String(payload.defaultBranch || '').trim()) {
        message.warning('请选择部署分支');
        return;
      }
      const preservesSavedBranch = Boolean(editing && initialEditBranch &&
        Number(initialEditBranch.projectId) === Number(payload.projectId) &&
        initialEditBranch.projectSource === payload.projectSource && initialEditBranch.defaultBranch === payload.defaultBranch);
      if (!preservesSavedBranch && (branchProjectId.value !== Number(payload.projectId) ||
        !deployBranches.value.some((branch) => branch.name === payload.defaultBranch))) {
        message.warning('请选择已加载的有效部署分支');
        return;
      }
      if (!isBackend && !payload.installCommand) {
        message.warning('请填写安装命令');
        return;
      }
      if (!payload.buildCommand) {
        message.warning('请填写构建命令');
        return;
      }
      if (!payload.serverId) {
        message.warning('请选择部署服务器');
        return;
      }
      const selectedServer = servers.value.find((server) => server.id === Number(payload.serverId));
      if (!selectedServer) {
        message.warning('部署服务器不存在，请先新增或重新选择独立服务器');
        return;
      }
      const selectedInstance = selectedServer.nginxInstances?.find((instance) => instance.id === Number(payload.nginxInstanceId));
      if (!isBackend && !selectedInstance) {
        message.warning('请选择 Nginx 实例');
        return;
      }
      if (
        !String(payload.deployRoot || '')
          .trim()
          .startsWith('/')
      ) {
        message.warning('部署根目录必须使用服务器绝对路径');
        return;
      }
      if (!isBackend) {
        const normalizedDeployRoot = normalizeDeployRoot(payload.deployRoot);
        const occupiedTarget = (allTargets.value.length ? allTargets.value : targets.value).find((target) => (
          Number(target.id) !== Number(activeTargetId.value || 0)
          && Number(target.serverId) === Number(payload.serverId)
          && target.projectType !== 'backend'
          && normalizeDeployRoot(target.deployRoot) === normalizedDeployRoot
        ));
        if (occupiedTarget) {
          message.warning(`部署根目录已被 ${occupiedTarget.projectName}（${occupiedTarget.defaultBranch}）使用，请选择其他目录`);
          return;
        }
        payload.deployRoot = normalizedDeployRoot;
      }
      if (!isBackend &&
        !String(payload.nginxConfPath || '')
          .trim()
          .startsWith('/')
      ) {
        message.warning('Nginx 配置文件路径必须使用服务器绝对路径');
        return;
      }
      const targetServer = servers.value.find((item) => item.id === Number(payload.serverId));
      const targetInstance = getSelectedNginxInstance(targetServer);
      const isManagedInstance = Boolean(targetInstance?.instanceType === 'managed');
      if (!isManagedInstance) {
        payload.nginxSiteManaged = false;
      }
      if (!isBackend && payload.nginxSiteManaged && (!Number.isInteger(Number(payload.listenPort)) || Number(payload.listenPort) < 1 || Number(payload.listenPort) > 65535)) {
        message.warning('托管站点监听端口必须在 1-65535 之间');
        return;
      }
      if (!isBackend) {
        const shouldProceed = await confirmIfConflict(
          {
            id: targetId,
            serverId: payload.serverId,
            nginxInstanceId: payload.nginxInstanceId,
            nginxServerName: payload.serverName,
            listenPort: payload.listenPort,
            projectType: payload.projectType,
          },
          allTargets.value.length ? allTargets.value : targets.value
        );
        if (!shouldProceed) {
          targetSaving.value = false;
          return;
        }
      }
      if (isBackend) {
        if (!jdks.value.length) {
          await ensureBackendFormOptions();
        }
        if (payload.processMode === 'legacy') {
          message.warning('历史自定义启停命令已停用，请选择 PID 脚本或 systemd');
          return;
        }
        payload.needsReview = false;
        payload.stopCommand = '';
        payload.startCommand = '';
        if (!payload.requiredJdkAlias) {
          message.warning('请选择本机构建 Java 版本');
          return;
        }
        let matchedLocal = jdks.value.find(jdk => 
          jdk.status === 'available' && 
          String(jdk.majorVersion) === String(payload.requiredJdkAlias)
        );
        if (!matchedLocal) {
          matchedLocal = jdks.value.find(jdk => 
            String(jdk.majorVersion) === String(payload.requiredJdkAlias)
          );
        }
        if (matchedLocal) {
          /** 自动绑定本机匹配的可用 JDK ID，确保后端校验通过 */
          payload.buildJdkId = matchedLocal.id;
          payload.jdkId = matchedLocal.id;
        }
        if (!String(payload.runtimeJavaHome || '').trim().startsWith('/')) {
          message.warning('服务器运行 JAVA_HOME 必须使用绝对路径');
          return;
        }
        const port = Number(payload.serverPort || 0);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          message.warning('服务端口必须在 1-65535 之间');
          return;
        }
        payload.artifactPattern = String(payload.artifactPattern || payload.artifactDir || '').trim();
        if (!payload.artifactPattern) {
          message.warning('请填写 Jar 产物匹配规则');
          return;
        }
      }
      if (targetId !== null) {
        const currentTarget = targets.value.find((target) => target.id === targetId);
        if (!(await ensureTargetIdle(
          currentTarget || {
            id: targetId,
            projectName: payload.projectName,
            projectType: payload.projectType || 'frontend',
          },
          '保存配置'
        ))) return;
      }

      if (!isCurrent()) return;
      const savedTarget = targetId !== null
        ? await updateDeployTarget(targetId, payload)
        : await createDeployTarget(payload);
      await finishSaveSuccess(savedTarget, payload, editing);
    } catch (error: any) {
      if (!isCurrent()) return;
      if (!editing && isDuplicateDeployTargetError(error)) {
        const conflictTargetId = getDuplicateDeployTargetId(error);
        const latestTargets = await listDeployTargets().catch(() => []);
        if (!isCurrent()) return;
        if (latestTargets.length) allTargets.value = latestTargets;
        const existingTarget = findDuplicateDeployTarget(
          latestTargets,
          { ...targetForm, ...submittedValues },
          conflictTargetId
        );
        if (existingTarget) {
          targetModalOpen.value = false;
          targetSaving.value = false;
          await nextTick();
          message.info('检测到该部署目标已经保存，已切换到现有目标编辑，不会重复创建');
          await openEditTarget(existingTarget);
          return;
        }
        message.warning(conflictTargetId
          ? `部署目标 #${conflictTargetId} 已存在，请刷新列表后编辑该目标`
          : '部署目标已经存在，请刷新列表并编辑已有目标');
        return;
      }
      if (
        error?.response?.data?.code === 'DEPLOY_ROOT_RISK_CONFIRM_REQUIRED' ||
        error?.code === 'DEPLOY_ROOT_RISK_CONFIRM_REQUIRED'
      ) {
        const reason =
          error?.response?.data?.error ||
          error?.response?.data?.message ||
          error?.message ||
          '该部署根目录属于较浅路径，可能存在安全风险。';
        Modal.confirm({
          title: '部署目录风险提示',
          icon: h(ExclamationCircleOutlined),
          content: h('div', { style: 'white-space: pre-wrap' }, `${reason}\n\n是否已知晓风险并继续保存？`),
          okText: '已知晓风险，继续保存',
          cancelText: '取消',
          onOk: async () => {
            if (!isCurrent() || targetSaving.value) return;
            targetSaving.value = true;
            try {
              const retryPayload = { ...payload, deployRootRiskConfirmed: true };
              const savedTarget = targetId !== null
                ? await updateDeployTarget(targetId, retryPayload)
                : await createDeployTarget(retryPayload);
              await finishSaveSuccess(savedTarget, retryPayload, editing);
            } catch (retryError: any) {
              message.error(getErrorMessage(retryError));
            } finally {
              if (isCurrent()) targetSaving.value = false;
            }
          },
        });
        return;
      }
      message.error(getErrorMessage(error));
    } finally {
      if (isCurrent()) targetSaving.value = false;
    }
  };

  /**
   * 删除部署目标。
   * @param target 部署目标
   */
  const deleteTarget = async (target: DeployTarget) => {
    if (!ensureLoggedIn()) return;
    if (!(await ensureTargetIdle(target, '删除'))) return;
    await deleteDeployTarget(target.id, target.projectName);
    invalidateDeployRootServerOptionsCache(Number(target.serverId || 0) || undefined);
    message.success('部署目标已删除');
    await refreshActiveTab({ force: true });
  };

  // 冲突差异对比弹窗状态
  const conflictModalOpen = ref(false);
  const conflictTarget = ref<DeployTarget | null>(null);
  const conflictData = ref<{
    path: string;
    currentContent: string;
    generatedContent: string;
    currentSha256: string;
    reason?: string;
  } | null>(null);
  const conflictLoading = ref(false);

  /** 确认通过 Diff 对比弹窗覆盖接管配置 */
  const handleConfirmConflictOverwrite = async (expectedSha256: string) => {
    if (!conflictTarget.value) return;
    conflictLoading.value = true;
    try {
      await syncNginxSite(conflictTarget.value.id, {
        force: true,
        expectedSha256,
      });
      message.success('已安全备份并成功覆盖接管站点配置');
      conflictModalOpen.value = false;
      conflictTarget.value = null;
      conflictData.value = null;
      await refreshActiveTab({ force: true });
    } catch (err: any) {
      const errResp = err?.response?.data;
      if (errResp?.code === 'NGINX_SITE_CONFLICT' && errResp?.data) {
        message.warning(errResp.message || '远程配置文件已发生并发改动，已刷新最新差异');
        conflictData.value = errResp.data;
      } else {
        message.error(getErrorMessage(err));
      }
    } finally {
      conflictLoading.value = false;
    }
  };

  /**
   * 同步托管 Nginx 站点配置。
   * @param target 部署目标
   */
  const syncTargetSite = async (target: DeployTarget) => {
    if (!ensureLoggedIn()) return;
    if (!(await ensureTargetIdle(target, '更新站点配置'))) return;
    try {
      await syncNginxSite(target.id);
      message.success('更新托管 Nginx 站点配置成功');
      await refreshActiveTab({ force: true });
    } catch (error: any) {
      const responseData = error?.response?.data;
      if (error?.status === 409 || error?.response?.status === 409 || responseData?.code === 'NGINX_SITE_CONFLICT') {
        conflictTarget.value = target;
        conflictData.value = responseData?.data || null;
        conflictModalOpen.value = true;
        return;
      }
      message.error(getErrorMessage(error));
    }
  };

  /**
   * 执行后端服务启停操作。
   * @param target 后端部署目标
   * @param action 服务动作
   */
  const runTargetServiceAction = async (target: DeployTarget, action: 'start' | 'stop' | 'restart') => {
    if (!ensureLoggedIn()) return;
    if (!(await ensureTargetIdle(target, action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'))) return;
    try {
      target.serviceStatus = action === 'stop' ? 'stopping' : 'starting';
      const status = await runBackendServiceAction(target.id, action);
      Object.assign(target, {
        serviceStatus: status.status,
        serviceStatusOutput: status.output,
        serviceStatusAt: status.checkedAt,
      });
      message.success(`服务${action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'}完成`);
    } catch (error: any) {
      target.serviceStatus = 'error';
      target.serviceStatusOutput = getErrorMessage(error);
      message.error(getErrorMessage(error));
    }
  };

  /** 刷新当前后端服务日志。 */
  const refreshTargetServiceLogs = async () => {
    const target = serviceLogTarget.value;
    if (!target) return;
    const sequence = ++serviceLogSequence;
    serviceLogLoading.value = true;
    try {
      const result = await getBackendServiceLogs(target.id, 1000);
      if (sequence === serviceLogSequence && serviceLogOpen.value) serviceLogContent.value = result.content || '暂无服务日志';
    } catch (error: any) {
      if (sequence !== serviceLogSequence || !serviceLogOpen.value) return;
      serviceLogContent.value = getErrorMessage(error);
      message.error(serviceLogContent.value);
    } finally {
      if (sequence === serviceLogSequence) serviceLogLoading.value = false;
    }
  };

  /**
   * 打开后端服务日志抽屉。
   * @param target 后端部署目标
   */
  const openTargetServiceLogs = async (target: DeployTarget) => {
    if (!ensureLoggedIn()) return;
    serviceLogTarget.value = target;
    serviceLogContent.value = '';
    serviceLogOpen.value = true;
    await refreshTargetServiceLogs();
  };

  /** 本地即时应用当前筛选条件（0ms 过滤内存全量列表，避免下拉切换触发整页网络重拉闪烁） */
  const applyLocalTargetFilter = () => {
    ensureTargetServerFilter();
    targetFilterForm.nginxInstanceId = resolveInstanceFilterAfterServerChange(
      targetFilterForm.nginxInstanceId,
      targetInstanceFilterOptions.value
    );
    const filteredList = filterDeployTargets(allTargets.value, getTargetQueryParams());
    targets.value = filteredList;
    /** 运行态确认由 useTargetRuntime 监听可见目标变化后自动补请求；后端服务状态没有这层监听，这里只补探测从未探测过的后端目标。 */
    const unprobedBackendTargets = filteredList.filter((target) => target.projectType === 'backend' && !target.serviceStatusAt);
    if (unprobedBackendTargets.length) void refreshBackendServiceStatuses(unprobedBackendTargets);
  };

  /** 按当前筛选条件查询部署目标（下拉切换走 0ms 本地筛选；主动点击「查询」可传 forceRefresh 刷新远端） */
  const handleTargetFilterSearch = async (options?: { forceRefresh?: boolean }) => {
    if (allTargets.value.length > 0 && !options?.forceRefresh) {
      applyLocalTargetFilter();
      return;
    }
    await refreshActiveTab({ force: true });
  };

  /** 重置部署目标筛选条件 */
  const handleTargetFilterReset = async () => {
    Object.assign(targetFilterForm, { projectKeyword: '', branch: undefined, serverId: getDefaultTargetServerFilter(), nginxInstanceId: undefined });
    if (allTargets.value.length > 0) {
      applyLocalTargetFilter();
      void refreshActiveTab({ silent: true }).catch(() => undefined);
      return;
    }
    await refreshActiveTab({ force: true });
  };

  /** 清空部署目标数据和临时态 */
  const clearTargetData = () => {
    targetListRefreshSequence += 1;
    targetModalOpenSequence += 1;
    managedDefaultsSequence += 1;
    serviceLogSequence += 1;
    serviceLogOpen.value = false;
    serviceLogLoading.value = false;
    serviceLogTarget.value = null;
    serviceLogContent.value = '';
    targetSaving.value = false;
    backendOptionsLoaded = false;
    backendOptionsPromise = null;
    clearDeployRootRecommendationCache();
    clearProjectOptionsCache();
    stopTargetRuntimePolling();
    cancelPendingRequests();
    backendStatusAbortController?.abort();
    backendStatusAbortController = null;
    targets.value = [];
    allTargets.value = [];
    targetRuntimeSnapshots.value = {};
    targetRuntimeLoading.value = false;
    Object.assign(targetFilterForm, { projectKeyword: activeProject?.projectName || '', branch: undefined, serverId: undefined, nginxInstanceId: undefined });
    activeTargetId.value = null;
    nginxTargetId.value = null;
    targetModalOpen.value = false;
    targetFormLoading.value = false;
  };

  /**
   * 清洗多行命令文本。
   * @param commandText 原始命令文本
   * @returns 去空行后的命令文本
   */
  function normalizeCommandText(commandText?: string): string {
    return String(commandText || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .join('\n');
  }

  watch(
    () => targetForm.serverId,
    (serverId, oldServerId) => {
      if (!serverId || initializingTargetForm.value || !targetModalOpen.value || targetFormLoading.value) return;
      if (oldServerId && Number(oldServerId) !== Number(serverId) && targetForm.projectType === 'backend') {
        targetForm.serverJavaRuntimeId = undefined;
        targetForm.runtimeJavaHome = '';
        targetForm.runtimeJavaVersion = '';
      }
      const server = servers.value.find((item) => item.id === Number(serverId));
      if (!server) return;
      const nextInstance = getDefaultNginxInstance(server);
      targetForm.nginxInstanceId = nextInstance?.id || 0;
      applyTargetServerDefaults(server, targetForm.projectName, nextInstance);
      void applyManagedNginxDefaults(server, nextInstance);
      syncTargetNginxInstanceFieldState();
      syncTargetNginxSiteManagedState();
      syncTargetFormValues();
    }
  );

  watch(
    () => targetForm.nginxInstanceId,
    (nginxInstanceId, oldNginxInstanceId) => {
      if (initializingTargetForm.value || !targetModalOpen.value || targetFormLoading.value || !nginxInstanceId || nginxInstanceId === oldNginxInstanceId) return;
      const server = servers.value.find((item) => item.id === Number(targetForm.serverId));
      const instance = getSelectedNginxInstance(server);
      applyTargetServerDefaults(server, targetForm.projectName, instance);
      void applyManagedNginxDefaults(server, instance);
      syncTargetNginxSiteManagedState();
    }
  );

  watch(
    () => targetForm.projectId,
    (projectId, oldProjectId) => {
      if (initializingTargetForm.value || !targetModalOpen.value || targetFormLoading.value || !projectId || projectId === oldProjectId) return;
      if (syncingProjectId.value === Number(projectId)) return;
      void syncTargetProject(Number(projectId));
    },
    { flush: 'sync' }
  );

  watch([projectOptions, projectLoading], () => {
    if (targetModalOpen.value && !initializingTargetForm.value) syncTargetProjectFieldState();
  });

  watch([branchOptions, branchLoading], () => {
    if (targetModalOpen.value && !initializingTargetForm.value) syncTargetBranchFieldState();
  });

  watch(targetServerFilterOptions, () => {
    if (targetModalOpen.value && !initializingTargetForm.value) syncTargetServerFieldState();
  });

  watch(targetNginxInstanceOptions, () => {
    if (targetModalOpen.value && !initializingTargetForm.value) {
      runInTargetFormBatch(() => {
        syncTargetNginxInstanceFieldState();
        syncTargetNginxSiteManagedState();
      });
    }
  });

  watch(
    () => targetForm.nginxSiteManaged,
    () => {
      if (targetModalOpen.value && !initializingTargetForm.value) syncTargetNginxSiteManagedState();
    }
  );

  watch(
    () => targetForm.applicationKind,
    () => {
      if (targetModalOpen.value && !initializingTargetForm.value) syncTargetNginxSiteManagedState();
    }
  );

  /**
   * 托管且由平台管理站点时，监听端口是主字段：用户改监听端口后，访问地址里的端口跟着改。
   * 只在访问地址原本和上一个有效监听端口一致时改写（见 syncVisitUrlWithListenPort），
   * 反过来访问地址变了绝不覆盖监听端口；已有实例两边各自独立，靠表单提示手动同步。
   */
  let lastValidListenPort: number | null = null;
  watch(
    () => targetForm.listenPort,
    (nextPort) => {
      const normalizedNext = normalizeListenPort(nextPort);
      if (initializingTargetForm.value || !targetModalOpen.value || targetFormLoading.value) {
        lastValidListenPort = normalizedNext;
        return;
      }
      const previousPort = lastValidListenPort;
      if (normalizedNext === null) return;
      lastValidListenPort = normalizedNext;
      if (targetForm.projectType === 'backend' || !targetForm.nginxSiteManaged) return;
      const server = servers.value.find((item) => item.id === Number(targetForm.serverId));
      if (getSelectedNginxInstance(server)?.instanceType !== 'managed') return;
      const currentVisitUrl = String(targetForm.visitUrl || '');
      const nextVisitUrl = syncVisitUrlWithListenPort(currentVisitUrl, previousPort, normalizedNext);
      if (nextVisitUrl === currentVisitUrl) return;
      targetForm.visitUrl = nextVisitUrl;
      withSuppressedFormEcho(() => {
        targetFormRef.value?.setValues?.({ visitUrl: nextVisitUrl });
      });
    }
  );

  watch(targetFormRef, (newRef) => {
    if (newRef && targetModalOpen.value) {
      syncAllTargetFormFields({ overwrite: true, clearErrors: true });
    }
  });

  watch(targetModalOpen, (isOpen) => {
    if (!isOpen) {
      targetModalOpenSequence += 1;
      activeTargetId.value = null;
      targetSaving.value = false;
      targetFormLoading.value = false;
      initializingTargetForm.value = false;
    }
  }, { flush: 'sync' });

  watch(() => [activeProject?.projectId, activeProject?.projectPath], () => {
    Object.assign(targetFilterForm, { projectKeyword: activeProject?.projectName || '', branch: undefined, serverId: undefined, nginxInstanceId: undefined });
    applyLocalTargetFilter();
  });

  watch(
    () => targetForm.projectType,
    (newType, oldType) => {
      if (initializingTargetForm.value || !targetModalOpen.value || newType === oldType) return;

      const server = servers.value.find((item) => item.id === Number(targetForm.serverId));

      if (newType === 'backend') {
        void ensureBackendFormOptions().then(async () => {
          await nextTick();
          if (!targetModalOpen.value || targetForm.projectType !== 'backend') return;
          syncTargetEnvironmentFieldState();
        });

        if (targetForm.projectSource !== 'gitlab') {
          void handleTargetProjectSourceChange('gitlab');
        }
        const recommendedTemplate = (targetForm.backendTemplate as BackendTemplateKey) || recommendTemplateForProject(targetForm.projectName);
        targetForm.backendTemplate = recommendedTemplate;
        const templateValues = resolveBackendTemplateValues(recommendedTemplate, targetForm.projectName);

        if (targetForm.installCommand === DEFAULT_INSTALL_COMMAND) {
          targetForm.installCommand = DEFAULT_BACKEND_INSTALL_COMMAND;
        }
        if (targetForm.buildCommand === DEFAULT_BUILD_COMMAND) {
          targetForm.buildCommand = templateValues.buildCommand;
        }
        targetForm.serviceRole ||= 'application';
        targetForm.serviceName ||= targetForm.projectName;
        targetForm.serverPort ||= templateValues.serverPort;
        targetForm.processMode = targetForm.processMode === 'systemd' ? 'systemd' : 'pid';
        targetForm.stopTimeoutSeconds ||= 30;
        targetForm.startupTimeoutSeconds ||= 120;
        targetForm.healthCheckPath ||= templateValues.healthCheckPath;
        targetForm.artifactDir ||= templateValues.artifactPattern;
        targetForm.artifactPattern ||= targetForm.artifactDir;
        targetForm.openapiCommand ||= templateValues.openapiCommand;
        targetForm.openapiOutputPath ||= templateValues.openapiOutputPath;

        // 算出当前服务器对应的前端默认部署根目录
        const defaultFrontDeployRoot = server
          ? createTargetServerDefaults(
              server,
              targetForm.projectName,
              applyProjectTemplate,
              getSelectedNginxInstance(server),
              {
                projectName: targetForm.projectName,
                projectDescription: targetForm.projectDescription || '',
              },
              allTargets.value.length ? allTargets.value : targets.value
            ).deployRoot
          : '';

        if (!targetForm.deployRoot || targetForm.deployRoot === defaultFrontDeployRoot || targetForm.deployRoot.includes('frontend')) {
          const backendRoot = String(server?.defaultBackendRoot || '').replace(/\/+$/, '');
          const serviceDir = String(targetForm.serviceName || targetForm.projectName).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
          targetForm.deployRoot = backendRoot && serviceDir ? `${backendRoot}/${serviceDir}` : '';
        }
      } else {
        if (targetForm.installCommand === DEFAULT_BACKEND_INSTALL_COMMAND) {
          targetForm.installCommand = DEFAULT_INSTALL_COMMAND;
        }
        if (targetForm.buildCommand === DEFAULT_BACKEND_BUILD_COMMAND) {
          targetForm.buildCommand = DEFAULT_BUILD_COMMAND;
        }

        /** 从后端切回前端时清空后端默认目录，由前端智能推荐重新接管。 */
        const backendRoot = String(server?.defaultBackendRoot || '').replace(/\/+$/, '');
        if (backendRoot && (targetForm.deployRoot === backendRoot || targetForm.deployRoot.startsWith(`${backendRoot}/`))) {
          targetForm.deployRoot = '';
        }
      }
      syncTargetProjectSourceFieldState();
      syncTargetFormValues();
    }
  );

  watch(
    () => targetForm.backendTemplate,
    (newTemplate, oldTemplate) => {
      if (initializingTargetForm.value || !targetModalOpen.value || targetForm.projectType !== 'backend') return;
      if (!newTemplate || newTemplate === oldTemplate || newTemplate === 'custom') return;

      const templateValues = resolveBackendTemplateValues(newTemplate as BackendTemplateKey, targetForm.projectName);
      targetForm.buildCommand = templateValues.buildCommand;
      targetForm.artifactDir = templateValues.artifactPattern;
      targetForm.artifactPattern = templateValues.artifactPattern;
      targetForm.openapiCommand = templateValues.openapiCommand;
      targetForm.openapiOutputPath = templateValues.openapiOutputPath;
      targetForm.serverPort = templateValues.serverPort;
      targetForm.healthCheckPath = templateValues.healthCheckPath;
      syncTargetFormValues();
    }
  );

  watch(
    () => targetForm.deployRoot,
    () => {
      if (initializingTargetForm.value || !targetModalOpen.value || targetForm.projectType === 'backend') return;
      if (!activeTargetId.value) {
        const server = servers.value.find((item) => item.id === Number(targetForm.serverId));
        const instance = getSelectedNginxInstance(server);
        const isShared = isSharedDeployRoot({
          target: targetForm,
          allServerTargets: allTargets.value.filter((t) => Number(t.serverId) === Number(targetForm.serverId)),
          nginxInstance: instance,
        });
        if (isShared && targetForm.uploadStrategy !== 'overlayKeepAssets') {
          const previousStrategy = targetForm.uploadStrategy;
          targetForm.uploadStrategy = 'overlayKeepAssets';
          syncTargetFormValues();
          if (previousStrategy === 'cleanReplace') {
            message.info('检测到共享目录，已自动推荐切换为覆盖上传（保留旧资源）');
          }
        }
      }
      syncUploadStrategySharedNotice();
    }
  );

  watch(
    () => targetForm.uploadStrategy,
    (newVal, oldVal) => {
      if (initializingTargetForm.value || !targetModalOpen.value || targetForm.projectType === 'backend') return;
      if (newVal === 'cleanReplace' && oldVal === 'overlayKeepAssets') {
        const server = servers.value.find((item) => item.id === Number(targetForm.serverId));
        const instance = getSelectedNginxInstance(server);
        const isShared = isSharedDeployRoot({
          target: targetForm,
          allServerTargets: allTargets.value.filter((t) => Number(t.serverId) === Number(targetForm.serverId)),
          nginxInstance: instance,
        });
        if (isShared) {
          Modal.confirm({
            title: '切换上传策略提示',
            icon: h(ExclamationCircleOutlined),
            content: '此目录可能是共享根，清空后替换可能会影响同目录其他内容，确定要切换吗？',
            okText: '确定切换',
            cancelText: '取消',
            onOk: () => {
              // 用户已确认切换
            },
            onCancel: () => {
              targetForm.uploadStrategy = 'overlayKeepAssets';
              syncTargetFormValues();
            },
          });
        }
      }
    }
  );

  return {
    targetSaving,
    targetFormLoading,
    targets,
    runtimeTargets,
    allTargets,
    targetRuntimeSnapshots,
    confirmedRuntimeTargetIds,
    targetRuntimeLoading,
    targetFilterForm,
    targetBranchFilterOptions,
    targetServerFilterOptions,
    targetInstanceFilterOptions,
    targetModalOpen,
    activeTargetId,
    nginxTargetId,
    nginxConfigReadonly,
    targetFormRef,
    targetForm,
    targetFormModel,
    updateTargetForm,
    targetSchema,
    serviceLogOpen,
    serviceLogLoading,
    serviceLogTarget,
    serviceLogContent,
    javaManagerOpen,
    javaManagerServerId,
    environmentManagerOpen,
    deployEnvironments,
    hasProjectContext,
    getTargetRuntimeSnapshot,
    setTargetRuntimeSnapshot,
    clearTargetRuntimeSnapshot,
    refreshTargetRuntimeSnapshots,
    refreshTargetList,
    openCreateTarget,
    openEditTarget,
    inspectActiveBackendTarget,
    refreshBuildJdks,
    openJavaManager,
    selectBuildJdk,
    selectServerRuntime,
    refreshDeployEnvironments,
    selectDeployEnvironment,
    openEnvironmentManager,
    saveTarget,
    deleteTarget,
    syncTargetSite,
    conflictModalOpen,
    conflictTarget,
    conflictData,
    conflictLoading,
    handleConfirmConflictOverwrite,
    runTargetServiceAction,
    openTargetServiceLogs,
    refreshTargetServiceLogs,
    openNginxConfig,
    handleTargetFilterSearch,
    handleTargetFilterReset,
    handleSaveNginxConf,
    handleTestNginxConf,
    clearTargetData,
    startTargetRuntimePolling,
    stopTargetRuntimePolling,
  };
}
