import { ref, reactive, watch } from 'vue';
import message from 'ant-design-vue/es/message';
import type { YTableColumn } from '@yss-ui/components/lite';
import { useAuth, waitForAuthReady } from '@/composables/useAuth';
import { getProjectsWithTotal, type GitLabProject, type GroupTreeNode } from '@/api/gitlab';
import {
  buildProjectListQueryParams,
  createDefaultProjectListSearchForm,
  filterProjectListPage,
  type ProjectListSearchForm,
} from './projectListQueryPolicy';

/** 管理 GitLab 仓库与平台应用列表各自的查询和分页状态。 */
export const useProjectList = (platformOnly: boolean) => {
  // 认证
  const { isLoggedIn, authLoading, authState } = useAuth();

  // 表格列
  const overflow = platformOnly ? {} : { showOverflow: false };
  const columns: YTableColumn[] = [
    { title: '项目名称', field: 'name', minWidth: 260, fixed: 'left', ...overflow },
    { title: '项目ID', field: 'id', width: 95, sortable: true, align: 'center' },
    { title: '仓库路径', field: 'path_with_namespace', minWidth: 240, ...overflow },
    { title: '默认分支', field: 'default_branch', width: 120, align: 'center', ...overflow },
    { title: '可见性', field: 'visibility', width: 90, align: 'center', ...overflow },
    { title: '最后活动', field: 'last_activity_at', width: 135, sortable: true },
    { title: '创建时间', field: 'created_at', width: 135, sortable: true },
  ];
  if (platformOnly) {
    columns.push({ title: '操作', field: 'actions', width: 140, fixed: 'right', align: 'center' });
  }

  // 状态
  const loading = ref(false);
  const dataSource = ref<(GitLabProject | GroupTreeNode)[]>([]);
  const expandedRowKeys = ref<number[]>([]);
  const gitopsVisible = ref(false);
  const gitopsAppName = ref('');
  const gitopsDescription = ref('');
  const gitopsSourceDefaultBranch = ref('');
  const gitopsSourceProjectPath = ref('');
  const gitopsSourceProjectId = ref<number | null>(null);

  // 分页
  const pagination = reactive({
    current: 1,
    pageSize: 20,
    total: 0,
    showSizeChanger: true,
    showQuickJumper: true,
    showTotal: (total: number, range: [number, number]) => `第 ${range[0]}-${range[1]} 条，共 ${total} 条`,
  });

  // 搜索表单（默认范围：我参与的 membership，隐藏已归档）
  const searchForm = reactive<ProjectListSearchForm>(createDefaultProjectListSearchForm());

  // 行为
  /** 请求序号：快速连搜/翻页时丢弃过期响应，防止旧数据覆盖新结果。 */
  let searchSeq = 0;
  const handleSearch = async (resetCurrent = true) => {
    if (!isLoggedIn.value) {
      window.dispatchEvent(new CustomEvent('show-login-modal'));
      return;
    }

    const seq = ++searchSeq;
    loading.value = true;
    if (resetCurrent) pagination.current = 1;

    try {
      const params = buildProjectListQueryParams(searchForm, {
        page: pagination.current,
        pageSize: pagination.pageSize,
      }, platformOnly);

      const { items: projects, total: headerTotal } = await getProjectsWithTotal(params);
      if (seq !== searchSeq) return; // 已有更新的请求发出，丢弃本次过期响应

      const page = filterProjectListPage(projects, headerTotal, searchForm, platformOnly);
      dataSource.value = page.items;
      pagination.total = page.total;

      if (page.items.length === 0) {
        message.info(platformOnly ? '暂无由平台创建的项目' : '未找到符合条件的项目');
      }
    } catch (error: any) {
      if (seq !== searchSeq) return;
      message.error(error?.response?.data?.message || error?.message || '搜索失败');
    } finally {
      if (seq === searchSeq) {
        loading.value = false;
      }
    }
  };

  const handleReset = () => {
    Object.assign(searchForm, createDefaultProjectListSearchForm());
    handleSearch();
  };

  /** 清空当前项目列表数据 */
  const clearData = () => {
    searchSeq++;
    loading.value = false;
    dataSource.value = [];
    expandedRowKeys.value = [];
    pagination.total = 0;
  };

  const handleRefresh = () => {
    handleSearch();
  };

  const handleTableChange = (paginationInfo: any, _filters: any, sorter: any) => {
    pagination.current = paginationInfo.current;
    pagination.pageSize = paginationInfo.pageSize;
    if (sorter.field && sorter.order) {
      searchForm.order_by = sorter.field;
      searchForm.sort = sorter.order === 'ascend' ? 'asc' : 'desc';
    }
    handleSearch(false);
  };

  const toggleGroupExpand = (record: GroupTreeNode) => {
    if (platformOnly) return;
    const index = expandedRowKeys.value.indexOf(record.id);
    if (index > -1) {
      expandedRowKeys.value.splice(index, 1);
      record.isExpanded = false;
    } else {
      expandedRowKeys.value.push(record.id);
      record.isExpanded = true;
    }
  };

  const onOpenGitOps = (record: GitLabProject | GroupTreeNode) => {
    if ('isGroup' in record) return;
    const repo = record as GitLabProject;
    gitopsAppName.value = repo.path || '';
    gitopsDescription.value = repo.description || '';
    gitopsSourceDefaultBranch.value = String(repo.default_branch || '').trim();
    gitopsSourceProjectPath.value = repo.path_with_namespace || '';
    gitopsSourceProjectId.value = repo.id || null;
    gitopsVisible.value = true;
  };

  const initAuthCheck = async () => {
    // 等待认证初始化完成（watch 驱动，替代原先的 100ms 忙等轮询）
    await waitForAuthReady();
    authReady = true;
    return isLoggedIn.value;
  };

  // 登录后自动刷新
  let authReady = false;
  watch(isLoggedIn, (nv, ov) => {
    if (!nv) {
      clearData();
      return;
    }
    if (nv && !ov && authReady) {
      handleSearch();
    }
  });

  return {
    // 认证
    isLoggedIn,
    authLoading,
    authState,

    // 列配置
    columns,

    // 状态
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
    clearData,
    handleTableChange,
    toggleGroupExpand,
    onOpenGitOps,
    initAuthCheck,
  };
};
