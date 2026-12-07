/**
 * 「一键智能生成编排」向导核心状态与规则预览 Composable。
 * @description 负责拉取智能推荐链路、维护多阶段服务器与基准目录草稿、防抖调用后端规则预览、
 * 处理单应用排除与目录外自定义下游路径，并支持一键新建或升级覆盖已有同服务器编排链路。
 */

import { computed, reactive, ref, watch } from 'vue';
import message from 'ant-design-vue/es/message';
import type { DeployServer, DeployTarget } from '@/api/deploy';
import {
  createDeployPipeline,
  getDeployPipelineSuggestions,
  previewDraftDeployPipeline,
  updateDeployPipeline,
  upsertDeployPipelineOverride,
  type DeployPipeline,
  type DeployPipelinePayload,
  type PipelineDraftPreviewResult,
  type PipelineScopeMode,
  type PipelineServerProfile,
  type PipelineSuggestion,
  type PromotionSyncMode,
} from '@/api/deployPipeline';
import { getErrorMessage } from '@/views/NginxDeploy/utils';
import { ENV_LABEL_PRESETS, inferLocalServerBaseRoot } from '../../../hooks/pipelineCanvasPolicy';

/** 草稿阶段项 */
export interface AutoGenStageDraft {
  uid: string;
  envLabel: string;
  serverId?: number;
  scopeMode: PipelineScopeMode;
  baseDeployRoot: string;
  syncMode: PromotionSyncMode;
}

export interface UsePipelineAutoGenerateOptions {
  open: () => boolean;
  servers: () => DeployServer[];
  allTargets: () => DeployTarget[];
  userName: () => string;
  onSuccess: (pipeline: DeployPipeline, mode: 'created' | 'updated') => void;
  onClose: () => void;
}

let uidSeq = 1;
const nextUid = () => `auto-stage-${Date.now()}-${uidSeq++}`;

/**
 * 构建「一键智能生成编排」向导状态。
 * @param options 外部响应式参数与回调
 */
export function usePipelineAutoGenerate(options: UsePipelineAutoGenerateOptions) {
  const loadingSuggestions = ref(false);
  const previewLoading = ref(false);
  const submitting = ref(false);
  const previewError = ref('');

  const suggestions = ref<PipelineSuggestion[]>([]);
  const serverProfiles = ref<PipelineServerProfile[]>([]);
  const activeSuggestionKey = ref<string>('');
  const preview = ref<PipelineDraftPreviewResult | null>(null);
  const activeTransitionIndex = ref(0);

  const form = reactive<{
    name: string;
    description: string;
    scopeMode: PipelineScopeMode;
    syncMode: PromotionSyncMode;
    stages: AutoGenStageDraft[];
  }>({
    name: '',
    description: '',
    scopeMode: 'server',
    syncMode: 'artifactSync',
    stages: [],
  });

  /** 按 `${toStageOrder}:${sourceTargetId}` 记录用户取消勾选排除的应用 */
  const excludedMap = ref<Record<string, boolean>>({});
  /** 按 `${toStageOrder}:${sourceTargetId}` 记录用户为目录外应用手填的下游绝对路径 */
  const customRootMap = ref<Record<string, string>>({});

  let previewTimer: ReturnType<typeof setTimeout> | null = null;
  let previewAbort: AbortController | null = null;

  const profileByServerId = computed(() => {
    const map = new Map<number, PipelineServerProfile>();
    for (const p of serverProfiles.value) {
      map.set(p.serverId, p);
    }
    return map;
  });

  /** 获取某服务器可选的基准目录候选（优先后端画像，兜底前端本地推断） */
  const getBaseRootCandidates = (serverId?: number) => {
    if (!serverId) return [];
    const fromProfile = profileByServerId.value.get(Number(serverId))?.baseRootCandidates;
    if (fromProfile?.length) return fromProfile;
    const srv = options.servers().find((s) => Number(s.id) === Number(serverId));
    return inferLocalServerBaseRoot(srv, options.allTargets()).candidates;
  };

  /** 自动根据阶段服务器与环境标签拼装清晰链路名 */
  const buildAutoPipelineName = () => {
    const serverMap = new Map(options.servers().map((s) => [Number(s.id), s.name]));
    const names = form.stages.map((st) => (st.serverId ? serverMap.get(Number(st.serverId)) : '')).filter(Boolean);
    const envs = form.stages.map((st) => st.envLabel.trim()).filter(Boolean);
    if (names.length >= 2) {
      return `${names.join(' → ')}（${envs.join(' → ')}）`;
    }
    return envs.length >= 2 ? `前端多环境 ${envs.join(' → ')} 发布链路` : '前端多环境同步链路';
  };

  /** 汇总当前用户设置的草稿覆盖项（排除 + 自定义下游路径） */
  const buildDraftOverrides = (): NonNullable<DeployPipelinePayload['overrides']> => {
    const items = new Map<
      string,
      {
        sourceTargetId: number;
        toStageOrder: number;
        excluded?: boolean;
        customDeployRoot?: string;
      }
    >();

    for (const [k, excluded] of Object.entries(excludedMap.value)) {
      if (!excluded) continue;
      const [orderStr, sidStr] = k.split(':');
      const toStageOrder = Number(orderStr);
      const sourceTargetId = Number(sidStr);
      if (!sourceTargetId || toStageOrder <= 0) continue;
      items.set(k, { sourceTargetId, toStageOrder, excluded: true });
    }

    for (const [k, rawRoot] of Object.entries(customRootMap.value)) {
      const cleanRoot = String(rawRoot || '').trim();
      if (!cleanRoot) continue;
      const [orderStr, sidStr] = k.split(':');
      const toStageOrder = Number(orderStr);
      const sourceTargetId = Number(sidStr);
      if (!sourceTargetId || toStageOrder <= 0) continue;
      const prev = items.get(k) || { sourceTargetId, toStageOrder };
      prev.customDeployRoot = cleanRoot;
      items.set(k, prev);
    }

    return Array.from(items.values());
  };

  /** 构造阶段提交结构 */
  const buildStagesPayload = (): DeployPipelinePayload['stages'] =>
    form.stages.map((st, idx) => ({
      envLabel: st.envLabel.trim() || ENV_LABEL_PRESETS[idx] || `ENV-${idx + 1}`,
      serverId: Number(st.serverId || 0),
      scopeMode: form.scopeMode,
      baseDeployRoot: st.baseDeployRoot.trim(),
      anchorTargetId: null,
      syncMode: idx === 0 ? 'artifactSync' : form.syncMode,
    }));

  /** 立即请求后端草稿规则预览 */
  const runPreviewNow = async () => {
    const validStages = form.stages.filter((st) => Number(st.serverId || 0) > 0);
    if (validStages.length < 2 || validStages.length !== form.stages.length) {
      preview.value = null;
      previewError.value = '';
      return;
    }
    previewAbort?.abort();
    previewAbort = new AbortController();
    previewLoading.value = true;
    previewError.value = '';
    try {
      const res = await previewDraftDeployPipeline(
        {
          stages: buildStagesPayload(),
          overrides: buildDraftOverrides(),
        },
        previewAbort.signal
      );
      preview.value = res;
      if (activeTransitionIndex.value >= res.transitions.length) {
        activeTransitionIndex.value = 0;
      }
    } catch (error: any) {
      if (error?.name === 'CanceledError' || error?.code === 'ERR_CANCELED') return;
      previewError.value = getErrorMessage(error);
    } finally {
      previewLoading.value = false;
    }
  };

  /** 防抖触发规则预览 */
  const schedulePreview = (delayMs = 180) => {
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = setTimeout(() => {
      previewTimer = null;
      void runPreviewNow();
    }, delayMs);
  };

  /** 一键应用某条智能推荐卡片 */
  const applySuggestion = (suggestion: PipelineSuggestion) => {
    activeSuggestionKey.value = suggestion.key;
    form.name = suggestion.name;
    form.description = suggestion.description;
    form.scopeMode = suggestion.stages[0]?.scopeMode || 'server';
    form.syncMode = suggestion.stages[1]?.syncMode || 'artifactSync';
    form.stages = suggestion.stages.map((st) => ({
      uid: nextUid(),
      envLabel: st.envLabel,
      serverId: st.serverId,
      scopeMode: st.scopeMode,
      baseDeployRoot: st.baseDeployRoot || '',
      syncMode: st.syncMode,
    }));
    excludedMap.value = {};
    customRootMap.value = {};
    activeTransitionIndex.value = 0;
    void runPreviewNow();
  };

  /** 初始化默认空白 2 阶段草稿 */
  const initBlankDraft = () => {
    activeSuggestionKey.value = '';
    const srvList = options.servers();
    const first = srvList[0];
    const second = srvList[1];
    form.scopeMode = 'server';
    form.syncMode = 'artifactSync';
    form.stages = [
      {
        uid: nextUid(),
        envLabel: 'SIT',
        serverId: first?.id,
        scopeMode: 'server',
        baseDeployRoot: first ? getBaseRootCandidates(first.id)[0]?.path || '' : '',
        syncMode: 'artifactSync',
      },
      {
        uid: nextUid(),
        envLabel: 'UAT',
        serverId: second?.id,
        scopeMode: 'server',
        baseDeployRoot: second ? getBaseRootCandidates(second.id)[0]?.path || '' : '',
        syncMode: 'artifactSync',
      },
    ];
    form.name = buildAutoPipelineName();
    form.description = '';
    excludedMap.value = {};
    customRootMap.value = {};
    activeTransitionIndex.value = 0;
    if (first && second) {
      void runPreviewNow();
    } else {
      preview.value = null;
    }
  };

  /** 打开弹窗时加载推荐建议并自动填充最佳方案 */
  const loadSuggestions = async () => {
    loadingSuggestions.value = true;
    previewError.value = '';
    try {
      const res = await getDeployPipelineSuggestions();
      suggestions.value = res.suggestions || [];
      serverProfiles.value = res.serverProfiles || [];
      if (suggestions.value.length > 0) {
        applySuggestion(suggestions.value[0]);
      } else {
        initBlankDraft();
      }
    } catch (error) {
      suggestions.value = [];
      initBlankDraft();
      previewError.value = getErrorMessage(error);
    } finally {
      loadingSuggestions.value = false;
    }
  };

  /** 切换某阶段服务器时自动推断基准目录并更新建议名称 */
  const handleStageServerChange = (index: number, serverId: number) => {
    const stage = form.stages[index];
    if (!stage) return;
    stage.serverId = serverId;
    const profile = profileByServerId.value.get(Number(serverId));
    const candidates = getBaseRootCandidates(serverId);
    stage.baseDeployRoot = profile?.recommendedBaseRoot || candidates[0]?.path || '';
    if (profile?.inferredEnvLabel) {
      const usedOther = new Set(
        form.stages.filter((_, i) => i !== index).map((s) => s.envLabel.trim().toUpperCase())
      );
      if (!usedOther.has(profile.inferredEnvLabel.toUpperCase())) {
        stage.envLabel = profile.inferredEnvLabel;
      }
    }
    activeSuggestionKey.value = '';
    form.name = buildAutoPipelineName();
    schedulePreview(80);
  };

  /** 修改某阶段基准目录 */
  const handleStageBaseRootChange = (index: number, value: string) => {
    const stage = form.stages[index];
    if (!stage) return;
    stage.baseDeployRoot = value;
    schedulePreview(220);
  };

  /** 切换全局纳管模式（整服前端 / 目录空间） */
  const handleScopeModeChange = (mode: PipelineScopeMode) => {
    form.scopeMode = mode;
    form.stages.forEach((st) => {
      st.scopeMode = mode;
    });
    schedulePreview(80);
  };

  /** 切换默认同步方式 */
  const handleSyncModeChange = (mode: PromotionSyncMode) => {
    form.syncMode = mode;
    form.stages.forEach((st, idx) => {
      st.syncMode = idx === 0 ? 'artifactSync' : mode;
    });
    schedulePreview(80);
  };

  /** 追加下游阶段（如 PRE / PROD） */
  const addStage = () => {
    if (form.stages.length >= 4) {
      message.info('建议单条编排链路控制在 4 个阶段以内');
      return;
    }
    const usedLabels = new Set(form.stages.map((s) => s.envLabel.trim().toUpperCase()));
    const nextLabel =
      ENV_LABEL_PRESETS.find((label) => !usedLabels.has(label)) || `ENV-${form.stages.length + 1}`;
    const usedServerIds = new Set(form.stages.map((s) => Number(s.serverId || 0)).filter(Boolean));
    const nextSrv = options.servers().find((s) => !usedServerIds.has(Number(s.id)));
    form.stages.push({
      uid: nextUid(),
      envLabel: nextLabel,
      serverId: nextSrv?.id,
      scopeMode: form.scopeMode,
      baseDeployRoot: nextSrv ? getBaseRootCandidates(nextSrv.id)[0]?.path || '' : '',
      syncMode: form.syncMode,
    });
    form.name = buildAutoPipelineName();
    if (nextSrv) schedulePreview(80);
  };

  /** 删除指定阶段（至少保留 2 个） */
  const removeStage = (index: number) => {
    if (form.stages.length <= 2) return;
    form.stages.splice(index, 1);
    form.name = buildAutoPipelineName();
    schedulePreview(80);
  };

  /** 勾选或取消勾选某源应用参与同步 */
  const toggleRowIncluded = (toStageOrder: number, sourceTargetId: number, included: boolean) => {
    const key = `${toStageOrder}:${sourceTargetId}`;
    const next = { ...excludedMap.value };
    if (included) {
      delete next[key];
    } else {
      next[key] = true;
    }
    excludedMap.value = next;
    schedulePreview(120);
  };

  /** 为目录外独立应用指定下游绝对部署路径 */
  const setRowCustomDeployRoot = (toStageOrder: number, sourceTargetId: number, deployRoot: string) => {
    const key = `${toStageOrder}:${sourceTargetId}`;
    customRootMap.value = {
      ...customRootMap.value,
      [key]: deployRoot,
    };
    schedulePreview(320);
  };

  /** 应用后端为当前流转边推荐的基准目录配对 */
  const applyRecommendedRootsForTransition = (transitionIdx: number) => {
    const tr = preview.value?.transitions?.[transitionIdx];
    if (!tr) return;
    if (tr.recommendedFromBaseRoot && form.stages[tr.fromStageOrder]) {
      form.stages[tr.fromStageOrder].baseDeployRoot = tr.recommendedFromBaseRoot;
    }
    if (tr.recommendedToBaseRoot && form.stages[tr.toStageOrder]) {
      form.stages[tr.toStageOrder].baseDeployRoot = tr.recommendedToBaseRoot;
    }
    schedulePreview(60);
  };

  /** 当前预览中激活展示的流转边 */
  const activeTransition = computed(
    () => preview.value?.transitions?.[activeTransitionIndex.value] || preview.value?.transitions?.[0] || null
  );

  /** 基础表单校验 */
  const validateBeforeSubmit = (): boolean => {
    if (!form.name.trim()) {
      message.warning('请填写编排链路名称');
      return false;
    }
    if (form.stages.length < 2) {
      message.warning('至少需要配置 2 个环境阶段');
      return false;
    }
    const seenServers = new Set<number>();
    const seenLabels = new Set<string>();
    for (let i = 0; i < form.stages.length; i += 1) {
      const st = form.stages[i];
      const label = st.envLabel.trim();
      if (!label) {
        message.warning(`请填写第 ${i + 1} 个阶段的环境名称`);
        return false;
      }
      if (seenLabels.has(label.toLowerCase())) {
        message.warning(`环境名称「${label}」重复，请区分`);
        return false;
      }
      seenLabels.add(label.toLowerCase());
      if (!st.serverId) {
        message.warning(`请为阶段「${label}」选择部署服务器`);
        return false;
      }
      if (form.scopeMode === 'server' && seenServers.has(Number(st.serverId))) {
        message.warning(`整服前端模式下，同一台服务器不能在同一条链路中重复出现`);
        return false;
      }
      seenServers.add(Number(st.serverId));
      if (form.scopeMode === 'root' && !st.baseDeployRoot.trim()) {
        message.warning(`目录空间模式下，请为阶段「${label}」填写基准部署目录`);
        return false;
      }
    }
    return true;
  };

  /** 一键提交生成新链路，或直接升级覆盖同服务器既有链路 */
  const handleSubmit = async (upgradeExistingId?: number | null) => {
    if (!validateBeforeSubmit()) return;
    submitting.value = true;
    try {
      const overrides = buildDraftOverrides();
      const payload: DeployPipelinePayload = {
        name: form.name.trim(),
        description: form.description.trim(),
        enabled: true,
        createdBy: options.userName() || '',
        stages: buildStagesPayload(),
        overrides,
      };

      let saved: DeployPipeline;
      let mode: 'created' | 'updated' = 'created';

      if (upgradeExistingId) {
        saved = await updateDeployPipeline(upgradeExistingId, {
          name: payload.name,
          description: payload.description,
          enabled: true,
          stages: payload.stages,
        });
        // 同步写入本次在预览中调整的排除项与目录外自定义路径
        if (overrides.length > 0 && saved.stages?.length >= 2) {
          for (const ov of overrides) {
            const targetStage = saved.stages[ov.toStageOrder ?? 1];
            if (!targetStage) continue;
            await upsertDeployPipelineOverride(saved.id, {
              sourceTargetId: ov.sourceTargetId,
              toStageId: targetStage.id,
              excluded: Boolean(ov.excluded),
              customDeployRoot: ov.customDeployRoot || '',
            });
          }
        }
        mode = 'updated';
        message.success(`已升级编排「${saved.name}」并合并全部前端应用`);
      } else {
        saved = await createDeployPipeline(payload);
        mode = 'created';
        message.success(`已一键生成编排「${saved.name}」`);
      }

      options.onSuccess(saved, mode);
      options.onClose();
    } catch (error) {
      message.error(getErrorMessage(error));
    } finally {
      submitting.value = false;
    }
  };

  watch(
    () => options.open(),
    (isOpen) => {
      if (isOpen) {
        void loadSuggestions();
      } else {
        if (previewTimer) clearTimeout(previewTimer);
        previewAbort?.abort();
      }
    }
  );

  return {
    loadingSuggestions,
    previewLoading,
    submitting,
    previewError,
    suggestions,
    serverProfiles,
    activeSuggestionKey,
    preview,
    activeTransitionIndex,
    activeTransition,
    form,
    excludedMap,
    customRootMap,
    getBaseRootCandidates,
    applySuggestion,
    handleStageServerChange,
    handleStageBaseRootChange,
    handleScopeModeChange,
    handleSyncModeChange,
    addStage,
    removeStage,
    toggleRowIncluded,
    setRowCustomDeployRoot,
    applyRecommendedRootsForTransition,
    handleSubmit,
  };
}
