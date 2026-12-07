<script setup lang="ts">
import { computed } from 'vue';
import { RocketOutlined, EyeOutlined, CloudUploadOutlined } from '@ant-design/icons-vue';
import { vFastTip } from '@/utils/fastTooltip';
import type { GitLabProject, GroupTreeNode } from '@/api/gitlab';

defineOptions({ name: 'ProjectActions' });

const props = defineProps<{
  record: GitLabProject | GroupTreeNode;
}>();

const emit = defineEmits<{
  (e: 'openGitOps', record: GitLabProject): void;
  (e: 'viewCode', record: GitLabProject): void;
  (e: 'openNginxDeploy', record: GitLabProject): void;
}>();

/** 判断当前行是否为 GitLab 分组 */
const isGroupRow = computed(() => 'isGroup' in props.record && props.record.isGroup);
</script>

<template>
  <div v-if="!isGroupRow" class="actions-cell">
    <a-button v-fast-tip="'配置 GitOps'" type="text" class="action-btn action-btn-primary" @click="emit('openGitOps', record as GitLabProject)">
      <RocketOutlined />
    </a-button>
    <a-button v-fast-tip="'查看代码'" type="text" class="action-btn action-btn-default" @click="emit('viewCode', record as GitLabProject)">
      <EyeOutlined />
    </a-button>
    <a-button v-fast-tip="'部署中心'" type="text" class="action-btn action-btn-primary" @click="emit('openNginxDeploy', record as GitLabProject)">
      <CloudUploadOutlined />
    </a-button>
  </div>
</template>

<style scoped lang="less">
@import './project-actions.less';
</style>
