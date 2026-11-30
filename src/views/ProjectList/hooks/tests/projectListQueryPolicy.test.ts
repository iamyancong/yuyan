import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildProjectListQueryParams,
  createDefaultProjectListSearchForm,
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
