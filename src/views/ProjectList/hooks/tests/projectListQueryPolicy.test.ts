import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildProjectListQueryParams,
  createDefaultProjectListSearchForm,
  filterProjectListPage,
  PROJECT_LIST_SCOPE_OPTIONS,
} from '../projectListQueryPolicy.ts';

const paging = { page: 1, pageSize: 20 };

test('默认表单：按成员范围查询、隐藏归档、不传 owned', () => {
  const params = buildProjectListQueryParams(createDefaultProjectListSearchForm(), paging);
  assert.equal(params.membership, true);
  assert.equal('owned' in params, false);
  assert.equal(params.archived, false);
  assert.deepEqual(params, {
    page: 1,
    per_page: 20,
    order_by: 'last_activity_at',
    sort: 'desc',
    membership: true,
    archived: false,
  });
});

test('重置：切到「我拥有的」后再重置，回到 membership 且不含 owned', () => {
  const form = { ...createDefaultProjectListSearchForm(), scope: 'owned' as const, search: 'abc' };
  Object.assign(form, createDefaultProjectListSearchForm());
  const params = buildProjectListQueryParams(form, paging);
  assert.equal(params.membership, true);
  assert.equal('owned' in params, false);
  assert.equal('search' in params, false);
});

test('我拥有的：只传 owned，不传 membership', () => {
  const params = buildProjectListQueryParams({ ...createDefaultProjectListSearchForm(), scope: 'owned' }, paging);
  assert.equal(params.owned, true);
  assert.equal('membership' in params, false);
});

test('未知或缺失范围按 membership 兜底，archived 缺失按 false', () => {
  const params = buildProjectListQueryParams({ scope: 'all' as any }, { page: 3, pageSize: 50 });
  assert.equal(params.membership, true);
  assert.equal('owned' in params, false);
  assert.equal(params.archived, false);
  assert.equal(params.page, 3);
  assert.equal(params.per_page, 50);
});

test('搜索词去空白并拼接 creator，可见性与 id 透传', () => {
  const params = buildProjectListQueryParams(
    { ...createDefaultProjectListSearchForm(), search: '  zh-boot ', creator: ' wang ', visibility: 'private', id: 1282 },
    paging
  );
  assert.equal(params.search, 'zh-boot wang');
  assert.equal(params.visibility, 'private');
  assert.equal(params.id, 1282);
});

test('范围选项：我参与的在前（默认），我拥有的在后', () => {
  assert.deepEqual(
    PROJECT_LIST_SCOPE_OPTIONS.map((o) => o.value),
    ['membership', 'owned']
  );
});

test('平台列表继续按成员和平台标签查询，包含归档状态未指定的项目', () => {
  const params = buildProjectListQueryParams(
    { ...createDefaultProjectListSearchForm(), search: '  demo ', scope: 'owned' },
    paging,
    true
  );
  assert.deepEqual(params, {
    page: 1, per_page: 20, order_by: 'last_activity_at', sort: 'desc',
    membership: true, topic: 'yuyan-ops', search: 'demo',
  });
});

test('平台列表兼容新旧标签字段，显式 ID 过滤时使用本页总数', () => {
  const projects = [
    { id: 1, topics: ['yuyan-ops'], tag_list: [] },
    { id: 2, topics: [], tag_list: ['yuyan-ops'] },
    { id: 3, topics: ['other'], tag_list: [] },
  ];
  assert.deepEqual(filterProjectListPage(projects, 42, {}, true), { items: projects.slice(0, 2), total: 42 });
  assert.deepEqual(filterProjectListPage(projects, 42, { id: 2 }, true), { items: [projects[1]], total: 1 });
  assert.deepEqual(filterProjectListPage(projects, 42, { tagList: 'other' }, false), { items: [projects[2]], total: 1 });
});
