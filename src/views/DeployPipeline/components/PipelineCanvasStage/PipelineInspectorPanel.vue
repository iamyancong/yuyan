<script setup lang="ts">
import { computed } from 'vue';
import {
  BranchesOutlined,
  CloseOutlined,
  CloudServerOutlined,
  DeleteOutlined,
  EyeOutlined,
  LockOutlined,
  ReloadOutlined,
  SettingOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons-vue';
import { YButton } from '@yss-ui/components/lite';
import type { DeployServer, DeployTarget } from '@/api/deploy';
import type { DeployPipelineMatrix, PipelineScopeMode, PromotionSyncMode } from '@/api/deployPipeline';
import {
  YUYAN_SELECT_CLASS,
  YUYAN_SELECT_DROPDOWN_CLASS,
  createPortalAnchorSelectOptions,
  createServerSelectOptions,
} from '@/utils/selectOptions';
import { EDGE_SYNC_MODE_CARDS, ENV_LABEL_PRESETS, STAGE_SCOPE_MODE_OPTIONS } from '../../constant';
import {
  AUTO_SYNC_REBUILD_DISABLED_TIP,
  buildAppAutoSyncRunItems,
  canEnableEdgeAutoSync,
  canToggleEdgeAutoSync,
  formatAutoSyncLastRunMeta,
} from '../../hooks/pipelineAutoSyncPolicy';
import { countStageScopedApps, inferLocalServerBaseRoot } from '../../hooks/pipelineCanvasPolicy';
import type {
  CanvasSelection,
  PipelineMetaDraft,
  PipelinePromotionFlowEdge,
  PipelineStageFlowNode,
} from '../../types';

defineOptions({ name: 'PipelineInspectorPanel' });

const props = defineProps<{
  selection: CanvasSelection;
  editable: boolean;
  /** 只读账号：不显示「进入编排」入口 */
  readonly?: boolean;
  meta: PipelineMetaDraft;
  matrix?: DeployPipelineMatrix | null;
  nodes: PipelineStageFlowNode[];
  edges: PipelinePromotionFlowEdge[];
  servers: DeployServer[];
  allTargets: DeployTarget[];
  assetsLoading?: boolean;
}>();

const emit = defineEmits<{
  close: [];
  enterEdit: [];
  refreshAssets: [];
  updateMeta: [patch: Partial<PipelineMetaDraft>];
  updateNode: [
    nodeId: string,
    patch: {
      envLabel?: string;
      scopeMode?: PipelineScopeMode;
      baseDeployRoot?: string;
      serverId?: number;
      anchorTargetId?: number | null;
    },
  ];
  removeNode: [nodeId: string];
  updateEdgeMode: [edgeId: string, syncMode: PromotionSyncMode];
  toggleEdgeAutoSync: [edgeId: string];
  removeEdge: [edgeId: string];
}>();

/** 当前选中的节点对象 */
const selectedNode = computed(() => {
  const sel = props.selection;
  return sel.kind === 'node' ? props.nodes.find((n) => n.id === sel.id) || null : null;
});

/** 当前选中的连线对象 */
const selectedEdge = computed(() => {
  const sel = props.selection;
  return sel.kind === 'edge' ? props.edges.find((e) => e.id === sel.id) || null : null;
});

/** 当前连线对应的上游/下游节点 */
const edgeSourceNode = computed(() =>
  selectedEdge.value ? props.nodes.find((n) => n.id === selectedEdge.value!.source) || null : null
);
const edgeTargetNode = computed(() =>
  selectedEdge.value ? props.nodes.find((n) => n.id === selectedEdge.value!.target) || null : null
);

/** 所有前端部署目标（门户主应用排在最前） */
const frontendTargets = computed(() =>
  (props.allTargets || [])
    .filter((item) => (item.projectType || 'frontend') === 'frontend')
    .slice()
    .sort((a, b) => {
      const aMain = a.applicationKind === 'main' ? 0 : 1;
      const bMain = b.applicationKind === 'main' ? 0 : 1;
      return aMain - bMain || a.projectName.localeCompare(b.projectName);
    })
);

/** 部署服务器双行下拉选项（主标题服务器名，副标题 IP） */
const serverOptions = computed(() => createServerSelectOptions(props.servers));

/** 当前选中节点所属服务器的可选门户主应用双行列表 */
const anchorOptions = computed(() => {
  const serverId = selectedNode.value?.data.serverId;
  if (!serverId) return [];
  const filtered = frontendTargets.value.filter((item) => Number(item.serverId) === Number(serverId));
  return createPortalAnchorSelectOptions(filtered);
});

/** 当前选中节点的有效作用域模式 */
const selectedScopeMode = computed<PipelineScopeMode>(() => {
  const node = selectedNode.value;
  if (!node) return 'server';
  return node.data.scopeMode || (node.data.anchorTargetId ? 'anchor' : 'server');
});

/** 当前选中节点所属服务器的基准目录候选列表 */
const baseRootCandidates = computed(() => {
  const serverId = selectedNode.value?.data.serverId;
  if (!serverId) return [];
  const srv = props.servers.find((s) => Number(s.id) === Number(serverId));
  return inferLocalServerBaseRoot(srv, props.allTargets).candidates;
});

/** 当前选中节点按作用域自动纳入的前端应用预览 */
const discoveredStageApps = computed(() => {
  const node = selectedNode.value;
  if (!node?.data.serverId) return [];
  return countStageScopedApps(
    {
      serverId: node.data.serverId,
      scopeMode: selectedScopeMode.value,
      baseDeployRoot: node.data.baseDeployRoot,
      anchorTargetId: node.data.anchorTargetId,
      anchorDeployRoot: node.data.anchorDeployRoot,
    },
    frontendTargets.value
  ).items.map((item) => ({
    id: item.target.id,
    projectName: item.target.projectName,
    role: item.role,
    remark: item.target.remark || '',
    relativePath: item.relativePath,
    deployRoot: item.target.deployRoot,
  }));
});

/** 当前纳管范围说明（编排态展示为提示文案，监控态收进标签悬浮提示） */
const selectedScopeDescription = computed(
  () => STAGE_SCOPE_MODE_OPTIONS.find((opt) => opt.value === selectedScopeMode.value)?.description || ''
);

/** 已纳入应用角色短标签 */
const STAGE_APP_ROLE_LABEL: Record<'anchor' | 'micro' | 'linked', string> = {
  anchor: '主',
  micro: '微',
  linked: '独',
};

type StageAppItem = (typeof discoveredStageApps.value)[number];

/** 已纳入应用展示路径：优先相对路径，否则展示完整部署根目录（列表内从左侧省略，保留尾部目录） */
const formatStageAppPath = (app: StageAppItem) => (app.relativePath ? `/${app.relativePath}` : app.deployRoot);

/** 已纳入应用悬浮提示：完整名称 + 备注 + 完整部署根目录 */
const formatStageAppTooltip = (app: StageAppItem) =>
  [`${app.projectName}${app.remark ? `（${app.remark}）` : ''}`, app.deployRoot].filter(Boolean).join('\n');

/** 连线相对路径实时映射示例 */
const edgeMappingExample = computed(() => {
  const fromRoot = (
    edgeSourceNode.value?.data.baseDeployRoot ||
    edgeSourceNode.value?.data.anchorDeployRoot ||
    ''
  ).replace(/\/+$/, '');
  const toRoot = (
    edgeTargetNode.value?.data.baseDeployRoot ||
    edgeTargetNode.value?.data.anchorDeployRoot ||
    ''
  ).replace(/\/+$/, '');
  if (!fromRoot || !toRoot) return null;
  return {
    from: `${fromRoot}/micro-app`,
    to: `${toRoot}/micro-app`,
  };
});

/** 当前选中连线是否允许开启自动同步 */
const selectedEdgeCanAutoSync = computed(() => canEnableEdgeAutoSync(selectedEdge.value?.data?.syncMode));

/** 当前选中连线是否允许切换自动同步（已开启时任何模式均允许关闭） */
const selectedEdgeCanToggleAutoSync = computed(() =>
  canToggleEdgeAutoSync(selectedEdge.value?.data?.syncMode, Boolean(selectedEdge.value?.data?.autoSync))
);

/** 当前选中连线最近一次自动同步摘要 */
const selectedEdgeAutoSyncLastRun = computed(() =>
  formatAutoSyncLastRunMeta(selectedEdge.value?.data?.autoSyncLastRun)
);

/** 当前选中连线各应用最近一次自动同步列表（来自当前流转边矩阵行） */
const selectedEdgeAppAutoSyncRuns = computed(() => {
  const edgeToStageId = Number(selectedEdge.value?.data?.toStageId || 0);
  const matrixToStageId = Number(props.matrix?.activeTransition?.toStageId || 0);
  if (!edgeToStageId || !matrixToStageId || edgeToStageId !== matrixToStageId) return [];
  return buildAppAutoSyncRunItems(props.matrix?.rows);
});

/** 检查器标题 */
const headerTitle = computed(() => {
  if (selectedNode.value) return `节点 · ${selectedNode.value.data.envLabel || '未命名'}`;
  if (selectedEdge.value) return '晋级连线策略';
  return '编排链路属性';
});

const handleServerSelect = (serverId: number) => {
  if (!selectedNode.value) return;
  const candidates = frontendTargets.value.filter((item) => Number(item.serverId) === Number(serverId));
  const preferredMain = candidates.find((item) => item.applicationKind === 'main') || candidates[0];
  const srv = props.servers.find((s) => Number(s.id) === Number(serverId));
  const inferredRoot = inferLocalServerBaseRoot(srv, props.allTargets).recommendedRoot;
  emit('updateNode', selectedNode.value.id, {
    serverId,
    baseDeployRoot: inferredRoot,
    anchorTargetId: selectedScopeMode.value === 'anchor' ? preferredMain?.id ?? null : null,
  });
};

const handleScopeModeChange = (mode: PipelineScopeMode) => {
  if (!selectedNode.value) return;
  const node = selectedNode.value;
  if (mode === 'anchor') {
    const candidates = frontendTargets.value.filter((item) => Number(item.serverId) === Number(node.data.serverId));
    const preferredMain = candidates.find((item) => item.applicationKind === 'main') || candidates[0];
    emit('updateNode', node.id, {
      scopeMode: mode,
      anchorTargetId: node.data.anchorTargetId || preferredMain?.id || null,
    });
    return;
  }
  const srv = props.servers.find((s) => Number(s.id) === Number(node.data.serverId));
  const inferredRoot = node.data.baseDeployRoot || inferLocalServerBaseRoot(srv, props.allTargets).recommendedRoot;
  emit('updateNode', node.id, {
    scopeMode: mode,
    baseDeployRoot: inferredRoot,
    anchorTargetId: null,
  });
};
</script>

<template>
  <aside class="c4d-inspector-panel" @click.stop>
    <div class="c4d-inspector-panel__head">
      <span class="head-title">
        <CloudServerOutlined v-if="selectedNode" style="color: var(--primary-color-text)" />
        <BranchesOutlined v-else-if="selectedEdge" style="color: var(--primary-color-text)" />
        <SettingOutlined v-else style="color: var(--primary-color-text)" />
        <span>{{ headerTitle }}</span>
      </span>
      <button type="button" class="c4d-ctrl-btn is-icon-only" title="收起属性检查器（可在画布右上角重新展开）" @click="emit('close')">
        <CloseOutlined />
      </button>
    </div>

    <div class="c4d-inspector-panel__body">
      <!-- 监控态提示：窄面板内采用紧凑横条，避免 a-alert 标题与按钮挤压换行 -->
      <div v-if="!editable" class="inspector-mode-notice" :class="{ 'is-readonly': readonly }">
        <div class="inspector-mode-notice__text">
          <strong><component :is="readonly ? LockOutlined : EyeOutlined" />{{ readonly ? '只读查看' : '运维监控态' }}</strong>
          <span>{{ readonly ? '当前账号仅可查看编排配置' : '切入编排态即可拖拽、连线与调整配置' }}</span>
        </div>
        <YButton v-if="!readonly" type="primary" size="small" @click="emit('enterEdit')">进入编排</YButton>
      </div>

      <!-- 模式 1：环境节点属性 -->
      <template v-if="selectedNode">
        <div class="inspector-field">
          <span class="inspector-field__label">环境名称</span>
          <a-input
            :value="selectedNode.data.envLabel"
            :disabled="!editable"
            size="small"
            placeholder="例如 SIT / UAT / PRE / PROD"
            @update:value="(val: string) => emit('updateNode', selectedNode!.id, { envLabel: val })"
          />
          <div v-if="editable" class="env-preset-chips">
            <button
              v-for="preset in ENV_LABEL_PRESETS"
              :key="preset"
              type="button"
              class="env-preset-chip"
              :class="{ 'is-active': selectedNode.data.envLabel.toUpperCase() === preset }"
              @click="emit('updateNode', selectedNode!.id, { envLabel: preset })"
            >
              {{ preset }}
            </button>
          </div>
        </div>

        <div class="inspector-field">
          <span class="inspector-field__label">
            <span>部署服务器</span>
            <button
              type="button"
              class="inspector-inline-refresh"
              :disabled="assetsLoading"
              title="重新拉取服务器列表"
              @click="emit('refreshAssets')"
            >
              <ReloadOutlined :spin="Boolean(assetsLoading)" />
              <span>刷新</span>
            </button>
          </span>
          <a-select
            :value="selectedNode.data.serverId"
            :disabled="!editable"
            :loading="assetsLoading"
            size="small"
            placeholder="请选择部署服务器"
            show-search
            option-filter-prop="searchKey"
            option-label-prop="title"
            :class="YUYAN_SELECT_CLASS"
            :popup-class-name="YUYAN_SELECT_DROPDOWN_CLASS"
            :dropdown-match-select-width="false"
            :dropdown-style="{ minWidth: '300px', maxWidth: '380px' }"
            :list-item-height="56"
            :list-height="280"
            :options="serverOptions"
            @change="(val: any) => handleServerSelect(Number(val))"
          >
            <template #notFoundContent>
              <div class="inspector-select-empty">
                <span>{{ servers.length === 0 ? '暂未拉取到服务器，请检查登录/鉴权态' : '无匹配服务器' }}</span>
                <a-button v-if="servers.length === 0" type="link" size="small" @click="emit('refreshAssets')">
                  立即刷新
                </a-button>
              </div>
            </template>
          </a-select>
        </div>

        <div class="inspector-field">
          <span class="inspector-field__label" :title="editable ? undefined : selectedScopeDescription">应用纳管范围</span>
          <a-segmented
            :value="selectedScopeMode"
            :disabled="!editable"
            size="small"
            block
            :options="STAGE_SCOPE_MODE_OPTIONS.map((opt) => ({ label: opt.shortLabel, value: opt.value }))"
            @change="(val: any) => handleScopeModeChange(val as PipelineScopeMode)"
          />
          <!-- 监控态隐藏编排引导说明（改为标签悬浮提示），为下方应用列表让出高度 -->
          <span v-if="editable" class="inspector-field__hint">{{ selectedScopeDescription }}</span>
        </div>

        <div v-if="selectedScopeMode === 'anchor'" class="inspector-field">
          <span class="inspector-field__label">门户主应用锚点</span>
          <a-select
            :value="selectedNode.data.anchorTargetId ?? undefined"
            :disabled="!editable || !selectedNode.data.serverId"
            size="small"
            placeholder="选择该环境下的门户主应用目标"
            show-search
            option-filter-prop="searchKey"
            option-label-prop="title"
            :class="YUYAN_SELECT_CLASS"
            :popup-class-name="YUYAN_SELECT_DROPDOWN_CLASS"
            :dropdown-match-select-width="false"
            :dropdown-style="{ minWidth: '320px', maxWidth: '420px' }"
            :list-item-height="56"
            :list-height="280"
            :options="anchorOptions"
            @change="(val: any) => emit('updateNode', selectedNode!.id, { anchorTargetId: Number(val) })"
          />
          <span v-if="editable" class="inspector-field__hint">
            仅纳入该目标及其子目录下的嵌套微应用；若希望合并整服兄弟目录应用，请切到「整服前端」。
          </span>
        </div>

        <div v-else class="inspector-field">
          <span class="inspector-field__label">
            <span>基准部署根目录{{ selectedScopeMode === 'root' ? '（必填）' : '（可选）' }}</span>
          </span>
          <a-input
            :value="selectedNode.data.baseDeployRoot"
            :disabled="!editable || !selectedNode.data.serverId"
            size="small"
            placeholder="例如 /home/app/frontend/html 或 /opt/yuyan/html"
            @update:value="(val: string) => emit('updateNode', selectedNode!.id, { baseDeployRoot: val })"
          />
          <div v-if="editable && baseRootCandidates.length > 0" class="env-preset-chips">
            <button
              v-for="cand in baseRootCandidates.slice(0, 3)"
              :key="cand.path"
              type="button"
              class="env-preset-chip"
              :class="{ 'is-active': selectedNode.data.baseDeployRoot === cand.path }"
              :title="`${cand.reason}（覆盖 ${cand.appCount} 个应用）`"
              @click="emit('updateNode', selectedNode!.id, { baseDeployRoot: cand.path })"
            >
              {{ cand.path }}
            </button>
          </div>
          <span v-if="editable" class="inspector-field__hint">
            该目录下的微应用将按相对路径自动映射至下游，下游未配目标时首次同步自动派生托管目标。
          </span>
        </div>

        <div
          v-if="selectedNode.data.serverId"
          class="inspector-field inspector-field--apps"
          :style="{ '--micro-min-rows': Math.min(Math.max(discoveredStageApps.length, 1), 4) }"
        >
          <span class="inspector-field__label">
            <span>已纳入前端应用</span>
            <a-tag :bordered="false" color="processing" style="margin-right: 0">
              {{ discoveredStageApps.length }} 个
            </a-tag>
          </span>
          <!-- 列表自适应填满检查器剩余高度：内容少时按实际高度、内容多时在列表内滚动；名称/路径两行各自省略，杜绝横向滚动 -->
          <div v-if="discoveredStageApps.length > 0" class="inspector-micro-list">
            <div
              v-for="app in discoveredStageApps"
              :key="app.id"
              class="inspector-micro-item"
              :title="formatStageAppTooltip(app)"
            >
              <span class="inspector-micro-item__name">
                <span class="inspector-micro-item__role" :class="`is-${app.role}`">{{ STAGE_APP_ROLE_LABEL[app.role] }}</span>
                <strong>{{ app.projectName }}</strong>
              </span>
              <code class="inspector-micro-item__path"><bdi>{{ formatStageAppPath(app) }}</bdi></code>
            </div>
          </div>
          <span v-else class="inspector-field__hint">
            当前服务器暂无已配置前端目标（作为下游环境时，首次同步将自动按基准目录派生托管目标）。
          </span>
        </div>

        <div v-if="editable" style="margin-top: auto; padding-top: 8px">
          <YButton danger size="small" block @click="emit('removeNode', selectedNode.id)">
            <template #icon><DeleteOutlined /></template>
            移除该环境节点
          </YButton>
        </div>
      </template>

      <!-- 模式 2：晋级连线策略 -->
      <template v-else-if="selectedEdge">
        <div class="inspector-mapping-box">
          <strong>流转方向：</strong>
          <code>{{ edgeSourceNode?.data.envLabel || selectedEdge.data?.fromEnvLabel || '上游' }}</code>
          <span> → </span>
          <code>{{ edgeTargetNode?.data.envLabel || selectedEdge.data?.toEnvLabel || '下游' }}</code>
        </div>

        <div class="inspector-field">
          <span class="inspector-field__label">
            <span>默认同步方式</span>
            <ThunderboltOutlined style="color: var(--primary-color-text)" />
          </span>

          <div
            v-for="card in EDGE_SYNC_MODE_CARDS"
            :key="card.value"
            class="sync-mode-card"
            :class="{ 'is-active': (selectedEdge.data?.syncMode || 'artifactSync') === card.value }"
            @click="editable && emit('updateEdgeMode', selectedEdge.id, card.value)"
          >
            <div class="sync-mode-card__head">
              <strong>{{ card.title }}</strong>
              <a-tag :bordered="false" :color="card.value === 'artifactSync' ? 'processing' : 'default'" style="margin-right: 0; font-size: 10px">
                {{ card.badge }}
              </a-tag>
            </div>
            <p class="sync-mode-card__desc">{{ card.description }}</p>
          </div>
        </div>

        <div class="inspector-field">
          <span class="inspector-field__label">
            <span>自动同步到下游</span>
            <a-switch
              :checked="Boolean(selectedEdge.data?.autoSync)"
              :disabled="!editable || !selectedEdgeCanToggleAutoSync"
              size="small"
              @change="() => emit('toggleEdgeAutoSync', selectedEdge!.id)"
            />
          </span>
          <span class="inspector-field__hint">
            {{
              selectedEdgeCanAutoSync
                ? '开启后，上游环境常规发布生效时将自动触发同步到下游（支持应用级覆盖）。'
                : selectedEdge.data?.autoSync
                  ? `${AUTO_SYNC_REBUILD_DISABLED_TIP}（当前为开启状态，可点击开关关闭）。`
                  : AUTO_SYNC_REBUILD_DISABLED_TIP
            }}
          </span>
        </div>

        <div v-if="selectedEdgeAutoSyncLastRun" class="inspector-field">
          <span class="inspector-field__label">
            <span>最近一次自动同步</span>
            <a-tag
              :bordered="false"
              :color="selectedEdgeAutoSyncLastRun.tone"
              class="inspector-auto-sync-tag"
            >
              <span class="c4d-edge-chip__label">{{ selectedEdgeAutoSyncLastRun.label }}</span>
            </a-tag>
          </span>
          <div class="inspector-mapping-box">
            <div v-if="selectedEdgeAutoSyncLastRun.sourceNote">
              来源：{{ selectedEdgeAutoSyncLastRun.sourceNote }}
            </div>
            <div v-if="selectedEdgeAutoSyncLastRun.timeText">
              时间：{{ selectedEdgeAutoSyncLastRun.timeText }}
            </div>
            <div v-if="selectedEdgeAutoSyncLastRun.attempts > 1">
              尝试次数：第 {{ selectedEdgeAutoSyncLastRun.attempts }} 次
            </div>
            <div v-if="selectedEdgeAutoSyncLastRun.errorSummary">
              说明：{{ selectedEdgeAutoSyncLastRun.errorSummary }}
            </div>
          </div>
        </div>

        <div v-if="selectedEdgeAppAutoSyncRuns.length > 0" class="inspector-field">
          <span class="inspector-field__label">
            <span>各应用最近自动同步</span>
            <a-tag :bordered="false" color="default" style="margin-right: 0">
              {{ selectedEdgeAppAutoSyncRuns.length }} 个
            </a-tag>
          </span>
          <div class="inspector-auto-sync-list">
            <a-tooltip
              v-for="item in selectedEdgeAppAutoSyncRuns"
              :key="item.key"
              placement="left"
            >
              <template #title>
                <div class="c4d-edge-auto-tip">
                  <div class="c4d-edge-auto-tip__title">
                    {{ item.projectName }} · {{ item.display.label }}
                    <span v-if="item.display.attempts > 1">（第 {{ item.display.attempts }} 次）</span>
                  </div>
                  <div v-if="item.display.sourceNote" class="c4d-edge-auto-tip__meta">
                    来源：{{ item.display.sourceNote }}
                  </div>
                  <div v-if="item.display.timeText" class="c4d-edge-auto-tip__meta">
                    时间：{{ item.display.timeText }}
                  </div>
                  <div v-if="item.display.errorSummary" class="c4d-edge-auto-tip__err">
                    说明：{{ item.display.errorSummary }}
                  </div>
                </div>
              </template>
              <div class="inspector-auto-sync-item">
                <div class="inspector-auto-sync-item__top">
                  <strong class="inspector-auto-sync-item__name" :title="item.projectName">
                    {{ item.projectName }}
                  </strong>
                  <a-tag
                    :bordered="false"
                    :color="item.display.tone"
                    class="inspector-auto-sync-tag"
                  >
                    <span class="c4d-edge-chip__label">{{ item.display.label }}</span>
                  </a-tag>
                </div>
                <div v-if="item.display.timeText" class="inspector-auto-sync-item__time">
                  {{ item.display.timeText }}
                </div>
              </div>
            </a-tooltip>
          </div>
        </div>

        <div v-if="edgeMappingExample" class="inspector-field">
          <span class="inspector-field__label">相对路径映射示例</span>
          <div class="inspector-mapping-box">
            <div>上游：<code>{{ edgeMappingExample.from }}</code></div>
            <div>下游：<code>{{ edgeMappingExample.to }}</code></div>
          </div>
        </div>

        <div v-if="editable" style="margin-top: auto; padding-top: 8px">
          <YButton danger size="small" block @click="emit('removeEdge', selectedEdge.id)">
            <template #icon><DeleteOutlined /></template>
            断开该晋级连线
          </YButton>
        </div>
      </template>

      <!-- 模式 3：编排链路基础属性 -->
      <template v-else>
        <div class="inspector-field">
          <span class="inspector-field__label">编排链路名称</span>
          <a-input
            :value="meta.name"
            :disabled="!editable"
            size="small"
            placeholder="例如：核心门户 SIT → UAT 同步链路"
            @update:value="(val: string) => emit('updateMeta', { name: val })"
          />
        </div>

        <div class="inspector-field">
          <span class="inspector-field__label">备注说明</span>
          <a-textarea
            :value="meta.description"
            :disabled="!editable"
            :rows="3"
            placeholder="可选：说明适用门户范围或发版约定"
            @update:value="(val: string) => emit('updateMeta', { description: val })"
          />
        </div>

        <div class="inspector-field">
          <span class="inspector-field__label">
            <span>启用该编排链路</span>
            <a-switch
              :checked="meta.enabled"
              :disabled="!editable"
              size="small"
              @change="(checked: any) => emit('updateMeta', { enabled: Boolean(checked) })"
            />
          </span>
          <span class="inspector-field__hint">
            启用后，部署中心目标列表与发布抽屉将自动显示下游同步入口。
          </span>
        </div>

        <div class="inspector-mapping-box">
          <strong>快捷提示：</strong>
          <div>• 左侧资产库可拖入或点击新增节点</div>
          <div>• 节点右侧圆点拉线连接，点 <code>+</code> 顺延追加</div>
          <div>• 选中节点/连线按 <code>Delete</code> 快速移除</div>
        </div>
      </template>
    </div>
  </aside>
</template>
