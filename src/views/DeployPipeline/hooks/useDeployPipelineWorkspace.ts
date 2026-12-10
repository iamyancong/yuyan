/**
 * 独立「发布编排」可视化画布工作台核心状态与交互 Composable。
 * @description 管理服务器/目标/编排链路独立容错加载、跨页资产缓存复用、全局中央刷新同步、
 * SSE 实时热刷新、@xyflow/vue 画布草稿编辑、资产拖拽建节点、激光连线校验与持久化，以及单应用/批量同步闭环。
 */

import { computed, h, onActivated, onDeactivated, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Modal } from 'ant-design-vue';
import message from 'ant-design-vue/es/message';
import { resolvePipelinePermissions } from '@/views/NginxDeploy/hooks/pipelinePermissionPolicy';
import { interpolatePositions, type AutoLayoutOptions } from './pipelineAutoLayout';
import {
  areSelectedKeysEqual,
  getAutoSyncOverrideLabel,
  nextSelectionAfterBatch,
  reconcileSelectedKeys,
  summarizeBatchAutoSyncResult,
} from './pipelineAutoSyncPolicy';
import type { Connection } from '@xyflow/vue';
import {
  listDeployServers,
  listDeployTargets,
  subscribeDeployEvents,
  type DeployServer,
  type DeployTarget,
} from '@/api/deploy';
import {
  batchSetDeployPipelineOverrideAutoSync,
  createDeployPipeline,
  deleteDeployPipeline,
  deleteDeployPipelineOverride,
  getDeployPipelineMatrix,
  listDeployPipelines,
  updateDeployPipeline,
  upsertDeployPipelineOverride,
  type AutoSyncOverrideValue,
  type DeployPipeline,
  type DeployPipelineMatrix,
  type DeployPipelineOverridePayload,
  type PipelineMatrixRow,
  type PipelineScopeMode,
  type PromotionSyncMode,
} from '@/api/deployPipeline';
import { useAuth } from '@/composables/useAuth';
import { registerCentralDataRefreshHandler } from '@/services/centralDataRefresh';
import {
  clearCachedDeployAssets,
  getCachedDeployServers,
  getCachedDeployTargets,
  setCachedDeployServers,
  setCachedDeployTargets,
} from '@/services/deployAssetCache';
import { useNginxDeployAuth } from '@/views/NginxDeploy/hooks/useNginxDeployAuth';
import {
  countPendingPromotionApps,
  filterPipelineMatrixRows,
  isPipelineRowBatchSelectable,
  type PipelineMatrixFilterPill,
} from '@/views/NginxDeploy/hooks/pipelineMatrixPolicy';
import { usePromotionWorkbench } from '@/views/NginxDeploy/components/PromotionWorkbenchDrawer/hooks/usePromotionWorkbench';
import { getErrorMessage } from '@/views/NginxDeploy/utils';
import {
  autoLayoutLinearGraph,
  buildGraphFromPipeline,
  buildServerPortalAssets,
  buildServerScopeAssets,
  buildStageNodeId,
  buildTemplateGraph,
  CANVAS_LAYOUT,
  computeGraphNodeRoles,
  connectCanvasEdge,
  countStageScopedApps,
  inferLocalServerBaseRoot,
  inferUniqueEnvLabel,
  resolveLinearStagesFromGraph,
} from './pipelineCanvasPolicy';
import type {
  CanvasSelection,
  PipelineMetaDraft,
  PipelinePromotionFlowEdge,
  PipelineStageFlowNode,
  PipelineTemplateKey,
  ServerPortalAsset,
  ServerScopeAsset,
} from '../types';

const ACTIVE_PIPELINE_STORAGE_KEY = 'yuyan_deploy_active_pipeline_id';

/** 判断是否为鉴权/会话失效类错误 */
const isAuthFailureMessage = (text: string) => /鉴权|401|未登录|会话|token|session/i.test(text);

/**
 * 构建可视化发布编排工作台状态。
 */
export function useDeployPipelineWorkspace() {
  const route = useRoute();
  const router = useRouter();
  const { checkAuth } = useAuth();
  const { authState, userName, userRole, isLoggedIn, initAuthCheck, ensureLoggedIn, openLoginModal } =
    useNginxDeployAuth();

  const pageActive = ref(true);
  const loading = ref(false);
  const assetsLoading = ref(false);
  const loadError = ref('');
  const saving = ref(false);
  const batchAutoSyncLoading = ref(false);

  const servers = ref<DeployServer[]>([]);
  const allTargets = ref<DeployTarget[]>([]);
  const pipelines = ref<DeployPipeline[]>([]);
  const activePipelineId = ref<number | null>(null);
  const activeToStageId = ref<number | null>(null);

  const matrix = ref<DeployPipelineMatrix | null>(null);
  const matrixLoading = ref(false);
  const filterPill = ref<PipelineMatrixFilterPill>('all');
  const keyword = ref('');
  const selectedSourceTargetIds = ref<number[]>([]);

  // 画布核心状态
  const nodes = ref<PipelineStageFlowNode[]>([]);
  const edges = ref<PipelinePromotionFlowEdge[]>([]);
  const editable = ref(false);
  const isCreatingNew = ref(false);
  const isDirty = ref(false);
  const fitViewTrigger = ref(0);
  const selection = ref<CanvasSelection>({ kind: 'pipeline' });
  const inspectorOpen = ref(false);
  const assetDockOpen = ref(false);

  const meta = reactive<PipelineMetaDraft>({
    id: null,
    name: '',
    description: '',
    enabled: true,
  });

  // 批量与单应用同步抽屉状态
  const batchDrawerOpen = ref(false);
  const batchDrawerEverOpened = ref(false);
  const promotionDrawerEverOpened = ref(false);
  // 一键智能生成编排向导弹窗状态
  const autoGenModalOpen = ref(false);

  const currentScopeKey = computed(
    () => `${authState.value?.accountId || ''}:${authState.value?.teamId || ''}`
  );

  /** 是否属于鉴权类异常（提示条展示「重新登录」快捷入口） */
  const isAuthError = computed(() => isAuthFailureMessage(loadError.value));

  /** 当前激活编排链路 */
  const activePipeline = computed(
    () => pipelines.value.find((item) => item.id === activePipelineId.value) || null
  );

  /** 左侧可拖拽服务器门户资产列表 */
  const portalAssets = computed(() => buildServerPortalAssets(servers.value, allTargets.value));

  /** 左侧可拖拽「整台服务器环境」快捷资产列表 */
  const serverScopeAssets = computed(() => buildServerScopeAssets(servers.value, allTargets.value));

  /** 过滤后的版本对齐矩阵行 */
  const filteredMatrixRows = computed(() =>
    filterPipelineMatrixRows(matrix.value?.rows || [], filterPill.value, keyword.value)
  );

  // 筛选条件、搜索词或矩阵数据刷新后，及时剔除已不可见或不可勾选的 ID，保证按钮上的「(N)」与表格勾选行严格一致
  watch(filteredMatrixRows, (visibleRows) => {
    if (!selectedSourceTargetIds.value.length) return;
    const validIds = visibleRows
      .filter((row) => isPipelineRowBatchSelectable(row))
      .map((row) => row.sourceTarget.id);
    const next = reconcileSelectedKeys(selectedSourceTargetIds.value, validIds);
    if (!areSelectedKeysEqual(next, selectedSourceTargetIds.value)) {
      selectedSourceTargetIds.value = next;
    }
  });

  /** 当前激活流转边的待同步总数 */
  const pendingCount = computed(() => countPendingPromotionApps(matrix.value?.summary));

  /** 是否处于无链路且非新建草稿的空工作台态 */
  const isEmptyWorkspace = computed(
    () => !loading.value && !isCreatingNew.value && pipelines.value.length === 0
  );

  /** 从跨页资产缓存预填充服务器与目标，避免切页白等或被单接口错误清空 */
  const hydrateFromAssetCache = () => {
    const scope = currentScopeKey.value;
    if (!servers.value.length) {
      const cachedServers = getCachedDeployServers(scope);
      if (cachedServers.length) servers.value = cachedServers;
    }
    if (!allTargets.value.length) {
      const cachedTargets = getCachedDeployTargets(scope);
      if (cachedTargets.length) allTargets.value = cachedTargets;
    }
  };

  /** 发布编排角色权限（viewer 只读；operator 不能删除整条编排） */
  const permissions = computed(() => resolvePipelinePermissions(userRole.value));
  /** 写操作统一前置校验：未登录或只读时拦截并提示原因 */
  const ensureWritable = (kind: 'edit' | 'override' | 'deletePipeline' = 'edit') => {
    if (!ensureLoggedIn()) return false;
    const p = permissions.value;
    const allowed = kind === 'deletePipeline' ? p.canDeletePipeline : kind === 'override' ? p.canEditOverride : p.canEdit;
    if (!allowed) {
      message.warning(kind === 'deletePipeline' ? p.deleteReason : p.readonlyReason);
      return false;
    }
    return true;
  };

  /** 单应用晋级抽屉状态 */
  const promotionState = usePromotionWorkbench({
    ensureLoggedIn,
    userName,
    userRole,
    onCompleted: async () => {
      await refreshAll({ silent: true });
    },
  });

  const isAnySyncRunning = computed(() => promotionState.running.value);

  /** 重算所有草稿节点角色与序号（用于编排态节点/连线变化后实时反馈） */
  const syncDraftNodeRolesAndEdgeLabels = () => {
    const roles = computeGraphNodeRoles(nodes.value, edges.value);
    const nodeMap = new Map<string, PipelineStageFlowNode>();
    nodes.value = nodes.value.map((node) => {
      const roleInfo = roles.get(node.id) || { order: -1, role: 'orphan' as const };
      const updated: PipelineStageFlowNode = {
        ...node,
        data: {
          ...node.data,
          stageOrder: roleInfo.order,
          role: roleInfo.role,
          editable: editable.value,
        },
      };
      nodeMap.set(updated.id, updated);
      return updated;
    });
    edges.value = edges.value.map((edge) => ({
      ...edge,
      data: {
        syncMode: edge.data?.syncMode || 'artifactSync',
        autoSync: Boolean(edge.data?.autoSync),
        autoSyncLastRun: edge.data?.autoSyncLastRun ?? null,
        toStageId: edge.data?.toStageId ?? null,
        fromEnvLabel: nodeMap.get(edge.source)?.data.envLabel || edge.data?.fromEnvLabel || '上游',
        toEnvLabel: nodeMap.get(edge.target)?.data.envLabel || edge.data?.toEnvLabel || '下游',
        isActiveTransition: Boolean(edge.data?.isActiveTransition),
        pendingCount: edge.data?.pendingCount || 0,
        alignedCount: edge.data?.alignedCount || 0,
        ambiguousCount: edge.data?.ambiguousCount || 0,
        totalCount: edge.data?.totalCount || 0,
        syncing: isAnySyncRunning.value,
        editable: editable.value,
        animationPaused: !pageActive.value,
      },
    }));
  };

  /** 将当前激活的持久化链路同步到画布视图（非编辑态调用） */
  const syncCanvasFromActivePipeline = (options: { triggerFit?: boolean } = {}) => {
    const pipeline = activePipeline.value;
    if (!pipeline) {
      nodes.value = [];
      edges.value = [];
      meta.id = null;
      meta.name = '';
      meta.description = '';
      meta.enabled = true;
      return;
    }

    meta.id = pipeline.id;
    meta.name = pipeline.name;
    meta.description = pipeline.description || '';
    meta.enabled = pipeline.enabled !== false;

    const built = buildGraphFromPipeline(pipeline, {
      allTargets: allTargets.value,
      matrix: matrix.value,
      editable: editable.value,
      syncing: isAnySyncRunning.value,
      animationPaused: !pageActive.value,
    });
    nodes.value = built.nodes;
    edges.value = built.edges;
    if (options.triggerFit) {
      fitViewTrigger.value += 1;
    }
  };

  /** 刷新当前激活编排的版本对齐矩阵 */
  const refreshMatrix = async (options: { signal?: AbortSignal; silent?: boolean } = {}) => {
    const pid = activePipelineId.value;
    if (!pid) {
      matrix.value = null;
      return;
    }
    if (!options.silent) matrixLoading.value = true;
    try {
      const data = await getDeployPipelineMatrix(
        pid,
        activeToStageId.value ? { toStageId: activeToStageId.value } : undefined,
        options.signal
      );
      matrix.value = data;
      activeToStageId.value = data.activeTransition.toStageId;
      const validIds = new Set(
        filterPipelineMatrixRows(data.rows, filterPill.value, keyword.value)
          .filter((r) => isPipelineRowBatchSelectable(r))
          .map((r) => r.sourceTarget.id)
      );
      selectedSourceTargetIds.value = reconcileSelectedKeys(selectedSourceTargetIds.value, validIds);
      if (!editable.value) {
        syncCanvasFromActivePipeline();
      }
    } finally {
      if (!options.silent) matrixLoading.value = false;
    }
  };

  let loadAbortController: AbortController | null = null;

  /**
   * 独立容错加载全部工作台数据（Promise.allSettled）。
   * @description 任一接口失败均不会丢弃已成功的服务器/部署目标数据，并自动读写跨页共享缓存。
   */
  const refreshAll = async (options: { silent?: boolean; fitView?: boolean } = {}) => {
    if (!ensureLoggedIn()) return;
    hydrateFromAssetCache();

    loadAbortController?.abort();
    loadAbortController = new AbortController();
    const { signal } = loadAbortController;

    if (!options.silent) loading.value = true;
    try {
      const [serverRes, targetRes, pipelineRes] = await Promise.allSettled([
        listDeployServers(signal),
        listDeployTargets(undefined, signal),
        listDeployPipelines(signal),
      ]);
      if (signal.aborted) return;

      const scope = currentScopeKey.value;
      const errors: string[] = [];

      if (serverRes.status === 'fulfilled') {
        servers.value = serverRes.value;
        setCachedDeployServers(serverRes.value, scope);
      } else {
        errors.push(getErrorMessage(serverRes.reason));
      }

      if (targetRes.status === 'fulfilled') {
        allTargets.value = targetRes.value;
        setCachedDeployTargets(targetRes.value, scope);
      } else {
        errors.push(getErrorMessage(targetRes.reason));
      }

      if (pipelineRes.status === 'fulfilled') {
        const pipelineList = pipelineRes.value;
        pipelines.value = pipelineList;

        const queryPid = Number(route.query.pipelineId || 0);
        const storedPid = Number(localStorage.getItem(ACTIVE_PIPELINE_STORAGE_KEY) || 0);
        const preferredId = queryPid || activePipelineId.value || storedPid;
        const matched = pipelineList.find((item) => item.id === preferredId) || pipelineList[0] || null;
        const nextId = matched?.id ?? null;

        if (nextId !== activePipelineId.value) {
          activePipelineId.value = nextId;
          activeToStageId.value = null;
          selectedSourceTargetIds.value = [];
        }
        if (nextId) {
          localStorage.setItem(ACTIVE_PIPELINE_STORAGE_KEY, String(nextId));
        } else {
          localStorage.removeItem(ACTIVE_PIPELINE_STORAGE_KEY);
        }

        if (!editable.value) {
          syncCanvasFromActivePipeline({ triggerFit: Boolean(options.fitView) });
        }
        if (nextId) {
          try {
            await refreshMatrix({ signal, silent: options.silent });
            if (options.fitView && !editable.value) {
              fitViewTrigger.value += 1;
            }
          } catch (matrixErr) {
            if (!signal.aborted) errors.push(getErrorMessage(matrixErr));
          }
        } else {
          matrix.value = null;
        }
      } else {
        errors.push(getErrorMessage(pipelineRes.reason));
      }

      // 去重合并错误信息
      const uniqueErrors = Array.from(new Set(errors.filter(Boolean)));
      loadError.value = uniqueErrors.join('；');
    } finally {
      if (!options.silent) loading.value = false;
    }
  };

  /** 仅刷新服务器与门户目标资产（供右侧检查器快捷重拉） */
  const refreshAssetsOnly = async () => {
    if (!ensureLoggedIn()) return;
    assetsLoading.value = true;
    try {
      const [serverRes, targetRes] = await Promise.allSettled([
        listDeployServers(),
        listDeployTargets(),
      ]);
      const scope = currentScopeKey.value;
      if (serverRes.status === 'fulfilled') {
        servers.value = serverRes.value;
        setCachedDeployServers(serverRes.value, scope);
      }
      if (targetRes.status === 'fulfilled') {
        allTargets.value = targetRes.value;
        setCachedDeployTargets(targetRes.value, scope);
      }
      if (serverRes.status === 'rejected') {
        const msg = getErrorMessage(serverRes.reason);
        loadError.value = msg;
        message.error(`拉取服务器失败：${msg}`);
      } else {
        if (isAuthFailureMessage(loadError.value)) loadError.value = '';
        message.success(`已刷新 ${servers.value.length} 台服务器`);
      }
    } finally {
      assetsLoading.value = false;
    }
  };

  /** 带会话自愈的「重试」：先尝试刷新中央会话令牌，再重新拉取全量数据 */
  const retryWithAuthRecovery = async () => {
    loading.value = true;
    try {
      if (isAuthError.value) {
        await checkAuth().catch(() => undefined);
      }
    } finally {
      loading.value = false;
    }
    await refreshAll({ fitView: !editable.value });
  };

  /** 切换当前编排链路 */
  const selectPipeline = async (pipelineId: number) => {
    if (activePipelineId.value === pipelineId && !isCreatingNew.value) return;
    if (editable.value && isDirty.value) {
      message.warning('当前画布有未保存变更，请先保存或取消编排后再切换链路');
      return;
    }
    editable.value = false;
    isCreatingNew.value = false;
    isDirty.value = false;
    assetDockOpen.value = false;
    inspectorOpen.value = false;
    activePipelineId.value = pipelineId;
    activeToStageId.value = null;
    selectedSourceTargetIds.value = [];
    localStorage.setItem(ACTIVE_PIPELINE_STORAGE_KEY, String(pipelineId));
    syncCanvasFromActivePipeline({ triggerFit: true });
    try {
      await refreshMatrix();
    } catch (error) {
      message.error(getErrorMessage(error));
    }
  };

  /** 切换当前查看的相邻流转边 */
  const selectTransition = async (toStageId: number) => {
    if (activeToStageId.value === toStageId) return;
    activeToStageId.value = toStageId;
    selectedSourceTargetIds.value = [];
    try {
      await refreshMatrix();
    } catch (error) {
      message.error(getErrorMessage(error));
    }
  };

  /** 进入当前链路的画布编排模式 */
  const enterEditMode = () => {
    if (!ensureWritable()) return;
    hydrateFromAssetCache();
    if (!activePipeline.value) {
      startCreateFromTemplate('sit-uat');
      return;
    }
    editable.value = true;
    isCreatingNew.value = false;
    isDirty.value = false;
    assetDockOpen.value = true;
    inspectorOpen.value = false;
    syncCanvasFromActivePipeline({ triggerFit: true });
    if (!servers.value.length) {
      void refreshAssetsOnly();
    }
  };

  /** 使用快捷模板新建编排草稿 */
  const startCreateFromTemplate = (templateKey: PipelineTemplateKey) => {
    if (!ensureWritable()) return;
    hydrateFromAssetCache();
    const template = buildTemplateGraph(templateKey, servers.value, allTargets.value);
    editable.value = true;
    isCreatingNew.value = true;
    isDirty.value = true;
    assetDockOpen.value = true;
    inspectorOpen.value = true;
    meta.id = null;
    meta.name = template.suggestedName;
    meta.description = '';
    meta.enabled = true;
    nodes.value = template.nodes;
    edges.value = template.edges;
    selection.value = template.nodes[0] ? { kind: 'node', id: template.nodes[0].id } : { kind: 'pipeline' };
    fitViewTrigger.value += 1;
    if (!servers.value.length) {
      void refreshAssetsOnly();
    }
  };

  /** 打开空白画布自由拖拽编排 */
  const startCreateBlank = () => {
    if (!ensureWritable()) return;
    hydrateFromAssetCache();
    editable.value = true;
    isCreatingNew.value = true;
    isDirty.value = true;
    assetDockOpen.value = true;
    inspectorOpen.value = false;
    meta.id = null;
    meta.name = '新发布编排链路';
    meta.description = '';
    meta.enabled = true;
    nodes.value = [];
    edges.value = [];
    selection.value = { kind: 'pipeline' };
    if (!servers.value.length) {
      void refreshAssetsOnly();
    }
  };

  /** 取消编排并恢复上次已保存状态 */
  const cancelEditMode = () => {
    editable.value = false;
    isCreatingNew.value = false;
    isDirty.value = false;
    assetDockOpen.value = false;
    inspectorOpen.value = false;
    selection.value = { kind: 'pipeline' };
    syncCanvasFromActivePipeline({ triggerFit: true });
  };

  /** 更新链路基础元信息 */
  const handleUpdateMeta = (patch: Partial<PipelineMetaDraft>) => {
    Object.assign(meta, patch);
    isDirty.value = true;
  };

  /** 打开「一键智能生成编排」向导弹窗 */
  const openAutoGenerateModal = () => {
    if (!ensureWritable()) return;
    hydrateFromAssetCache();
    if (editable.value && isDirty.value) {
      message.warning('当前画布有未保存变更，请先保存或取消编排后再使用一键生成');
      return;
    }
    autoGenModalOpen.value = true;
    if (!servers.value.length) {
      void refreshAssetsOnly();
    }
  };

  /** 智能生成编排成功后自动选中并切换到运维监控态 */
  const handleAutoGeneratedPipeline = async (pipeline: DeployPipeline) => {
    editable.value = false;
    isCreatingNew.value = false;
    isDirty.value = false;
    assetDockOpen.value = false;
    inspectorOpen.value = false;
    activePipelineId.value = pipeline.id;
    activeToStageId.value = null;
    selectedSourceTargetIds.value = [];
    localStorage.setItem(ACTIVE_PIPELINE_STORAGE_KEY, String(pipeline.id));
    await refreshAll({ fitView: true });
  };

  /** 向画布新增一个阶段节点（支持整服资产、单门户资产或空白节点） */
  const addNodeToCanvas = (
    payload:
      | { kind: 'blank'; x?: number; y?: number; connectFromNodeId?: string }
      | { kind: 'server'; asset: ServerScopeAsset; x?: number; y?: number; connectFromNodeId?: string }
      | { kind: 'asset'; asset: ServerPortalAsset; x?: number; y?: number; connectFromNodeId?: string }
  ) => {
    if (!editable.value) {
      enterEditMode();
    }
    const usedLabels = nodes.value.map((n) => n.data.envLabel);
    const sourceAnchorNode = payload.connectFromNodeId
      ? nodes.value.find((n) => n.id === payload.connectFromNodeId)
      : null;

    const defaultPos = sourceAnchorNode
      ? {
          x: sourceAnchorNode.position.x + CANVAS_LAYOUT.HORIZONTAL_GAP,
          y: sourceAnchorNode.position.y,
        }
      : {
          x: CANVAS_LAYOUT.START_X + nodes.value.length * CANVAS_LAYOUT.HORIZONTAL_GAP,
          y: CANVAS_LAYOUT.MAIN_Y,
        };

    const position = {
      x: typeof payload.x === 'number' ? payload.x : defaultPos.x,
      y: typeof payload.y === 'number' ? payload.y : defaultPos.y,
    };

    const id = buildStageNodeId(null, `${Date.now()}-${Math.floor(Math.random() * 1000)}`);
    let newNode: PipelineStageFlowNode;

    if (payload.kind === 'server') {
      const { asset } = payload;
      const envLabel = inferUniqueEnvLabel(asset.envHint || asset.serverName, usedLabels);
      newNode = {
        id,
        type: 'stage',
        position,
        data: {
          stageId: null,
          stageOrder: -1,
          envLabel,
          scopeMode: 'server',
          baseDeployRoot: asset.recommendedBaseRoot,
          serverId: asset.serverId,
          serverName: asset.serverName,
          serverHost: asset.serverHost,
          anchorTargetId: null,
          anchorTargetName: '',
          anchorDeployRoot: '',
          anchorVisitUrl: '',
          appCount: asset.frontendTargetCount,
          mainAppCount: asset.mainAppCount,
          microAppCount: asset.microAppCount,
          linkedAppCount: asset.linkedAppCount,
          role: 'orphan',
          inActiveTransition: false,
          editable: true,
        },
      };
    } else if (payload.kind === 'asset') {
      const { asset } = payload;
      const envLabel = inferUniqueEnvLabel(asset.envHint || asset.serverName, usedLabels);
      newNode = {
        id,
        type: 'stage',
        position,
        data: {
          stageId: null,
          stageOrder: -1,
          envLabel,
          scopeMode: 'anchor',
          baseDeployRoot: asset.anchorDeployRoot,
          serverId: asset.serverId,
          serverName: asset.serverName,
          serverHost: asset.serverHost,
          anchorTargetId: asset.anchorTargetId,
          anchorTargetName: asset.anchorTargetName,
          anchorDeployRoot: asset.anchorDeployRoot,
          anchorVisitUrl: asset.anchorVisitUrl,
          appCount: 1 + asset.microAppCount,
          mainAppCount: 1,
          microAppCount: asset.microAppCount,
          linkedAppCount: 0,
          role: 'orphan',
          inActiveTransition: false,
          editable: true,
        },
      };
    } else {
      const envLabel = inferUniqueEnvLabel('', usedLabels);
      newNode = {
        id,
        type: 'stage',
        position,
        data: {
          stageId: null,
          stageOrder: -1,
          envLabel,
          scopeMode: 'server',
          baseDeployRoot: '',
          serverId: undefined,
          serverName: '',
          serverHost: '',
          anchorTargetId: null,
          anchorTargetName: '',
          anchorDeployRoot: '',
          anchorVisitUrl: '',
          appCount: 0,
          mainAppCount: 0,
          microAppCount: 0,
          linkedAppCount: 0,
          role: 'orphan',
          inActiveTransition: false,
          editable: true,
        },
      };
    }

    nodes.value = [...nodes.value, newNode];

    // 若指定了前置节点，自动建立流光连线
    if (sourceAnchorNode) {
      const conn = connectCanvasEdge(
        { source: sourceAnchorNode.id, target: newNode.id },
        nodes.value,
        edges.value,
        'artifactSync'
      );
      if (conn.ok) {
        edges.value = conn.edges;
      }
    }

    syncDraftNodeRolesAndEdgeLabels();
    selection.value = { kind: 'node', id: newNode.id };
    inspectorOpen.value = true;
    isDirty.value = true;
    fitViewTrigger.value += 1;
  };

  /** 从指定节点右侧一键追加下游环境并自动连线 */
  const handleAppendAfterNode = (fromNodeId: string) => {
    addNodeToCanvas({ kind: 'blank', connectFromNodeId: fromNodeId });
  };

  /** 处理画布拖拽连线 */
  const handleConnect = (connection: Connection) => {
    if (!editable.value) return;
    const res = connectCanvasEdge(connection, nodes.value, edges.value, 'artifactSync');
    if (!res.ok) {
      message.warning(res.reason || '无法建立该连线');
      return;
    }
    edges.value = res.edges;
    syncDraftNodeRolesAndEdgeLabels();
    if (res.createdEdgeId) {
      selection.value = { kind: 'edge', id: res.createdEdgeId };
      inspectorOpen.value = true;
    }
    isDirty.value = true;
    if (res.replacedCount > 0) {
      message.info('已自动调整为新的上下游流向');
    }
  };

  /** 修改节点属性（环境名、作用域模式、基准目录、服务器、门户主应用锚点） */
  const handleUpdateNode = (
    nodeId: string,
    patch: {
      envLabel?: string;
      scopeMode?: PipelineScopeMode;
      baseDeployRoot?: string;
      serverId?: number;
      anchorTargetId?: number | null;
    }
  ) => {
    nodes.value = nodes.value.map((node) => {
      if (node.id !== nodeId) return node;
      const nextData = { ...node.data, hasValidationError: false };
      if (typeof patch.envLabel === 'string') {
        nextData.envLabel = patch.envLabel;
      }
      if (patch.scopeMode) {
        nextData.scopeMode = patch.scopeMode;
        if ((patch.scopeMode === 'server' || patch.scopeMode === 'root') && !nextData.baseDeployRoot && nextData.serverId) {
          const srv = servers.value.find((s) => Number(s.id) === Number(nextData.serverId));
          nextData.baseDeployRoot = inferLocalServerBaseRoot(srv, allTargets.value).recommendedRoot;
        }
      }
      if ('serverId' in patch) {
        const srv = servers.value.find((s) => Number(s.id) === Number(patch.serverId));
        nextData.serverId = patch.serverId;
        nextData.serverName = srv?.name || '';
        nextData.serverHost = srv?.host || '';
        if (!('baseDeployRoot' in patch) && srv) {
          nextData.baseDeployRoot = inferLocalServerBaseRoot(srv, allTargets.value).recommendedRoot;
        }
      }
      if (typeof patch.baseDeployRoot === 'string') {
        nextData.baseDeployRoot = patch.baseDeployRoot;
      }
      if ('anchorTargetId' in patch) {
        const target = patch.anchorTargetId
          ? allTargets.value.find((t) => Number(t.id) === Number(patch.anchorTargetId))
          : null;
        nextData.anchorTargetId = patch.anchorTargetId ?? null;
        nextData.anchorTargetName = target?.projectName || '';
        nextData.anchorDeployRoot = target?.deployRoot || '';
        nextData.anchorVisitUrl = target?.visitUrl || '';
      }

      const summary = countStageScopedApps(
        {
          serverId: nextData.serverId,
          scopeMode: nextData.scopeMode,
          baseDeployRoot: nextData.baseDeployRoot,
          anchorTargetId: nextData.anchorTargetId,
          anchorDeployRoot: nextData.anchorDeployRoot,
        },
        allTargets.value
      );
      nextData.appCount = summary.appCount;
      nextData.mainAppCount = summary.mainAppCount;
      nextData.microAppCount = summary.microAppCount;
      nextData.linkedAppCount = summary.linkedAppCount;

      return { ...node, data: nextData };
    });
    syncDraftNodeRolesAndEdgeLabels();
    isDirty.value = true;
  };

  /** 移除节点并清理关联连线 */
  const handleRemoveNode = (nodeId: string) => {
    nodes.value = nodes.value.filter((n) => n.id !== nodeId);
    edges.value = edges.value.filter((e) => e.source !== nodeId && e.target !== nodeId);
    if (selection.value.kind === 'node' && selection.value.id === nodeId) {
      selection.value = { kind: 'pipeline' };
    }
    syncDraftNodeRolesAndEdgeLabels();
    isDirty.value = true;
  };

  /** 修改连线同步模式 */
  const handleUpdateEdgeMode = (edgeId: string, syncMode: PromotionSyncMode) => {
    edges.value = edges.value.map((edge) =>
      edge.id === edgeId
        ? { ...edge, data: { ...(edge.data!), syncMode } }
        : edge
    );
    isDirty.value = true;
  };

  /** 快捷翻转连线同步模式 */
  const handleToggleEdgeMode = (edgeId: string) => {
    const target = edges.value.find((e) => e.id === edgeId);
    if (!target) return;
    const nextMode: PromotionSyncMode =
      (target.data?.syncMode || 'artifactSync') === 'artifactSync' ? 'rebuildCommit' : 'artifactSync';
    handleUpdateEdgeMode(edgeId, nextMode);
  };

  /** 快捷切换连线自动同步开关（仅开启要求复用产物直推，任何模式下均允许关闭） */
  const handleToggleEdgeAutoSync = (edgeId: string) => {
    const target = edges.value.find((e) => e.id === edgeId);
    if (!target) return;
    const nextAutoSync = !target.data?.autoSync;
    if (nextAutoSync && (target.data?.syncMode || 'artifactSync') === 'rebuildCommit') {
      message.warning('自动同步仅支持复用产物直推');
      return;
    }
    edges.value = edges.value.map((edge) =>
      edge.id === edgeId
        ? { ...edge, data: { ...(edge.data!), autoSync: nextAutoSync } }
        : edge
    );
    isDirty.value = true;
  };

  /** 断开连线 */
  const handleRemoveEdge = (edgeId: string) => {
    edges.value = edges.value.filter((e) => e.id !== edgeId);
    if (selection.value.kind === 'edge' && selection.value.id === edgeId) {
      selection.value = { kind: 'pipeline' };
    }
    syncDraftNodeRolesAndEdgeLabels();
    isDirty.value = true;
  };

  /** 节点点击：选中并打开属性检查器 */
  const handleSelectNode = (nodeId: string) => {
    selection.value = { kind: 'node', id: nodeId };
    inspectorOpen.value = true;
  };

  /** 连线点击：选中连线；非编辑态下同时切换下方版本对齐矩阵 */
  const handleSelectEdge = (edgeId: string) => {
    selection.value = { kind: 'edge', id: edgeId };
    const edge = edges.value.find((e) => e.id === edgeId);
    if (!editable.value && edge?.data?.toStageId) {
      void selectTransition(edge.data.toStageId);
    } else if (editable.value) {
      inspectorOpen.value = true;
    }
  };

  /** 画布空白点击 */
  const handleSelectPane = () => {
    selection.value = { kind: 'pipeline' };
    if (!editable.value) {
      inspectorOpen.value = false;
    }
  };

  /** 键盘 Delete/Backspace 删除当前选中节点或连线（编排态） */
  const handleDeleteSelected = () => {
    if (!editable.value) return;
    const sel = selection.value;
    if (sel.kind === 'node') {
      handleRemoveNode(sel.id);
    } else if (sel.kind === 'edge') {
      handleRemoveEdge(sel.id);
    }
  };

  /** 运维态下拖动微调节点坐标的防抖静默持久化计时器 */
  let positionSaveTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleSilentPositionPersist = () => {
    if (editable.value || !activePipeline.value) return;
    if (positionSaveTimer) clearTimeout(positionSaveTimer);
    positionSaveTimer = setTimeout(async () => {
      positionSaveTimer = null;
      const current = activePipeline.value;
      if (!current || editable.value) return;
      const resolved = resolveLinearStagesFromGraph(nodes.value, edges.value);
      if (!resolved.ok) return;
      try {
        await updateDeployPipeline(current.id, {
          name: current.name,
          description: current.description,
          enabled: current.enabled,
          stages: resolved.stages,
        });
      } catch {
        // 静默保存坐标失败不打扰用户操作
      }
    }, 650);
  };

  /** 节点拖拽停止：同步坐标 */
  const handleNodeDragStop = (payload: { nodeId: string; x: number; y: number }) => {
    nodes.value = nodes.value.map((n) =>
      n.id === payload.nodeId
        ? { ...n, position: { x: Math.round(payload.x), y: Math.round(payload.y) } }
        : n
    );
    if (editable.value) {
      isDirty.value = true;
    } else {
      scheduleSilentPositionPersist();
    }
  };

  /** 整理布局过渡动画句柄 */
  let layoutAnimFrame = 0;
  const LAYOUT_ANIMATION_MS = 420;

  /**
   * 一键自动整理节点：按真实节点尺寸 + 连线标签宽度分层排布，平滑过渡后再居中视图。
   * @param options 画布 DOM 实测的节点尺寸与连线标签宽度（缺省时按默认尺寸估算）
   */
  const handleAutoLayout = (options: AutoLayoutOptions = {}) => {
    const laidOut = autoLayoutLinearGraph(nodes.value, edges.value, options);
    const finish = () => {
      layoutAnimFrame = 0;
      nodes.value = laidOut;
      fitViewTrigger.value += 1;
      if (editable.value) {
        isDirty.value = true;
      } else {
        scheduleSilentPositionPersist();
      }
    };
    if (layoutAnimFrame) window.cancelAnimationFrame(layoutAnimFrame);
    const reduceMotion =
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function' ||
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    if (reduceMotion) {
      finish();
      return;
    }
    const from = new Map(nodes.value.map((n) => [n.id, { ...n.position }]));
    const to = new Map(laidOut.map((n) => [n.id, { ...n.position }]));
    const startedAt = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - startedAt) / LAYOUT_ANIMATION_MS);
      if (t >= 1) {
        finish();
        return;
      }
      const frame = interpolatePositions(from, to, t);
      nodes.value = laidOut.map((n) => ({ ...n, position: frame.get(n.id) || n.position }));
      layoutAnimFrame = window.requestAnimationFrame(step);
    };
    layoutAnimFrame = window.requestAnimationFrame(step);
  };

  /** 校验并保存编排链路 */
  const handleSaveDraft = async () => {
    if (!ensureWritable()) return;
    const name = meta.name.trim();
    if (!name) {
      selection.value = { kind: 'pipeline' };
      inspectorOpen.value = true;
      message.warning('请先填写编排链路名称');
      return;
    }

    const resolved = resolveLinearStagesFromGraph(nodes.value, edges.value);
    if (!resolved.ok) {
      nodes.value = nodes.value.map((n) => ({
        ...n,
        data: { ...n.data, hasValidationError: n.id === resolved.focusNodeId },
      }));
      if (resolved.focusNodeId) {
        selection.value = { kind: 'node', id: resolved.focusNodeId };
        inspectorOpen.value = true;
      }
      message.warning(resolved.error);
      return;
    }

    saving.value = true;
    try {
      const payload = {
        name,
        description: meta.description.trim(),
        enabled: meta.enabled,
        stages: resolved.stages,
      };
      const saved =
        !isCreatingNew.value && meta.id
          ? await updateDeployPipeline(meta.id, payload)
          : await createDeployPipeline({ ...payload, createdBy: userName.value || '' });

      message.success(!isCreatingNew.value && meta.id ? '发布编排拓扑已保存' : '新发布编排链路已创建');
      editable.value = false;
      isCreatingNew.value = false;
      isDirty.value = false;
      assetDockOpen.value = false;
      inspectorOpen.value = false;
      activePipelineId.value = saved.id;
      activeToStageId.value = null;
      localStorage.setItem(ACTIVE_PIPELINE_STORAGE_KEY, String(saved.id));
      await refreshAll({ fitView: true });
    } catch (error) {
      message.error(getErrorMessage(error));
    } finally {
      saving.value = false;
    }
  };

  /** 删除当前编排链路 */
  const handleDeleteActivePipeline = async () => {
    const pid = activePipelineId.value;
    if (!pid || !ensureWritable('deletePipeline')) return;
    try {
      await deleteDeployPipeline(pid);
      message.success('编排链路已删除（已派生的下游目标已保留并转为普通目标）');
      activePipelineId.value = null;
      activeToStageId.value = null;
      editable.value = false;
      isCreatingNew.value = false;
      isDirty.value = false;
      await refreshAll({ fitView: true });
    } catch (error) {
      message.error(getErrorMessage(error));
    }
  };

  /** 批量设置已勾选应用的自动同步覆盖规则（防重复提交、支持部分失败保留失败勾选并自动刷新） */
  const handleBatchSetAutoSync = async (autoSync: AutoSyncOverrideValue) => {
    if (batchAutoSyncLoading.value) return;
    const pid = activePipelineId.value;
    const toStageId = matrix.value?.activeTransition?.toStageId;
    if (!pid || !toStageId || !ensureWritable('override')) return;
    const sourceTargetIds = [...selectedSourceTargetIds.value];
    if (!sourceTargetIds.length) {
      message.info('请先在下方矩阵勾选需要设置的应用');
      return;
    }

    batchAutoSyncLoading.value = true;
    try {
      const result = await batchSetDeployPipelineOverrideAutoSync(pid, {
        toStageId,
        autoSync,
        sourceTargetIds,
      });
      const label = getAutoSyncOverrideLabel(autoSync);
      const summary = summarizeBatchAutoSyncResult(result, label);
      if (summary.level === 'success') {
        message.success(summary.message);
        selectedSourceTargetIds.value = nextSelectionAfterBatch(result);
      } else if (summary.level === 'warning') {
        selectedSourceTargetIds.value = nextSelectionAfterBatch(result);
        Modal.warning({
          title: summary.message,
          okText: '知道了',
          content: h(
            'div',
            { style: 'max-height: 240px; overflow-y: auto; line-height: 1.6; font-size: 13px' },
            summary.failedLines.map((line) => h('div', line))
          ),
        });
      } else {
        const detail = summary.failedLines.length ? `：${summary.failedLines.slice(0, 3).join('；')}` : '';
        message.error(`${summary.message}${detail}`);
      }
    } catch (error) {
      message.error(getErrorMessage(error));
    } finally {
      try {
        await refreshAll({ silent: true });
      } catch (refreshError) {
        console.warn('[DeployPipeline] 批量设置自动同步后静默刷新失败:', refreshError);
      } finally {
        batchAutoSyncLoading.value = false;
      }
    }
  };

  /** 保存单项目例外覆盖 */
  const handleSaveOverride = async (
    payload: DeployPipelineOverridePayload,
    tip = '已保存应用同步规则'
  ) => {
    const pid = activePipelineId.value;
    if (!pid || !ensureWritable('override')) return;
    try {
      await upsertDeployPipelineOverride(pid, payload);
      message.success(tip);
      await refreshAll({ silent: true });
    } catch (error) {
      message.error(getErrorMessage(error));
    }
  };

  /** 删除单项目例外覆盖 */
  const handleDeleteOverride = async (overrideId: number) => {
    const pid = activePipelineId.value;
    if (!pid || !ensureWritable('override')) return;
    try {
      await deleteDeployPipelineOverride(pid, overrideId);
      message.success('已恢复继承链路默认规则');
      await refreshAll({ silent: true });
    } catch (error) {
      message.error(getErrorMessage(error));
    }
  };

  /** 打开单应用晋级预检/进度抽屉 */
  const handlePromoteRow = (row: PipelineMatrixRow) => {
    const pid = activePipelineId.value;
    const toStageId = matrix.value?.activeTransition?.toStageId;
    if (!pid || !toStageId) return;
    promotionDrawerEverOpened.value = true;
    void promotionState.openPromotionConfirm({
      pipelineId: pid,
      sourceTargetId: row.sourceTarget.id,
      toStageId,
    });
  };

  /** 打开批量同步抽屉 */
  const handleOpenBatchPromote = () => {
    if (!selectedSourceTargetIds.value.length) {
      message.info('请先在下方矩阵勾选需要同步的应用');
      return;
    }
    batchDrawerEverOpened.value = true;
    batchDrawerOpen.value = true;
  };

  /** 一键同步当前激活边下的全部待更新应用 */
  const handleQuickPromoteAllPending = async (edgeId?: string) => {
    if (edgeId) {
      const edge = edges.value.find((e) => e.id === edgeId);
      if (edge?.data?.toStageId && edge.data.toStageId !== activeToStageId.value) {
        await selectTransition(edge.data.toStageId);
      }
    }
    const pendingIds = (matrix.value?.rows || [])
      .filter((r) => r.canPromote && (r.diffStatus === 'ahead' || r.diffStatus === 'notDeployed'))
      .map((r) => r.sourceTarget.id);
    if (!pendingIds.length) {
      message.info('当前阶段所有应用均已对齐，无需同步');
      return;
    }
    selectedSourceTargetIds.value = pendingIds;
    batchDrawerEverOpened.value = true;
    batchDrawerOpen.value = true;
  };

  /** 跳转部署中心 */
  const handleGoDeployRecords = () => {
    promotionState.open.value = false;
    void router.push('/deploy');
  };

  // SSE 实时变更订阅（仅在页面激活且已登录时保活）
  let sseController: AbortController | null = null;
  let sseRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const stopSse = () => {
    sseController?.abort();
    sseController = null;
    if (sseRefreshTimer) {
      clearTimeout(sseRefreshTimer);
      sseRefreshTimer = null;
    }
    if (sseReconnectTimer) {
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }
  };

  const startSse = () => {
    if (!pageActive.value || !isLoggedIn.value) return;
    stopSse();
    const controller = new AbortController();
    sseController = controller;
    void subscribeDeployEvents({
      signal: controller.signal,
      onEvent: (event, eventName) => {
        if (eventName !== 'change') return;
        const domains = event.domains || [];
        if (domains.includes('pipelines') || domains.includes('targets') || domains.includes('records')) {
          if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
          sseRefreshTimer = setTimeout(() => {
            sseRefreshTimer = null;
            if (!editable.value && pageActive.value) {
              void refreshAll({ silent: true });
            }
          }, 1200);
        }
      },
    }).catch(() => {
      if (controller.signal.aborted || !pageActive.value || !isLoggedIn.value) return;
      sseReconnectTimer = setTimeout(() => {
        sseReconnectTimer = null;
        startSse();
      }, 6000);
    });
  };

  // 同步运行态变化时实时驱动画布流光加速脉冲
  watch([isAnySyncRunning, pageActive], () => {
    if (!editable.value) {
      syncCanvasFromActivePipeline();
    } else {
      syncDraftNodeRolesAndEdgeLabels();
    }
  });

  // 账号/团队切换时自动重载
  watch(
    () => `${currentScopeKey.value}:${isLoggedIn.value}`,
    (next, prev) => {
      if (next === prev) return;
      if (isLoggedIn.value) {
        editable.value = false;
        isCreatingNew.value = false;
        isDirty.value = false;
        void refreshAll({ fitView: true });
        startSse();
      } else {
        stopSse();
        clearCachedDeployAssets();
        servers.value = [];
        allTargets.value = [];
        pipelines.value = [];
        nodes.value = [];
        edges.value = [];
        matrix.value = null;
      }
    }
  );

  // 支持从其他页面通过 query.pipelineId 跳转直达指定链路
  watch(
    () => route.query.pipelineId,
    (val) => {
      const pid = Number(val || 0);
      if (pid && pipelines.value.some((p) => p.id === pid)) {
        void selectPipeline(pid);
      }
    }
  );

  // 接入全局顶部「刷新」和「登录续期」广播通知
  let unregisterCentralRefresh: (() => void) | null = null;

  onMounted(async () => {
    unregisterCentralRefresh = registerCentralDataRefreshHandler(async () => {
      if (!pageActive.value || !isLoggedIn.value) return;
      await refreshAll({ silent: false, fitView: !editable.value });
    });
    const loggedIn = await initAuthCheck();
    if (loggedIn) {
      hydrateFromAssetCache();
      await refreshAll({ fitView: true });
      startSse();
    }
  });

  onActivated(() => {
    pageActive.value = true;
    hydrateFromAssetCache();
    if (isLoggedIn.value && !editable.value) {
      void refreshAll({ silent: true });
      startSse();
    }
  });

  onDeactivated(() => {
    pageActive.value = false;
    stopSse();
  });

  onUnmounted(() => {
    pageActive.value = false;
    unregisterCentralRefresh?.();
    unregisterCentralRefresh = null;
    loadAbortController?.abort();
    if (positionSaveTimer) clearTimeout(positionSaveTimer);
    stopSse();
  });

  return {
    loading,
    assetsLoading,
    loadError,
    isAuthError,
    saving,
    batchAutoSyncLoading,
    userName,
    servers,
    allTargets,
    pipelines,
    activePipeline,
    activePipelineId,
    matrix,
    matrixLoading,
    filterPill,
    keyword,
    filteredMatrixRows,
    selectedSourceTargetIds,
    pendingCount,
    portalAssets,
    serverScopeAssets,
    isEmptyWorkspace,
    autoGenModalOpen,
    nodes,
    edges,
    editable,
    isCreatingNew,
    isDirty,
    fitViewTrigger,
    selection,
    inspectorOpen,
    assetDockOpen,
    meta,
    permissions,
    promotionState,
    promotionDrawerEverOpened,
    batchDrawerOpen,
    batchDrawerEverOpened,
    openLoginModal,
    openAutoGenerateModal,
    handleAutoGeneratedPipeline,
    refreshAll,
    refreshAssetsOnly,
    retryWithAuthRecovery,
    selectPipeline,
    selectTransition,
    enterEditMode,
    cancelEditMode,
    startCreateFromTemplate,
    startCreateBlank,
    handleUpdateMeta,
    addNodeToCanvas,
    handleAppendAfterNode,
    handleConnect,
    handleUpdateNode,
    handleRemoveNode,
    handleUpdateEdgeMode,
    handleToggleEdgeMode,
    handleToggleEdgeAutoSync,
    handleRemoveEdge,
    handleSelectNode,
    handleSelectEdge,
    handleSelectPane,
    handleDeleteSelected,
    handleNodeDragStop,
    handleAutoLayout,
    handleSaveDraft,
    handleDeleteActivePipeline,
    handleSaveOverride,
    handleBatchSetAutoSync,
    handleDeleteOverride,
    handlePromoteRow,
    handleOpenBatchPromote,
    handleQuickPromoteAllPending,
    handleGoDeployRecords,
  };
}
