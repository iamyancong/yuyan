<script setup lang="ts">
import { computed } from 'vue';
import {
  AppstoreOutlined,
  CloudServerOutlined,
  DeleteOutlined,
  ExclamationCircleOutlined,
  FolderOpenOutlined,
  PlusOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons-vue';
import { Handle, Position } from '@xyflow/vue';
import { resolveEnvTone } from '../../constant';
import type { StageNodeData } from '../../types';

defineOptions({ name: 'PipelineStageNode' });

const props = defineProps<{
  id: string;
  data: StageNodeData;
  selected?: boolean;
  dragging?: boolean;
}>();

const emit = defineEmits<{
  (e: 'removeNode', nodeId: string): void;
  (e: 'selectNode', nodeId: string): void;
  (e: 'appendAfter', nodeId: string): void;
}>();

/** 当前阶段节点视觉语调 */
const tone = computed(() => resolveEnvTone(props.data.envLabel, props.data.role === 'source'));

/** 当前阶段有效作用域模式 */
const effectiveScopeMode = computed(
  () => props.data.scopeMode || (props.data.anchorTargetId ? 'anchor' : 'server')
);

/** 作用域展示标签与对应展示路径 */
const scopeDisplay = computed(() => {
  if (effectiveScopeMode.value === 'server') {
    return {
      label: '范围',
      value: '整服全部前端',
      path: props.data.baseDeployRoot || '按同仓库自动匹配',
    };
  }
  if (effectiveScopeMode.value === 'root') {
    return {
      label: '目录空间',
      value: '基准目录下全部前端',
      path: props.data.baseDeployRoot || '-',
    };
  }
  return {
    label: '门户',
    value: props.data.anchorTargetName || '-',
    path: props.data.anchorDeployRoot || '-',
  };
});

/** 底部应用统计文案 */
const appCountText = computed(() => {
  if (effectiveScopeMode.value === 'anchor') {
    return `1 主 · ${props.data.microAppCount || 0} 微应用`;
  }
  const total = Number(props.data.appCount || 0);
  if (total === 0) return '暂无目标（同步时自动派生）';
  const main = Number(props.data.mainAppCount || 0);
  const sub = total - main;
  return main > 0 ? `${total} 应用 · ${main} 主 ${sub} 微` : `${total} 个前端应用`;
});

/** 底部统计完整说明（悬浮 tooltip，压缩文案后仍可看到全称） */
const appCountTitle = computed(() => {
  if (effectiveScopeMode.value === 'anchor') return `1 个门户主应用 · ${props.data.microAppCount || 0} 个微应用`;
  const total = Number(props.data.appCount || 0);
  if (total === 0) return '暂无目标（同步时自动派生）';
  const main = Number(props.data.mainAppCount || 0);
  return main > 0 ? `共 ${total} 个前端应用（${main} 个主应用 · ${total - main} 个微应用/独立应用）` : `共 ${total} 个前端应用`;
});

/** 是否缺失关键绑定（按作用域精准校验） */
const isIncomplete = computed(() => {
  if (!props.data.serverId) return true;
  if (effectiveScopeMode.value === 'anchor') return !props.data.anchorTargetId;
  if (effectiveScopeMode.value === 'root') return !props.data.baseDeployRoot;
  return false;
});

/** 是否允许在右侧快速追加下游阶段（编排态下的末端节点或尚未拉出下游的节点） */
const canQuickAppend = computed(
  () => props.data.editable && (props.data.role === 'terminal' || props.data.role === 'orphan')
);

/** 角色角标文案 */
const roleBadgeText = computed(() => {
  if (props.data.role === 'source') return '起始源';
  if (props.data.role === 'orphan') return '待连线';
  if (props.data.stageOrder >= 0) return `阶段 ${props.data.stageOrder + 1}`;
  return '草稿';
});

/** 节点内联语义变量，驱动 C4D 柔光色阶 */
const nodeStyleVars = computed(() => ({
  '--node-accent': tone.value.accentColor,
  '--node-glow': tone.value.glowColor,
}));
</script>

<template>
  <div
    class="c4d-stage-node"
    :class="{
      'is-selected': selected,
      'is-dragging': dragging,
      'is-active-transition': data.inActiveTransition,
      'is-orphan': data.role === 'orphan',
      'is-incomplete': isIncomplete,
      'is-error': data.hasValidationError,
      'is-syncing': data.syncing,
      'is-editable': data.editable,
    }"
    :style="nodeStyleVars"
    @click="emit('selectNode', id)"
  >
    <!-- 顶部环境光折射高光层 -->
    <span class="c4d-stage-node__aura" aria-hidden="true" />
    <span class="c4d-stage-node__specular" aria-hidden="true" />

    <!-- 左侧上游输入宝石端口 -->
    <Handle
      id="in"
      type="target"
      :position="Position.Left"
      class="c4d-port c4d-port--target"
      :class="{ 'is-visible': data.editable || data.role !== 'source' }"
    />

    <!-- 右侧下游输出宝石端口 -->
    <Handle
      id="out"
      type="source"
      :position="Position.Right"
      class="c4d-port c4d-port--source"
      :class="{ 'is-visible': data.editable || data.role !== 'terminal' }"
    />

    <!-- 编排态右侧快捷追加下游阶段微按钮 -->
    <button
      v-if="canQuickAppend"
      type="button"
      class="c4d-stage-node__quick-append nodrag nopan"
      title="在右侧快速追加下游环境并自动连线"
      @click.stop="emit('appendAfter', id)"
    >
      <PlusOutlined />
    </button>

    <!-- 节点头部：紧凑 3D 玻璃图标 + 环境名 + 角色徽章 -->
    <div class="c4d-stage-node__header">
      <div class="c4d-stage-node__identity">
        <div class="c4d-stage-node__orb">
          <span class="c4d-stage-node__orb-shine" aria-hidden="true" />
          <CloudServerOutlined class="c4d-stage-node__orb-icon" />
        </div>
        <div class="c4d-stage-node__titles">
          <div class="c4d-stage-node__env-row">
            <strong class="c4d-stage-node__env">{{ data.envLabel || '未命名' }}</strong>
            <span class="c4d-stage-node__role-pill">{{ roleBadgeText }}</span>
          </div>
          <span class="c4d-stage-node__tone-label">{{ tone.badgeText }}</span>
        </div>
      </div>

      <div class="c4d-stage-node__header-right">
        <span
          v-if="!isIncomplete"
          class="c4d-stage-node__status-pulse"
          :class="{ 'is-syncing': data.syncing }"
          :title="data.syncing ? '正在同步中' : '锚点已就绪'"
        />
        <button
          v-if="data.editable"
          type="button"
          class="c4d-stage-node__remove nodrag nopan"
          title="移除此环境节点"
          @click.stop="emit('removeNode', id)"
        >
          <DeleteOutlined />
        </button>
      </div>
    </div>

    <!-- 节点主体：已绑定时紧凑展示服务器、门户锚点与路径 -->
    <div v-if="!isIncomplete" class="c4d-stage-node__body">
      <div class="c4d-stage-node__meta-row" :title="`${data.serverName} (${data.serverHost})`">
        <span class="meta-label">服务器</span>
        <span class="meta-value">
          <strong class="meta-strong">{{ data.serverName }}</strong>
        </span>
      </div>

      <div class="c4d-stage-node__meta-row" :title="scopeDisplay.value">
        <span class="meta-label">{{ scopeDisplay.label }}</span>
        <span class="meta-value meta-anchor">{{ scopeDisplay.value }}</span>
      </div>

      <div class="c4d-stage-node__path-chip" :title="scopeDisplay.path">
        <FolderOpenOutlined class="path-icon" />
        <code>{{ scopeDisplay.path }}</code>
      </div>
    </div>

    <!-- 未配置完成：极简紧凑引导条 -->
    <div v-else class="c4d-stage-node__incomplete">
      <ExclamationCircleOutlined class="incomplete-icon" />
      <span>待绑定部署服务器与范围规则</span>
    </div>

    <!-- 节点底部：微应用生态统计 / 配置引导 -->
    <div class="c4d-stage-node__footer">
      <span v-if="!isIncomplete" class="c4d-stage-node__stat-pill" :title="appCountTitle">
        <AppstoreOutlined />
        <span>{{ appCountText }}</span>
      </span>
      <span v-else class="c4d-stage-node__hint-pill">点击在右侧配置</span>

      <span
        v-if="typeof data.pendingOutCount === 'number' && data.pendingOutCount > 0"
        class="c4d-stage-node__pending-pill"
        :title="`${data.pendingOutCount} 个应用待同步到下游`"
      >
        <ThunderboltOutlined />
        <span>{{ data.pendingOutCount }} 待同步</span>
      </span>
      <span v-else-if="data.role === 'orphan' && data.editable && !isIncomplete" class="c4d-stage-node__hint-pill">
        拖线接入
      </span>
    </div>
  </div>
</template>
