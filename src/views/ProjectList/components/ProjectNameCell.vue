<script setup lang="ts">
import { computed } from 'vue';
import { FolderOutlined, FileTextOutlined, PlusOutlined, MinusOutlined, CopyOutlined } from '@ant-design/icons-vue';
import { copyToClipboard } from '@yss-ui/utils';
import { openExternal } from '@/utils/open';
import { vFastTip } from '@/utils/fastTooltip';
import message from 'ant-design-vue/es/message';
import type { GitLabProject, GroupTreeNode } from '@/api/gitlab';

defineOptions({ name: 'ProjectNameCell' });

const props = defineProps<{
  record: GitLabProject | GroupTreeNode;
}>();

const emit = defineEmits<{
  (e: 'toggleGroup', record: GroupTreeNode): void;
}>();

/** 是否为 GitLab 分组行 */
const isGroup = computed(() => 'isGroup' in props.record && props.record.isGroup);

/** 项目或分组的完整路径 */
const projectPath = computed(() => {
  if ('path_with_namespace' in props.record) return props.record.path_with_namespace || props.record.path || props.record.name;
  return props.record.full_path || props.record.name;
});

/** 项目描述文本 */
const projectDescription = computed(() => {
  if ('description' in props.record && props.record.description) return props.record.description;
  return isGroup.value ? `分组：${projectPath.value}` : '-';
});

/** 当前行头像地址 */
const avatarUrl = computed(() => {
  if (isGroup.value) return (props.record as GroupTreeNode).avatar_url;
  return (props.record as GitLabProject).owner?.avatar_url;
});

/** 分组展开状态 */
const groupExpanded = computed(() => (isGroup.value ? Boolean((props.record as GroupTreeNode).isExpanded) : false));

/** 切换分组展开状态 */
const handleToggleGroup = () => {
  if (!isGroup.value) return;
  emit('toggleGroup', props.record as GroupTreeNode);
};

/** 复制项目名称 */
const copyProjectName = async () => {
  const copied = await copyToClipboard(props.record.name);

  if (copied) {
    message.success('项目名称已复制到剪贴板');
    return;
  }

  message.error('复制失败');
};
</script>

<template>
  <div :class="['project-name-cell', { 'project-name-cell--group': isGroup }]">
    <a-button v-if="isGroup" type="text" size="small" class="group-toggle-btn" @click="handleToggleGroup">
      <template #icon><component :is="groupExpanded ? MinusOutlined : PlusOutlined" /></template>
    </a-button>
    <span class="project-name-icon">
      <a-avatar v-if="avatarUrl" :src="avatarUrl" :size="26" />
      <FolderOutlined v-else-if="isGroup" />
      <FileTextOutlined v-else />
    </span>
    <span class="project-name-main">
      <a v-fast-tip="projectPath" :href="record.web_url" class="project-name-link" @click.prevent.stop="openExternal(record.web_url)">{{ record.name }}</a>
      <span v-fast-tip="projectDescription" class="project-name-desc">{{ projectDescription }}</span>
    </span>
    <a-button v-fast-tip="'复制项目名称'" type="text" size="small" class="copy-btn" @click="copyProjectName">
      <template #icon><CopyOutlined /></template>
    </a-button>
  </div>
</template>

<style scoped lang="less">
@import './project-name-cell.less';
</style>
