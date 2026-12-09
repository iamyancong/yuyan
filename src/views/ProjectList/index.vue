<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { YCard } from '@yss-ui/components/lite';
import ProjectSearchForm from './components/SearchForm.vue';
import ProjectTable from './components/ProjectTable.vue';
import type { GitLabProject } from '@/api/gitlab';
import { useYssVxeUI } from '@/composables/useYssVxeUI';
import { useProjectList } from './hooks/useProjectList';
import { useProjectTableHeight } from './hooks/useProjectTableHeight';

defineOptions({ name: 'ProjectList' });

const props = defineProps<{ platformOnly?: boolean }>();

useYssVxeUI();

/** GitOps 配置弹窗依赖编辑器，仅在需要时加载 */
const GitOpsConfigModal = defineAsyncComponent(() => import('@/components/GitOpsConfigModal/index.vue'));
const ProjectCodeDrawer = defineAsyncComponent(() => import('./components/ProjectCodeDrawer.vue'));

const router = useRouter();

const {
  // 列与数据
  columns,
  loading,
  dataSource,
  expandedRowKeys,
  pagination,
  searchForm,

  // GitOps 弹窗
  gitopsVisible,
  gitopsAppName,
  gitopsDescription,
  gitopsSourceDefaultBranch,
  gitopsSourceProjectPath,
  gitopsSourceProjectId,

  // 行为
  handleSearch,
  handleReset,
  handleRefresh,
  handleTableChange,
  toggleGroupExpand,
  onOpenGitOps,
  initAuthCheck,
} = useProjectList(Boolean(props.platformOnly));

const codeDrawerVisible = ref(false);
const codeProject = ref<GitLabProject>();
const handleOpenCodeDrawer = (record: GitLabProject) => {
  if (!props.platformOnly) return;
  codeProject.value = record;
  codeDrawerVisible.value = true;
};

const dataLength = computed(() => dataSource.value.length);
const pageSize = computed(() => pagination.pageSize);
const { tableBoundaryRef, tableAreaRef, tableHeight, recalculateHeight } = useProjectTableHeight(loading, dataLength, pageSize);

/**
 * 跳转到部署中心
 * @param record - GitLab 项目记录
 */
const handleOpenNginxDeploy = (record: GitLabProject) => {
  router.push({
    path: '/deploy',
    query: {
      projectId: String(record.id),
      projectName: record.name,
      ...(props.platformOnly ? { projectDescription: record.description || '' } : {}),
      projectPath: record.path_with_namespace,
      repositoryUrl: record.http_url_to_repo,
      defaultBranch: record.default_branch || '',
    },
  });
};

onMounted(async () => {
  const loggedIn = await initAuthCheck();
  if (loggedIn) {
    handleSearch();
  } else {
    window.dispatchEvent(new CustomEvent('show-login-modal'));
  }
  recalculateHeight();
});
</script>

<template>
  <div ref="tableBoundaryRef" class="project-list-boundary">
    <YCard class="project-list-page" :class="{ 'ops-project-list-page': props.platformOnly }" :padding="14">
      <template #title>
        <div class="project-list-title">
          <span>{{ props.platformOnly ? '平台应用列表' : 'GitLab 仓库列表' }}</span>
          <em>{{ props.platformOnly ? 'yuyan-ops 创建项目' : '全量仓库检索与部署入口' }}</em>
        </div>
      </template>
      <ProjectSearchForm
        :model-value="searchForm"
        :loading="loading"
        :show-scope="!props.platformOnly"
        @update:model-value="(val) => Object.assign(searchForm, val)"
        @submit="handleSearch"
        @reset="handleReset"
        @refresh="handleRefresh"
      />

      <div ref="tableAreaRef" class="project-table-area">
        <ProjectTable
          :columns="columns"
          :data-source="dataSource"
          :loading="loading"
          :pagination="pagination"
          :expanded-row-keys="expandedRowKeys"
          :table-height="tableHeight"
          size="small"
          @change="handleTableChange"
          @toggleGroupExpand="toggleGroupExpand"
          @openGitOps="onOpenGitOps"
          @viewCode="handleOpenCodeDrawer"
          @openNginxDeploy="handleOpenNginxDeploy"
        />
      </div>
    </YCard>
  </div>

  <GitOpsConfigModal
    v-if="gitopsVisible"
    v-model:open="gitopsVisible"
    :appName="gitopsAppName"
    :description="gitopsDescription"
    :sourceDefaultBranch="gitopsSourceDefaultBranch"
    :sourceProjectPath="gitopsSourceProjectPath"
    :sourceProjectId="gitopsSourceProjectId || undefined"
  />

  <ProjectCodeDrawer
    v-if="codeDrawerVisible && codeProject"
    v-model:open="codeDrawerVisible"
    :projectId="codeProject.id"
    :projectName="codeProject.name"
    :defaultBranch="codeProject.default_branch || ''"
  />
</template>

<style scoped lang="less">
@import './style.less';
</style>
