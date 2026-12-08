<script setup lang="ts">
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import { CloudServerOutlined, DeploymentUnitOutlined, PlusOutlined, SafetyCertificateOutlined, ThunderboltOutlined } from '@ant-design/icons-vue';
import { YButton } from '@yss-ui/components/lite';
import type { DeployServer, DeployTarget } from '@/api/deploy';
import {
  YUYAN_SELECT_DROPDOWN_CLASS,
  createTwoLineSelectOption,
} from '@/utils/selectOptions';
import type { RuntimeAwareDeployTarget } from '../../types';
import { useNginxDeployContext } from '../../hooks/useNginxDeployContext';
import { shouldShowCentralBackupEntry } from '../CentralBackupDrawer/centralBackupPolicy';
import { calcStep2Diagnostic } from './constant';
import DisabledTip from '@/components/DisabledTip/index.vue';
import { resolveCreateReason } from '../../hooks/deployActionReasons';

defineOptions({ name: 'DeployHero' });

const router = useRouter();
const { projectType, setProjectType, authState, userRole } = useNginxDeployContext();

/** 新增服务器（仅 admin）/ 新增部署目标（operator 及以上）：无权限置灰并提示，不隐藏 */
const createServerReason = computed(() => resolveCreateReason('server', userRole?.value));
const createTargetReason = computed(() => resolveCreateReason('target', userRole?.value));

/** 是否展示「中央灾备」入口（前端隐藏仅作体验，门禁以服务端为准）。 */
const showCentralBackup = computed(() => shouldShowCentralBackupEntry(Boolean(authState.value?.isSystemAdmin)));

/**
 * 部署中心 Hero 组件属性
 */
interface DeployHeroProps {
  /** 是否存在项目上下文 */
  hasProjectContext: boolean;
  /** 项目名称 */
  projectName?: string;
  /** 项目默认分支 */
  defaultBranch?: string;
  /** 服务器列表（用于流程诊断） */
  servers?: DeployServer[];
  /** 部署目标列表（用于流程诊断） */
  targets?: (DeployTarget | RuntimeAwareDeployTarget)[];
}

const props = withDefaults(defineProps<DeployHeroProps>(), {
  servers: () => [],
  targets: () => [],
});

const emit = defineEmits<{
  /** 触发新增服务器 */
  (e: 'createServer'): void;
  /** 触发 Nginx 管理 */
  (e: 'nginxManage'): void;
  /** 触发新增部署目标 */
  (e: 'createTarget'): void;
  /** 触发中央灾备抽屉 */
  (e: 'centralBackup'): void;
  /** 切换激活 Tab */
  (e: 'selectTab', tabKey: 'targets' | 'servers' | 'records'): void;
}>();

/** 流程第二步诊断结果 */
const step2Diag = computed(() => calcStep2Diagnostic(props.servers, props.targets));

/** 步骤 1 点击处理 */
const handleStep1Click = () => {
  if (props.targets.length === 0) {
    emit('createTarget');
  } else {
    emit('selectTab', 'targets');
  }
};

/** 步骤 2 点击处理：按诊断状态智能跳转 */
const handleStep2Click = () => {
  if (step2Diag.value.state === 'no_server') {
    emit('createServer');
  } else if (step2Diag.value.state === 'unlinked_targets') {
    emit('selectTab', 'targets');
  } else {
    emit('nginxManage');
  }
};

/** 步骤 3 点击处理 */
const handleStep3Click = () => {
  emit('selectTab', 'records');
};

/** 部署中心顶部项目类型双行切换选项 */
const projectTypeOptions = [
  createTwoLineSelectOption({
    value: 'all',
    title: '全部项目',
    description: '同时展示前端静态站点与后端托管服务',
  }),
  createTwoLineSelectOption({
    value: 'frontend',
    title: '前端应用',
    description: '静态站点、门户主应用与微应用目标',
  }),
  createTwoLineSelectOption({
    value: 'backend',
    title: '后端服务',
    description: 'Java Jar 构建部署与进程健康托管',
  }),
];

/** 步骤 4 点击处理：前往独立可视化发布编排工作台 */
const handleOpenPipelineWorkspace = () => {
  void router.push('/pipelines');
};
</script>

<template>
  <div class="deploy-hero">
    <div class="deploy-hero__content">
      <div class="deploy-hero__left">
        <div class="deploy-hero__kicker">Deploy Center</div>
        <h1 class="deploy-hero__title">
          部署中心
          <span class="title-split">·</span>
          <span class="glass-type-select-wrapper">
            <a-select
              :value="projectType"
              :bordered="false"
              class="glass-type-select"
              :popup-class-name="YUYAN_SELECT_DROPDOWN_CLASS"
              :popup-match-select-width="false"
              :dropdown-style="{ minWidth: '250px' }"
              option-label-prop="title"
              :list-item-height="56"
              :options="projectTypeOptions"
              @change="setProjectType"
            />
          </span>
        </h1>
        <div class="deploy-hero__subtitle">
          <p v-if="hasProjectContext" class="context-desc">
            已从平台应用列表预选：<strong>{{ projectName }}</strong>
            <span class="branch-pill" v-if="defaultBranch">
              {{ defaultBranch }}
            </span>
          </p>
          <p v-else class="context-desc">
            可直接选择项目和分支新建部署目标，也可从“平台应用列表”带项目上下文进入。
          </p>
        </div>

        <div class="deploy-hero__flow">
          <a-tooltip title="点击查看部署目标或新建目标">
            <button type="button" class="flow-step is-clickable" @click="handleStep1Click">
              1. 创建部署目标
              <span v-if="targets.length > 0" class="flow-step__badge">({{ targets.length }})</span>
            </button>
          </a-tooltip>
          <i class="flow-line" />
          <a-tooltip :title="step2Diag.tooltip">
            <button
              type="button"
              :class="['flow-step', 'is-clickable', `is-${step2Diag.tagColor}`]"
              @click="handleStep2Click"
            >
              2. Nginx 关联配置
              <a-tag :color="step2Diag.tagColor" class="flow-step__tag">
                {{ step2Diag.tagText }}
              </a-tag>
            </button>
          </a-tooltip>
          <i class="flow-line" />
          <a-tooltip title="点击查看发布历史与版本管理">
            <button type="button" class="flow-step is-clickable" @click="handleStep3Click">
              3. 发布与版本管理
            </button>
          </a-tooltip>
          <i class="flow-line" />
          <a-tooltip title="前往多环境节点画布，配置 SIT → UAT 可视化发布编排与批量同步">
            <button type="button" class="flow-step is-clickable" @click="handleOpenPipelineWorkspace">
              <DeploymentUnitOutlined style="margin-right: 5px" />
              4. 发布编排画布 ↗
            </button>
          </a-tooltip>
        </div>
      </div>

      <div class="deploy-hero__right">
        <a-space :size="12" class="hero-actions">
          <DisabledTip :reason="createServerReason" placement="bottom">
            <YButton class="hero-btn" :disabled="Boolean(createServerReason)" @click="emit('createServer')">
              <template #icon><CloudServerOutlined /></template>
              新增服务器
            </YButton>
          </DisabledTip>
          <YButton class="hero-btn" @click="emit('nginxManage')">
            <template #icon><ThunderboltOutlined /></template>
            Nginx 管理
          </YButton>
          <YButton v-if="showCentralBackup" class="hero-btn" @click="emit('centralBackup')">
            <template #icon><SafetyCertificateOutlined /></template>
            中央灾备
          </YButton>
          <DisabledTip :reason="createTargetReason" placement="bottom">
            <YButton class="hero-btn primary-hero-btn" type="primary" :disabled="Boolean(createTargetReason)" @click="emit('createTarget')">
              <template #icon><PlusOutlined /></template>
              新增部署目标
            </YButton>
          </DisabledTip>
        </a-space>
      </div>
    </div>
  </div>
</template>

<style scoped lang="less">
@import './style.less';
</style>

<style lang="less">
@import './popup.less';
</style>
