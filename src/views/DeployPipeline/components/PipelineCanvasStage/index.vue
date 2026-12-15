<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  ApartmentOutlined,
  CompassOutlined,
  DeploymentUnitOutlined,
  ExpandOutlined,
  PlusOutlined,
  SettingOutlined,
  ThunderboltOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
} from '@ant-design/icons-vue';
import {
  Background,
  ConnectionMode,
  MiniMap,
  Panel,
  VueFlow,
  setupVueFlow,
  type Connection,
  type EdgeMouseEvent,
  type NodeDragEvent,
  type NodeMouseEvent,
  type Viewport,
} from '@xyflow/vue';
import '@xyflow/vue/style.css';
import { YButton, YSplitPane } from '@yss-ui/components/lite';
import type { DeployServer, DeployTarget } from '@/api/deploy';
import type { DeployPipelineMatrix, PipelineScopeMode, PromotionSyncMode } from '@/api/deployPipeline';
import { computeFitViewport, type AutoLayoutOptions } from '../../hooks/pipelineAutoLayout';
import { PIPELINE_ASSET_DRAG_MIME, PIPELINE_TEMPLATES } from '../../constant';
import type {
  CanvasSelection,
  PipelineMetaDraft,
  PipelinePromotionFlowEdge,
  PipelineStageFlowNode,
  PipelineTemplateKey,
  PromotionEdgeData,
  ServerPortalAsset,
  ServerScopeAsset,
  StageNodeData,
} from '../../types';
import PipelineStageNode from './PipelineStageNode.vue';
import PipelinePromotionEdge from './PipelinePromotionEdge.vue';
import PipelineConnectionLine from './PipelineConnectionLine.vue';
import PipelineAssetDock from './PipelineAssetDock.vue';
import PipelineInspectorPanel from './PipelineInspectorPanel.vue';

defineOptions({ name: 'PipelineCanvasStage' });

const props = defineProps<{
  nodes: PipelineStageFlowNode[];
  edges: PipelinePromotionFlowEdge[];
  editable: boolean;
  isEmptyWorkspace: boolean;
  selection: CanvasSelection;
  inspectorOpen: boolean;
  assetDockOpen: boolean;
  assetsLoading?: boolean;
  meta: PipelineMetaDraft;
  matrix?: DeployPipelineMatrix | null;
  servers: DeployServer[];
  allTargets: DeployTarget[];
  portalAssets: ServerPortalAsset[];
  serverScopeAssets?: ServerScopeAsset[];
  fitViewTrigger: number;
  /** 只读账号（viewer） */
  readonly?: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:nodes', value: PipelineStageFlowNode[]): void;
  (e: 'update:edges', value: PipelinePromotionFlowEdge[]): void;
  (e: 'update:inspectorOpen', value: boolean): void;
  (e: 'update:assetDockOpen', value: boolean): void;
  (e: 'selectNode', nodeId: string): void;
  (e: 'selectEdge', edgeId: string): void;
  (e: 'selectPane'): void;
  (e: 'connect', connection: Connection): void;
  (e: 'nodeDragStop', payload: { nodeId: string; x: number; y: number }): void;
  (
    e: 'dropAsset',
    payload:
      | { kind: 'blank'; x: number; y: number }
      | { kind: 'server'; asset: ServerScopeAsset; x: number; y: number }
      | { kind: 'asset'; asset: ServerPortalAsset; x: number; y: number }
  ): void;
  (e: 'quickAddBlank'): void;
  (e: 'quickAddServer', asset: ServerScopeAsset): void;
  (e: 'quickAddAsset', asset: ServerPortalAsset): void;
  (e: 'appendAfterNode', nodeId: string): void;
  (e: 'refreshAssets'): void;
  (e: 'updateMeta', patch: Partial<PipelineMetaDraft>): void;
  (
    e: 'updateNode',
    nodeId: string,
    patch: {
      envLabel?: string;
      scopeMode?: PipelineScopeMode;
      baseDeployRoot?: string;
      serverId?: number;
      anchorTargetId?: number | null;
    }
  ): void;
  (e: 'removeNode', nodeId: string): void;
  (e: 'updateEdgeMode', edgeId: string, syncMode: PromotionSyncMode): void;
  (e: 'toggleEdgeMode', edgeId: string): void;
  (e: 'toggleEdgeAutoSync', edgeId: string): void;
  (e: 'removeEdge', edgeId: string): void;
  (e: 'deleteSelected'): void;
  (e: 'quickPromoteEdge', edgeId: string): void;
  (e: 'autoLayout', payload: AutoLayoutOptions): void;
  (e: 'enterEdit'): void;
  (e: 'createFromTemplate', key: PipelineTemplateKey): void;
  (e: 'createBlank'): void;
  (e: 'openAutoGenerate'): void;
}>();

const ASSET_DOCK_WIDTH_STORAGE_KEY = 'yuyan_pipeline_asset_dock_width';
const ASSET_DOCK_DEFAULT_WIDTH = 268;
const ASSET_DOCK_MIN_WIDTH = 220;
const ASSET_DOCK_MAX_WIDTH = 460;

/** 读取持久化的左侧资产库宽度（容错并限制在安全范围内） */
const readStoredAssetDockWidth = (): number => {
  try {
    const raw = window.localStorage.getItem(ASSET_DOCK_WIDTH_STORAGE_KEY);
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(ASSET_DOCK_MIN_WIDTH, Math.min(ASSET_DOCK_MAX_WIDTH, Math.round(parsed)));
    }
  } catch {
    // 忽略受限存储环境异常
  }
  return ASSET_DOCK_DEFAULT_WIDTH;
};

const flowInstance = setupVueFlow<PipelineStageFlowNode, PipelinePromotionFlowEdge>();
const showMiniMap = ref(false);
const isDropActive = ref(false);
const zoomPercent = ref(100);
const assetDockWidth = ref<number>(readStoredAssetDockWidth());

/** 受控的 YSplitPane 折叠态：非编排态或用户主动收起时折叠 */
const splitCollapsed = computed(() => !props.editable || !props.assetDockOpen);

/** 左侧资产库拖拽调整宽度后持久化，并同步展开状态 */
const handleAssetDockWidthChange = (width: number) => {
  if (!Number.isFinite(width) || width <= 0) return;
  const clamped = Math.max(ASSET_DOCK_MIN_WIDTH, Math.min(ASSET_DOCK_MAX_WIDTH, Math.round(width)));
  assetDockWidth.value = clamped;
  try {
    window.localStorage.setItem(ASSET_DOCK_WIDTH_STORAGE_KEY, String(clamped));
  } catch {
    // 忽略受限存储环境异常
  }
  if (props.editable && !props.assetDockOpen) {
    emit('update:assetDockOpen', true);
  }
};

/** 同步 YSplitPane 折叠按钮操作到外层 assetDockOpen */
const handleSplitCollapsedChange = (collapsed: boolean) => {
  if (!props.editable) return;
  emit('update:assetDockOpen', !collapsed);
};

const localNodes = computed({
  get: () => props.nodes,
  set: (val: PipelineStageFlowNode[]) => emit('update:nodes', val),
});

const localEdges = computed({
  get: () => props.edges,
  set: (val: PipelinePromotionFlowEdge[]) => emit('update:edges', val),
});

/** 当前已在画布中使用的锚点目标 ID 集合 */
const usedAnchorTargetIds = computed(
  () => new Set(props.nodes.map((n) => Number(n.data.anchorTargetId || 0)).filter((id) => id > 0))
);

/** 当前已在画布中以整服模式使用的服务器 ID 集合 */
const usedServerIds = computed(
  () =>
    new Set(
      props.nodes
        .filter((n) => (n.data.scopeMode || 'anchor') === 'server')
        .map((n) => Number(n.data.serverId || 0))
        .filter((id) => id > 0)
    )
);

/** 当前画布节点已绑定的门户名称列表（用于左侧同门户分组置顶感知） */
const canvasAnchorNames = computed(() =>
  props.nodes.map((n) => String(n.data.anchorTargetName || '').trim()).filter(Boolean)
);

/**
 * 整理布局前实测节点卡片与连线标签的真实渲染尺寸（offsetWidth 不受画布缩放影响），
 * 让布局算法按真实宽度留出标签两侧的可见连线与箭头。
 */
const measureLayoutInputs = (): AutoLayoutOptions => {
  const root = canvasStageRef.value || document;
  const nodeSizes: NonNullable<AutoLayoutOptions['nodeSizes']> = {};
  root.querySelectorAll<HTMLElement>('.vue-flow__node[data-id]').forEach((el) => {
    const id = el.dataset.id;
    if (id && el.offsetWidth > 0) nodeSizes[id] = { width: el.offsetWidth, height: el.offsetHeight };
  });
  const labelWidths: NonNullable<AutoLayoutOptions['labelWidths']> = {};
  root.querySelectorAll<HTMLElement>('.c4d-edge-label-wrap[data-edge-id]').forEach((el) => {
    const id = el.dataset.edgeId;
    const pill = el.firstElementChild as HTMLElement | null;
    const width = pill?.offsetWidth || el.offsetWidth;
    if (id && width > 0) labelWidths[id] = width;
  });
  return { nodeSizes, labelWidths };
};

/**
 * 可读优先的居中：节点少时放大到 1 并居中；只有节点总宽超出画布时才缩小，且不低于 minZoom，
 * 超出部分左对齐、由用户平移（不再为了留白把两个节点缩到 50% 以下）。
 */
const runFitView = (duration = 280) => {
  void nextTick(() => {
    window.requestAnimationFrame(() => {
      const root = canvasStageRef.value || document;
      const pane = root.querySelector<HTMLElement>('.vue-flow');
      const nodes = props.nodes;
      if (!pane || nodes.length === 0 || pane.clientWidth === 0) return;
      const sizes = measureLayoutInputs().nodeSizes || {};
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const node of nodes) {
        const width = sizes[node.id]?.width || 236;
        const height = sizes[node.id]?.height || 156;
        minX = Math.min(minX, node.position.x);
        minY = Math.min(minY, node.position.y);
        maxX = Math.max(maxX, node.position.x + width);
        maxY = Math.max(maxY, node.position.y + height);
      }
      const viewport = computeFitViewport(
        { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
        { width: pane.clientWidth, height: pane.clientHeight }
      );
      void flowInstance.setViewport(viewport, { duration });
    });
  });
};

watch(
  () => props.fitViewTrigger,
  () => {
    if (props.nodes.length > 0) runFitView(300);
  }
);

// 左右停靠栏展开/收起导致画布净宽变化时，等待折叠动画落地后平滑重新居中
watch(
  () => [props.assetDockOpen, props.inspectorOpen],
  () => {
    if (props.nodes.length > 0) {
      window.setTimeout(() => runFitView(220), 320);
    }
  }
);

const handleFlowInit = () => {
  if (props.nodes.length > 0) runFitView(0);
};

const handleViewportChange = (viewport: Viewport) => {
  zoomPercent.value = Math.round((viewport?.zoom || 1) * 100);
};

const handleNodeClick = ({ node }: NodeMouseEvent) => {
  emit('selectNode', node.id);
};

const handleEdgeClick = ({ edge }: EdgeMouseEvent) => {
  emit('selectEdge', edge.id);
};

const handlePaneClick = () => {
  emit('selectPane');
};

const handleNodeDragStop = ({ node }: NodeDragEvent) => {
  emit('nodeDragStop', {
    nodeId: node.id,
    x: node.position.x,
    y: node.position.y,
  });
};

const handleDragOver = (event: DragEvent) => {
  if (!props.editable) return;
  if (!event.dataTransfer?.types.includes(PIPELINE_ASSET_DRAG_MIME)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  isDropActive.value = true;
};

const handleDragLeave = () => {
  isDropActive.value = false;
};

const handleDrop = (event: DragEvent) => {
  isDropActive.value = false;
  if (!props.editable || !event.dataTransfer) return;
  const raw = event.dataTransfer.getData(PIPELINE_ASSET_DRAG_MIME);
  if (!raw) return;
  event.preventDefault();
  try {
    const parsed = JSON.parse(raw) as
      | { kind: 'blank' }
      | { kind: 'server'; asset: ServerScopeAsset }
      | { kind: 'asset'; asset: ServerPortalAsset };
    const pos = flowInstance.screenToFlowPosition({ x: event.clientX, y: event.clientY });
    const x = Math.round(pos.x - 118);
    const y = Math.round(pos.y - 64);
    if (parsed.kind === 'server' && parsed.asset) {
      emit('dropAsset', { kind: 'server', asset: parsed.asset, x, y });
    } else if (parsed.kind === 'asset' && parsed.asset) {
      emit('dropAsset', { kind: 'asset', asset: parsed.asset, x, y });
    } else {
      emit('dropAsset', { kind: 'blank', x, y });
    }
  } catch {
    // 忽略非预期拖拽数据
  }
};

/** 编排态键盘 Delete/Backspace 快捷删除（输入控件聚焦时忽略） */
const handleKeyDown = (event: KeyboardEvent) => {
  if (!props.editable) return;
  if (event.key !== 'Delete' && event.key !== 'Backspace') return;
  const target = event.target as HTMLElement | null;
  const tag = target?.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return;
  if (props.selection.kind === 'node' || props.selection.kind === 'edge') {
    event.preventDefault();
    emit('deleteSelected');
  }
};

/**
 * 监控态下画布容器尺寸变化（首屏底部矩阵停靠坞挂载、拖拽停靠坞高度、窗口缩放）后重新居中，
 * 避免首屏 fitView 早于停靠坞布局完成导致节点被压在可视区底部只露出半截。
 * 编排态不自动重排，避免打断用户手动平移/缩放。
 */
const canvasStageRef = ref<HTMLElement | null>(null);
let canvasResizeObserver: ResizeObserver | null = null;
let canvasResizeTimer: number | undefined;
let lastCanvasSize = { width: 0, height: 0 };

onMounted(() => {
  window.addEventListener('keydown', handleKeyDown);
  if (typeof ResizeObserver !== 'undefined' && canvasStageRef.value) {
    canvasResizeObserver = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      const changed = Math.abs(width - lastCanvasSize.width) > 24 || Math.abs(height - lastCanvasSize.height) > 24;
      lastCanvasSize = { width, height };
      if (!changed || props.editable || props.nodes.length === 0 || width < 80 || height < 80) return;
      window.clearTimeout(canvasResizeTimer);
      canvasResizeTimer = window.setTimeout(() => runFitView(200), 160);
    });
    canvasResizeObserver.observe(canvasStageRef.value);
  }
});

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeyDown);
  window.clearTimeout(canvasResizeTimer);
  canvasResizeObserver?.disconnect();
  canvasResizeObserver = null;
});
</script>

<template>
  <div class="pipeline-stage-shell">
    <YSplitPane
      class="pipeline-split-pane"
      :class="{ 'is-dock-disabled': !editable }"
      direction="horizontal"
      :left-width="assetDockWidth"
      :initial-width="ASSET_DOCK_DEFAULT_WIDTH"
      :min-width="ASSET_DOCK_MIN_WIDTH"
      :max-width="ASSET_DOCK_MAX_WIDTH"
      :collapsed="splitCollapsed"
      :collapsible="editable"
      :draggable="editable"
      :gutter-size="editable ? 10 : 0"
      resize-mode="deferred"
      :collapse-animation="editable ? 'transform' : 'none'"
      @update:left-width="handleAssetDockWidthChange"
      @update:collapsed="handleSplitCollapsedChange"
    >
      <template #left>
        <!-- 左栏：支持拖拽调宽与平滑折叠的停靠式资产库 -->
        <PipelineAssetDock
          v-if="editable"
          :assets="portalAssets"
          :server-scope-assets="serverScopeAssets"
          :loading="assetsLoading"
          :used-anchor-target-ids="usedAnchorTargetIds"
          :used-server-ids="usedServerIds"
          :canvas-anchor-names="canvasAnchorNames"
          @close="emit('update:assetDockOpen', false)"
          @refresh-assets="emit('refreshAssets')"
          @quick-add-blank="emit('quickAddBlank')"
          @quick-add-server="(asset) => emit('quickAddServer', asset)"
          @quick-add-asset="(asset) => emit('quickAddAsset', asset)"
        />
      </template>

      <template #right>
        <div class="pipeline-stage-main">
          <!-- 中栏：自适应满幅 C4D 点阵画布 -->
          <div
            ref="canvasStageRef"
            class="pipeline-canvas-stage"
            :class="{ 'is-drop-active': isDropActive }"
            @dragover="handleDragOver"
            @dragleave="handleDragLeave"
            @drop="handleDrop"
          >
            <!-- 右侧属性检查器关闭后的原位玻璃耳标（0 秒找回） -->
            <button
              v-if="!inspectorOpen && !isEmptyWorkspace"
              type="button"
              class="c4d-edge-tab c4d-edge-tab--right"
              title="展开右侧节点/连线属性面板"
              @click="emit('update:inspectorOpen', true)"
            >
              <SettingOutlined />
              <span>属性</span>
            </button>

      <!-- 编排态顶部极淡手势提示 -->
      <div v-if="editable && !isEmptyWorkspace" class="c4d-canvas-hint">
        拖入节点 · 右侧圆点拉线连接 · 滚轮缩放画布
      </div>

      <VueFlow
        v-model:nodes="localNodes"
        v-model:edges="localEdges"
        class="pipeline-flow-canvas"
        :pro-options="{ hideAttribution: true }"
        :nodes-draggable="true"
        :nodes-connectable="editable"
        :elements-selectable="true"
        :connection-mode="ConnectionMode.Strict"
        :min-zoom="0.35"
        :max-zoom="1.5"
        :snap-to-grid="true"
        :snap-grid="[12, 12]"
        :delete-key-code="null"
        @init="handleFlowInit"
        @viewport-change="handleViewportChange"
        @connect="(conn) => emit('connect', conn)"
        @node-click="handleNodeClick"
        @edge-click="handleEdgeClick"
        @pane-click="handlePaneClick"
        @node-drag-stop="handleNodeDragStop"
      >
        <Background variant="dots" :gap="22" :size="1.4" color="var(--canvas-dot)" />

        <!-- 自定义 C4D 3D 玻璃拟态环境节点 -->
        <template #node-stage="nodeProps">
          <PipelineStageNode
            :id="nodeProps.id"
            :data="nodeProps.data as StageNodeData"
            :selected="nodeProps.selected"
            :dragging="nodeProps.dragging"
            @select-node="(id) => emit('selectNode', id)"
            @remove-node="(id) => emit('removeNode', id)"
            @append-after="(id) => emit('appendAfterNode', id)"
          />
        </template>

        <!-- 自定义 C4D 流光渐变晋级连线 -->
        <template #edge-promotion="edgeProps">
          <PipelinePromotionEdge
            :id="edgeProps.id"
            :source="edgeProps.source"
            :target="edgeProps.target"
            :source-x="edgeProps.sourceX"
            :source-y="edgeProps.sourceY"
            :target-x="edgeProps.targetX"
            :target-y="edgeProps.targetY"
            :source-position="edgeProps.sourcePosition"
            :target-position="edgeProps.targetPosition"
            :data="edgeProps.data as PromotionEdgeData | undefined"
            :selected="edgeProps.selected"
            @select-edge="(id) => emit('selectEdge', id)"
            @toggle-sync-mode="(id) => emit('toggleEdgeMode', id)"
            @toggle-auto-sync="(id) => emit('toggleEdgeAutoSync', id)"
            @remove-edge="(id) => emit('removeEdge', id)"
            @quick-promote="(id) => emit('quickPromoteEdge', id)"
          />
        </template>

        <!-- 自定义拖拽拉线时的 C4D 激光吸附动效 -->
        <template #connection-line="lineProps">
          <PipelineConnectionLine
            :from-x="lineProps.fromX"
            :from-y="lineProps.fromY"
            :to-x="lineProps.toX"
            :to-y="lineProps.toY"
            :from-position="lineProps.fromPosition"
            :to-position="lineProps.toPosition"
            :connection-status="lineProps.connectionStatus"
          />
        </template>

        <!-- 底部居中悬浮玻璃视口控制条 -->
        <Panel v-if="!isEmptyWorkspace" position="bottom-center">
          <div class="c4d-floating-controls">
            <button
              type="button"
              class="c4d-ctrl-btn is-icon-only"
              title="缩小画布"
              @click="void flowInstance.zoomOut({ duration: 180 })"
            >
              <ZoomOutOutlined />
            </button>
            <button
              type="button"
              class="c4d-ctrl-btn is-zoom-readout"
              title="点击自适应居中全部节点"
              @click="runFitView(260)"
            >
              {{ zoomPercent }}%
            </button>
            <button
              type="button"
              class="c4d-ctrl-btn is-icon-only"
              title="放大画布"
              @click="void flowInstance.zoomIn({ duration: 180 })"
            >
              <ZoomInOutlined />
            </button>

            <span class="c4d-ctrl-divider" />

            <button
              type="button"
              class="c4d-ctrl-btn is-icon-only"
              title="自适应居中视图"
              @click="runFitView(260)"
            >
              <ExpandOutlined />
            </button>
            <button
              type="button"
              class="c4d-ctrl-btn"
              title="一键横向整齐排列全部环境节点"
              @click="emit('autoLayout', measureLayoutInputs())"
            >
              <ApartmentOutlined />
              <span>整理布局</span>
            </button>

            <span class="c4d-ctrl-divider" />

            <button
              type="button"
              class="c4d-ctrl-btn is-icon-only"
              :class="{ 'is-active': showMiniMap }"
              title="切换画布鹰眼小地图"
              @click="showMiniMap = !showMiniMap"
            >
              <CompassOutlined />
            </button>
          </div>
        </Panel>

        <MiniMap
          v-if="showMiniMap && !isEmptyWorkspace"
          position="bottom-right"
          :pannable="true"
          :zoomable="true"
        />
      </VueFlow>

      <!-- 未配置任何编排链路时的 C4D 欢迎引导浮卡 -->
      <div v-if="isEmptyWorkspace" class="c4d-canvas-empty">
        <div class="c4d-canvas-empty__card">
          <span class="c4d-canvas-empty__badge">
            <DeploymentUnitOutlined />
            <span>VISUAL DEPLOY PIPELINE</span>
          </span>
          <h2 class="c4d-canvas-empty__title">可视化多环境发布编排工作台</h2>
          <p class="c4d-canvas-empty__desc">
            选定 SIT、UAT、PROD 服务器与基准目录规则，整服所有前端与微应用自动合并进一张版本矩阵；下游未配微应用也能首次同步自动派生托管目标，想同步哪个随时点哪个。
          </p>

          <div style="display: flex; justify-content: center; gap: 10px; flex-wrap: wrap; margin-bottom: 14px">
            <YButton type="primary" @click="emit('openAutoGenerate')">
              <template #icon><ThunderboltOutlined /></template>
              一键智能生成编排（推荐）
            </YButton>
            <YButton @click="emit('createBlank')">
              <template #icon><PlusOutlined /></template>
              空白画布自由拖拽
            </YButton>
          </div>

          <div class="c4d-template-grid">
            <button
              v-for="tpl in PIPELINE_TEMPLATES"
              :key="tpl.key"
              type="button"
              class="c4d-template-card"
              @click="emit('createFromTemplate', tpl.key)"
            >
              <strong>{{ tpl.title }}</strong>
              <span>{{ tpl.subtitle }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- 右栏：停靠式属性检查器（不遮挡画布） -->
    <PipelineInspectorPanel
      v-if="inspectorOpen && !isEmptyWorkspace"
      :selection="selection"
      :editable="editable"
      :readonly="readonly"
      :meta="meta"
      :matrix="matrix"
      :nodes="nodes"
      :edges="edges"
      :servers="servers"
      :all-targets="allTargets"
      :assets-loading="assetsLoading"
      @close="emit('update:inspectorOpen', false)"
      @enter-edit="emit('enterEdit')"
      @refresh-assets="emit('refreshAssets')"
      @update-meta="(patch) => emit('updateMeta', patch)"
      @update-node="(id, patch) => emit('updateNode', id, patch)"
      @remove-node="(id) => emit('removeNode', id)"
      @update-edge-mode="(id, mode) => emit('updateEdgeMode', id, mode)"
      @toggle-edge-auto-sync="(id) => emit('toggleEdgeAutoSync', id)"
      @remove-edge="(id) => emit('removeEdge', id)"
    />
        </div>
      </template>
    </YSplitPane>
  </div>
</template>

<style lang="less">
@import './style.less';
</style>
