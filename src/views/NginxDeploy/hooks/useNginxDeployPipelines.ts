/**
 * 发布编排状态与交互 Composable。
 * @description 管理编排链路列表、当前选中链路与流转边、跨环境版本对齐矩阵、
 * 链路配置抽屉、单项目覆盖操作，以及向目标列表/发布历史提供的零开销下游流转索引。
 */

import { computed, ref, type Ref } from 'vue';
import message from 'ant-design-vue/es/message';
import type { DeployTarget } from '@/api/deploy';
import {
  createDeployPipeline,
  deleteDeployPipeline,
  deleteDeployPipelineOverride,
  getDeployPipelineMatrix,
  listDeployPipelines,
  updateDeployPipeline,
  upsertDeployPipelineOverride,
  type DeployPipeline,
  type DeployPipelineMatrix,
  type DeployPipelineOverridePayload,
  type DeployPipelinePayload,
} from '@/api/deployPipeline';
import {
  buildTargetPipelineBadgeMap,
  filterPipelineMatrixRows,
  type PipelineMatrixFilterPill,
  type TargetPipelineBadge,
} from './pipelineMatrixPolicy';
import { getErrorMessage } from '../utils';

const ACTIVE_PIPELINE_STORAGE_KEY = 'yuyan_deploy_active_pipeline_id';

interface UseNginxDeployPipelinesParams {
  ensureLoggedIn: () => boolean;
  allTargets: Ref<DeployTarget[]>;
  userName: Ref<string>;
}

/**
 * 管理前端多环境发布编排状态。
 * @param params 鉴权与目标缓存依赖
 * @returns 编排响应式状态与操作方法
 */
export function useNginxDeployPipelines(params: UseNginxDeployPipelinesParams) {
  const pipelines = ref<DeployPipeline[]>([]);
  const pipelinesLoading = ref(false);
  const activePipelineId = ref<number | null>(null);
  const activeToStageId = ref<number | null>(null);

  const matrix = ref<DeployPipelineMatrix | null>(null);
  const matrixLoading = ref(false);
  const filterPill = ref<PipelineMatrixFilterPill>('all');
  const keyword = ref('');
  const selectedSourceTargetIds = ref<number[]>([]);

  // 链路配置抽屉状态
  const configDrawerOpen = ref(false);
  const configDrawerSaving = ref(false);
  const editingPipeline = ref<DeployPipeline | null>(null);

  // 批量同步抽屉状态（Phase 4 完整承接）
  const batchDrawerOpen = ref(false);

  /** 当前激活编排对象 */
  const activePipeline = computed(
    () => pipelines.value.find((item) => item.id === activePipelineId.value) || null
  );

  /** 过滤后的版本对齐矩阵行 */
  const filteredMatrixRows = computed(() =>
    filterPipelineMatrixRows(matrix.value?.rows || [], filterPill.value, keyword.value)
  );

  /** `sourceTargetId -> 下游编排入口` 索引（用于目标列表与发布历史零额外请求展示） */
  const targetPipelineBadgeMap = computed(() =>
    buildTargetPipelineBadgeMap(pipelines.value, params.allTargets.value)
  );

  /**
   * 获取指定目标命中的首个下游编排入口。
   * @param targetId 部署目标 ID
   * @returns 下游编排徽标或 null
   */
  const getTargetPrimaryPipelineBadge = (targetId?: number | null): TargetPipelineBadge | null => {
    const id = Number(targetId || 0);
    if (!id) return null;
    return targetPipelineBadgeMap.value.get(id)?.[0] || null;
  };

  /** 清空全部编排状态（退出登录/切换团队时调用） */
  const clearPipelineData = () => {
    pipelines.value = [];
    activePipelineId.value = null;
    activeToStageId.value = null;
    matrix.value = null;
    selectedSourceTargetIds.value = [];
    filterPill.value = 'all';
    keyword.value = '';
  };

  /**
   * 刷新当前激活编排的版本对齐矩阵。
   * @param options 刷新选项
   */
  const refreshPipelineMatrix = async (options: { signal?: AbortSignal; silent?: boolean } = {}) => {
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
      // 自动剔除已不可勾选的残留勾选项
      const validIds = new Set(data.rows.filter((r) => r.canPromote).map((r) => r.sourceTarget.id));
      selectedSourceTargetIds.value = selectedSourceTargetIds.value.filter((id) => validIds.has(id));
    } finally {
      if (!options.silent) matrixLoading.value = false;
    }
  };

  /**
   * 刷新编排链路列表并同步刷新激活链路矩阵。
   * @param signal 取消信号
   * @param options 刷新选项
   */
  const refreshPipelineList = async (signal?: AbortSignal, options: { loadMatrix?: boolean; silent?: boolean } = {}) => {
    if (!params.ensureLoggedIn()) return;
    if (!options.silent) pipelinesLoading.value = true;
    try {
      const list = await listDeployPipelines(signal);
      pipelines.value = list;
      const storedId = Number(localStorage.getItem(ACTIVE_PIPELINE_STORAGE_KEY) || 0);
      const preferredId = activePipelineId.value || storedId;
      const matched = list.find((item) => item.id === preferredId) || list[0] || null;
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
      if (options.loadMatrix !== false) {
        await refreshPipelineMatrix({ signal, silent: options.silent });
      }
    } finally {
      if (!options.silent) pipelinesLoading.value = false;
    }
  };

  /** 切换当前编排链路 */
  const selectPipeline = async (pipelineId: number) => {
    if (activePipelineId.value === pipelineId) return;
    activePipelineId.value = pipelineId;
    activeToStageId.value = null;
    selectedSourceTargetIds.value = [];
    localStorage.setItem(ACTIVE_PIPELINE_STORAGE_KEY, String(pipelineId));
    try {
      await refreshPipelineMatrix();
    } catch (error) {
      message.error(getErrorMessage(error));
    }
  };

  /** 切换当前查看的相邻流转阶段（如多级链路中切换 SIT→UAT / UAT→PROD） */
  const selectTransition = async (toStageId: number) => {
    if (activeToStageId.value === toStageId) return;
    activeToStageId.value = toStageId;
    selectedSourceTargetIds.value = [];
    try {
      await refreshPipelineMatrix();
    } catch (error) {
      message.error(getErrorMessage(error));
    }
  };

  /** 打开新建编排抽屉 */
  const openCreatePipeline = () => {
    if (!params.ensureLoggedIn()) return;
    editingPipeline.value = null;
    configDrawerOpen.value = true;
  };

  /** 打开编辑当前编排抽屉 */
  const openEditPipeline = (pipeline?: DeployPipeline | null) => {
    if (!params.ensureLoggedIn()) return;
    const target = pipeline || activePipeline.value;
    if (!target) return;
    editingPipeline.value = target;
    configDrawerOpen.value = true;
  };

  /** 保存编排链路（新建或编辑） */
  const savePipeline = async (payload: DeployPipelinePayload) => {
    if (!params.ensureLoggedIn()) return;
    configDrawerSaving.value = true;
    try {
      const saved = editingPipeline.value
        ? await updateDeployPipeline(editingPipeline.value.id, payload)
        : await createDeployPipeline({ ...payload, createdBy: params.userName.value || '' });
      message.success(editingPipeline.value ? '编排链路已更新' : '编排链路已创建');
      configDrawerOpen.value = false;
      activePipelineId.value = saved.id;
      localStorage.setItem(ACTIVE_PIPELINE_STORAGE_KEY, String(saved.id));
      await refreshPipelineList(undefined, { loadMatrix: true });
    } catch (error) {
      message.error(getErrorMessage(error));
    } finally {
      configDrawerSaving.value = false;
    }
  };

  /** 删除编排链路 */
  const removePipeline = async (pipelineId: number) => {
    if (!params.ensureLoggedIn()) return;
    try {
      await deleteDeployPipeline(pipelineId);
      message.success('编排链路已删除（已派生的下游目标已自动保留并解除托管）');
      if (activePipelineId.value === pipelineId) {
        activePipelineId.value = null;
        activeToStageId.value = null;
      }
      await refreshPipelineList(undefined, { loadMatrix: true });
    } catch (error) {
      message.error(getErrorMessage(error));
    }
  };

  /** 保存单项目例外覆盖（手动绑定下游目标 / 切换重建模式 / 排除） */
  const savePipelineOverride = async (pipelineId: number, payload: DeployPipelineOverridePayload, successTip = '已保存应用同步规则') => {
    if (!params.ensureLoggedIn()) return;
    try {
      await upsertDeployPipelineOverride(pipelineId, payload);
      message.success(successTip);
      await refreshPipelineList(undefined, { loadMatrix: true, silent: true });
    } catch (error) {
      message.error(getErrorMessage(error));
    }
  };

  /** 删除单项目例外覆盖（恢复继承链路默认） */
  const removePipelineOverride = async (pipelineId: number, overrideId: number) => {
    if (!params.ensureLoggedIn()) return;
    try {
      await deleteDeployPipelineOverride(pipelineId, overrideId);
      message.success('已恢复继承链路默认规则');
      await refreshPipelineList(undefined, { loadMatrix: true, silent: true });
    } catch (error) {
      message.error(getErrorMessage(error));
    }
  };

  return {
    pipelines,
    pipelinesLoading,
    activePipelineId,
    activePipeline,
    activeToStageId,
    matrix,
    matrixLoading,
    filterPill,
    keyword,
    filteredMatrixRows,
    selectedSourceTargetIds,
    targetPipelineBadgeMap,
    getTargetPrimaryPipelineBadge,
    configDrawerOpen,
    configDrawerSaving,
    editingPipeline,
    batchDrawerOpen,
    clearPipelineData,
    refreshPipelineList,
    refreshPipelineMatrix,
    selectPipeline,
    selectTransition,
    openCreatePipeline,
    openEditPipeline,
    savePipeline,
    removePipeline,
    savePipelineOverride,
    removePipelineOverride,
  };
}
