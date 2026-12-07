<script setup lang="ts">
import { computed } from 'vue';
import { ExportOutlined } from '@ant-design/icons-vue';
import type { DeployRecord, DeployTarget } from '@/api/deploy';
import { openExternal } from '@/utils/open';
import { vFastTip } from '@/utils/fastTooltip';
import { getProjectDescription } from './constant';
import { getSiteReadinessStatus, type TargetSiteMeta } from '../DeployTargetSiteSummaryCell/constant';
import ProjectTypeIcon from '../ProjectTypeIcon/index.vue';

defineOptions({ name: 'NginxProjectNameCell' });

const props = defineProps<{
  record: DeployTarget | DeployRecord;
  /** 是否在项目名称列显示可访问状态 */
  showAccessStatus?: boolean;
  /** 可选由父表格预计算的站点摘要元数据，避免与站点摘要列重复解析 URL 与正则 */
  siteMeta?: TargetSiteMeta | null;
}>();

const siteMeta = computed(() => {
  if (!props.showAccessStatus) return null;
  if (props.siteMeta !== undefined) return props.siteMeta;
  return getSiteReadinessStatus(props.record as DeployTarget);
});

/** 名称悬浮提示配置：项目名 + 可选仓库地址/路径副标题 */
const nameTipPayload = computed(() => {
  const title = String(props.record.projectName || '').trim();
  const sub = String(props.record.repositoryUrl || props.record.projectPath || '').trim();
  const subtitle = sub && sub !== title ? sub : undefined;
  return title || subtitle ? { title, subtitle } : undefined;
});

/** 项目备注展示文本 */
const projectDescription = computed(() => getProjectDescription(props.record));

/** 打开部署目标的页面访问地址。 */
const handleOpenVisit = () => {
  if (siteMeta.value?.isAccessible && siteMeta.value.visitUrl) {
    openExternal(siteMeta.value.visitUrl);
  }
};
</script>

<template>
  <div class="nginx-project-name-cell">
    <ProjectTypeIcon :type="props.record.projectType" />
    <div class="nginx-project-name-cell__main">
      <a
        v-if="props.record.repositoryUrl"
        v-fast-tip="nameTipPayload"
        class="nginx-project-name-cell__link"
        :href="props.record.repositoryUrl"
        @click.prevent.stop="openExternal(props.record.repositoryUrl)"
      >
        <span class="nginx-project-name-cell__name">{{ props.record.projectName }}</span>
      </a>
      <span v-else v-fast-tip="nameTipPayload" class="nginx-project-name-cell__name">{{ props.record.projectName }}</span>
      <div class="nginx-project-name-cell__meta">
        <a-tag
          v-if="siteMeta?.isAccessible"
          v-fast-tip="siteMeta.visitUrl"
          class="nginx-project-name-cell__access-tag"
          color="success"
          @click.stop="handleOpenVisit"
        >
          可访问
          <ExportOutlined />
        </a-tag>
        <span v-fast-tip="projectDescription" class="nginx-project-name-cell__description">{{ projectDescription }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped lang="less">
@import './style.less';
</style>
