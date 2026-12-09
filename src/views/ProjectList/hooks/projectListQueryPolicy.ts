import type { GitLabProject, ProjectSearchParams } from '../../../api/gitlab';

const PLATFORM_TOPIC = 'yuyan-ops';

/**
 * GitLab 仓库列表的项目范围。
 * - membership：我参与的（= GitLab「Your projects」，含所在分组内 Developer/Maintainer 等身份的项目）
 * - owned：我拥有的（个人命名空间 + 拥有 Owner 角色的项目）
 */
export type ProjectListScope = 'membership' | 'owned';

/** 仓库列表搜索表单。 */
export interface ProjectListSearchForm {
  search: string;
  id?: number;
  visibility?: ProjectSearchParams['visibility'];
  scope: ProjectListScope;
  archived: boolean;
  page: number;
  per_page: number;
  order_by: NonNullable<ProjectSearchParams['order_by']>;
  sort: NonNullable<ProjectSearchParams['sort']>;
  creator?: string;
  tagList?: string;
  starred?: boolean;
}

/** 默认范围：我参与的。 */
export const DEFAULT_PROJECT_LIST_SCOPE: ProjectListScope = 'membership';

/** 范围下拉选项。 */
export const PROJECT_LIST_SCOPE_OPTIONS: ReadonlyArray<{ label: string; value: ProjectListScope }> = [
  { label: '我参与的', value: 'membership' },
  { label: '我拥有的', value: 'owned' },
];

/** 生成默认（亦即「重置」后）的搜索表单。 */
export const createDefaultProjectListSearchForm = (): ProjectListSearchForm => ({
  search: '',
  id: undefined,
  visibility: undefined,
  scope: DEFAULT_PROJECT_LIST_SCOPE,
  archived: false,
  page: 1,
  per_page: 20,
  order_by: 'last_activity_at',
  sort: 'desc',
  creator: undefined,
  tagList: undefined,
  starred: undefined,
});

/**
 * 由表单与分页生成 GitLab `/projects` 请求参数。
 * @description membership 与 owned 互斥，只传其一；未知范围按默认 membership 处理，
 * 避免两者都不传时列出整个实例的 internal/public 项目。
 */
export const buildProjectListQueryParams = (
  form: Partial<ProjectListSearchForm>,
  paging: { page: number; pageSize: number },
  platformOnly = false
): ProjectSearchParams => {
  const params: ProjectSearchParams = {
    page: paging.page,
    per_page: paging.pageSize,
    order_by: form.order_by || 'last_activity_at',
    sort: form.sort || 'desc',
  };

  if (platformOnly) {
    params.membership = true;
    params.topic = PLATFORM_TOPIC;
  } else if (form.scope === 'owned') {
    params.owned = true;
  } else {
    params.membership = true;
  }

  const search = typeof form.search === 'string' ? form.search.trim() : '';
  const creator = !platformOnly && typeof form.creator === 'string' ? form.creator.trim() : '';
  // creator 客户端拼到 search 里（GitLab API 不直接支持）
  const mergedSearch = [search, creator].filter(Boolean).join(' ');
  if (mergedSearch) params.search = mergedSearch;

  if (form.id) params.id = form.id;
  if (form.visibility) params.visibility = form.visibility;
  if (!platformOnly) {
    params.archived = typeof form.archived === 'boolean' ? form.archived : false;
    if (typeof form.starred === 'boolean') params.starred = form.starred;
  }

  return params;
};

/** 应用 GitLab 列表接口无法完整执行的过滤规则，并同步分页总数。 */
export function filterProjectListPage<T extends Pick<GitLabProject, 'id' | 'topics' | 'tag_list'>>(
  projects: T[],
  total: number,
  form: Pick<ProjectListSearchForm, 'id' | 'tagList'>,
  platformOnly: boolean
): { items: T[]; total: number } {
  const tagList = platformOnly ? '' : String(form.tagList || '').trim();
  const tags = tagList.split(',').map((tag) => tag.trim()).filter(Boolean);
  const items = projects.filter((project) => {
    if (form.id && project.id !== form.id) return false;
    if (platformOnly) {
      return [project.topics, project.tag_list].some(
        (values) => Array.isArray(values) && values.includes(PLATFORM_TOPIC)
      );
    }
    return !tags.length || tags.some((tag) => project.topics?.includes(tag) || project.tag_list?.includes(tag));
  });
  return { items, total: form.id || tagList ? items.length : total };
}
