<script setup lang="ts">
import { computed } from 'vue';
import { LoadingOutlined } from '@ant-design/icons-vue';
import type { DeployTarget } from '@/api/deploy';
import { vFastTip } from '@/utils/fastTooltip';
import {
  formatDeployDateTime,
  getDeployProgressActionLabel,
  getDeployProgressStageLabel,
  getDeployQueueReasonText,
  getDeployTargetRuntimeHeadline,
} from '../../constant';
import type { RuntimeAwareDeployTarget } from '../../types';
import { useNginxDeployContext } from '../../hooks/useNginxDeployContext';

defineOptions({ name: 'DeployTargetRuntimeCell' });

/** 部署目标运行态单元格属性 */
interface DeployTargetRuntimeCellProps {
  record: DeployTarget | RuntimeAwareDeployTarget;
}

const props = defineProps<DeployTargetRuntimeCellProps>();

const { targetRuntimeSnapshots, confirmedRuntimeTargetIds } = useNginxDeployContext();
const runtimeKnown = computed(() => confirmedRuntimeTargetIds.value.has(props.record.id));

/** 优先从全局响应式字典按 target.id 读取，向下兼容传入的 runtimeSnapshot */
const snapshot = computed(() => {
  return targetRuntimeSnapshots.value[props.record.id] ?? (props.record as RuntimeAwareDeployTarget).runtimeSnapshot;
});

/** 是否存在运行中任务 */
const running = computed(() => Boolean(snapshot.value?.running));

/** 后端服务状态展示信息 */
const serviceState = computed(() => {
  if (props.record.projectType !== 'backend') {
    return runtimeKnown.value
      ? { title: '空闲', detail: '可操作', className: '' }
      : { title: '待确认', detail: '等待状态更新', className: 'is-unknown' };
  }
  const states = {
    online: { title: '在线', detail: `端口 ${props.record.serverPort || '-'}`, className: 'is-online' },
    offline: { title: '离线', detail: '可启动', className: 'is-offline' },
    starting: { title: '启动中', detail: '等待健康检查', className: 'is-transitioning' },
    stopping: { title: '停止中', detail: '等待进程退出', className: 'is-transitioning' },
    deploying: { title: '发布中', detail: '版本切换中', className: 'is-transitioning' },
    error: { title: '异常', detail: '请查看日志', className: 'is-error' },
    unknown: { title: '未知', detail: '等待探测', className: 'is-unknown' },
  } as const;
  return states[props.record.serviceStatus || 'unknown'];
});

/** 当前任务操作类型 */
const actionLabel = computed(() => getDeployProgressActionLabel(snapshot.value?.action));

/** 当前任务运行态主标题（区分排队第 N 位、等待构建资源与正在发布） */
const runningHeadline = computed(() => getDeployTargetRuntimeHeadline(snapshot.value));

/** 当前任务阶段 */
const stageLabel = computed(() => getDeployProgressStageLabel(snapshot.value));

/** 排队 / 等锁原因（#61） */
const queueReasonText = computed(() => getDeployQueueReasonText(snapshot.value));

/** 运行中阶段与发起人展示文案（排队时直接说明原因） */
const runningDetailText = computed(() => {
  const operator = String(snapshot.value?.operator || '').trim();
  const isQueued = Boolean(snapshot.value?.queued || snapshot.value?.currentStage === 'queued');
  const reasonShort = isQueued ? queueReasonText.value.replace(/^排队(第 \d+ 位|等待) · 原因：/, '') : '';
  const lockHolder = snapshot.value?.currentStage === 'waiting-deploy-lock' ? /被「(.+?)」占用/.exec(stageLabel.value)?.[1] : '';
  const stageText = reasonShort || (lockHolder ? `等「${lockHolder}」释放目录` : stageLabel.value);
  if (operator) {
    return `${operator} · ${stageText}`;
  }
  return stageText;
});

/** 当前任务进度百分比 */
const progressPercent = computed(() => {
  const stageEvent = [...(snapshot.value?.events || [])].reverse().find((event) => event.type === 'stage');
  if (stageEvent?.type === 'stage') return Math.min(Math.max(stageEvent.percent, 0), 100);
  return running.value ? 4 : 0;
});

/** 运行态进度条样式变量（空闲行返回 undefined，避免给所有空闲行写入内联样式对象） */
const progressStyle = computed(() =>
  running.value ? { '--runtime-progress': `${progressPercent.value}%` } : undefined
);

/** 运行态悬浮提示 */
const tooltipTitle = computed(() => {
  if (!runtimeKnown.value && props.record.projectType !== 'backend') {
    return running.value ? '显示上次获取的任务，点击可重新查询' : '尚未确认当前任务状态';
  }
  if (!running.value) {
    if (props.record.projectType !== 'backend') return '当前没有运行中的发布或回滚任务';
    return props.record.serviceStatusOutput || `后端服务状态：${serviceState.value.title}`;
  }
  const operator = String(snapshot.value?.operator || '').trim() || '未知操作人';
  const base = `${operator}发起${actionLabel.value}，当前阶段：${stageLabel.value}，开始于 ${formatDeployDateTime(snapshot.value?.startedAt)}`;
  const reason = queueReasonText.value;
  // 阶段文案本身已是排队原因时不再重复
  return reason && !stageLabel.value.includes(reason) ? `${base}。${reason}。点击查看进度` : `${base}。点击查看进度`;
});
const emit = defineEmits<{
  (e: 'click'): void;
}>();
</script>

<template>
  <span
    v-fast-tip="tooltipTitle"
    class="target-runtime-cell"
    :class="[serviceState.className, { 'is-running': running, 'is-clickable': running }]"
    :style="progressStyle"
    @click="running && emit('click')"
  >
    <span class="target-runtime-cell__indicator">
      <span v-if="running" class="target-runtime-cell__spinner">
        <LoadingOutlined />
      </span>
      <span v-else class="target-runtime-cell__dot" />
    </span>
    <span class="target-runtime-cell__content">
      <strong>{{ running ? runningHeadline : serviceState.title }}</strong>
      <small>{{ running ? runningDetailText : serviceState.detail }}</small>
    </span>
    <span v-if="running" class="target-runtime-cell__progress" />
  </span>
</template>

<style scoped lang="less">
@import './style.less';
</style>
