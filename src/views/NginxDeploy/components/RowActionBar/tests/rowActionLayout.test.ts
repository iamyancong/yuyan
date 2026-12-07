import test from 'node:test';
import assert from 'node:assert/strict';
import { computed, shallowReactive } from 'vue';
import { isRowActionBusy, resolveRowActionLayout, resolveRowActionToken, type RowActionButton } from '../rowActionLayout.ts';

const btn = (key: string, extra: Partial<RowActionButton> = {}): RowActionButton => ({ key, text: key, ...extra });

const TARGET_BUTTONS: RowActionButton[] = [
  btn('progress', { variant: 'primary', hideFn: ({ row }) => !row.running }),
  btn('deploy', { variant: 'primary', hideFn: ({ row }) => row.running }),
  btn('nginx', { variant: 'icon', hideFn: ({ row }) => row.backend }),
  btn('edit', { variant: 'icon' }),
  btn('promote', { variant: 'menu', hideFn: ({ row }) => row.backend }),
  btn('logs', { variant: 'icon', hideFn: ({ row }) => !row.backend }),
  btn('delete', { variant: 'menu', danger: true }),
];

test('前端目标：发布为主操作，Nginx 配置第二位、编辑第三位，同步下游与删除进更多，删除在最后', () => {
  const layout = resolveRowActionLayout(TARGET_BUTTONS, { row: { running: false, backend: false } });
  assert.equal(layout.primary?.key, 'deploy');
  assert.deepEqual(layout.icons.map((b) => b.key), ['nginx', 'edit']);
  assert.deepEqual(layout.menu.map((b) => b.key), ['promote', 'delete']);
});

test('运行中：查看进度取代发布成为主操作', () => {
  const layout = resolveRowActionLayout(TARGET_BUTTONS, { row: { running: true, backend: false } });
  assert.equal(layout.primary?.key, 'progress');
});

test('图标按钮超过上限时溢出进更多，保持原顺序；危险按钮即使标成 icon 也只进菜单末尾', () => {
  const layout = resolveRowActionLayout(TARGET_BUTTONS, { row: { running: false, backend: true } }, { maxIcons: 1 });
  assert.deepEqual(layout.icons.map((b) => b.key), ['edit']);
  assert.deepEqual(layout.menu.map((b) => b.key), ['logs', 'delete']);
  const risky = resolveRowActionLayout([btn('a', { variant: 'icon', danger: true }), btn('b', { variant: 'menu' })], {});
  assert.deepEqual(risky.icons, []);
  assert.deepEqual(risky.menu.map((b) => b.key), ['b', 'a']);
});

test('多个 primary 只取第一个，其余降级；缺省 variant 视为 menu；全部隐藏时为空', () => {
  const layout = resolveRowActionLayout([btn('x', { variant: 'primary' }), btn('y', { variant: 'primary' }), btn('z')], {});
  assert.equal(layout.primary?.key, 'x');
  assert.deepEqual(layout.menu.map((b) => b.key), ['y', 'z']);
  const empty = resolveRowActionLayout([btn('h', { hideFn: () => true })], {});
  assert.deepEqual(empty, { primary: null, icons: [], links: [], menu: [] });
});

test('link 形态（发布编排矩阵）：前 2 个可见链接直接展示，其余进更多，危险项固定末尾', () => {
  const buttons: RowActionButton[] = [
    btn('promote', { variant: 'link', hideFn: ({ row }) => !row.canPromote }),
    btn('bind', { variant: 'link' }),
    btn('toggleMode', { variant: 'link' }),
    btn('exclude', { variant: 'link' }),
    btn('reset', { variant: 'link', danger: true }),
  ];
  const full = resolveRowActionLayout(buttons, { row: { canPromote: true } });
  assert.deepEqual(full.links.map((b) => b.key), ['promote', 'bind']);
  assert.deepEqual(full.menu.map((b) => b.key), ['toggleMode', 'exclude', 'reset']);
  const noPromote = resolveRowActionLayout(buttons, { row: { canPromote: false } });
  assert.deepEqual(noPromote.links.map((b) => b.key), ['bind', 'toggleMode']);
});

test('disabledReasonFn 不影响分区：被禁用的按钮仍然可见（置灰而不是隐藏）', () => {
  const buttons: RowActionButton[] = [
    btn('deploy', { variant: 'primary', disabledReasonFn: () => '当前角色无权限' }),
    btn('edit', { variant: 'icon', disabledReasonFn: () => '当前角色无权限' }),
    btn('delete', { variant: 'menu', danger: true, disabledReasonFn: () => '当前角色无权限' }),
  ];
  const layout = resolveRowActionLayout(buttons, { row: {} });
  assert.equal(layout.primary?.key, 'deploy');
  assert.deepEqual(layout.icons.map((b) => b.key), ['edit']);
  assert.deepEqual(layout.menu.map((b) => b.key), ['delete']);
});

test('矩阵：同步为主操作小按钮，切换/绑定为图标，其余进更多', () => {
  const buttons: RowActionButton[] = [
    btn('promote', { variant: 'primary', hideFn: ({ row }) => !row.canPromote }),
    btn('bind', { variant: 'icon', hideFn: ({ row }) => !row.bindable }),
    btn('toggleMode', { variant: 'icon', hideFn: ({ row }) => row.excluded }),
    btn('exclude', { variant: 'menu' }),
    btn('reset', { variant: 'menu' }),
  ];
  const full = resolveRowActionLayout(buttons, { row: { canPromote: true, bindable: false, excluded: false } });
  assert.equal(full.primary?.key, 'promote');
  assert.deepEqual(full.icons.map((b) => b.key), ['toggleMode']);
  assert.deepEqual(full.links, []);
  assert.deepEqual(full.menu.map((b) => b.key), ['exclude', 'reset']);
  const bindable = resolveRowActionLayout(buttons, { row: { canPromote: true, bindable: true, excluded: false } });
  assert.deepEqual(bindable.icons.map((b) => b.key), ['bind', 'toggleMode']);
  const noPromote = resolveRowActionLayout(buttons, { row: { canPromote: false, bindable: true, excluded: false } });
  assert.equal(noPromote.primary, null);
  assert.deepEqual(noPromote.icons.map((b) => b.key), ['bind', 'toggleMode']);
});

test('resolveRowActionToken：按行 id / key / 对象引用区分不同行，避免 loading 状态串行', () => {
  assert.equal(resolveRowActionToken({ row: { id: 101 } }), 101);
  assert.equal(resolveRowActionToken({ row: { id: 0 } }), 0);
  assert.notEqual(resolveRowActionToken({ row: { id: 101 } }), resolveRowActionToken({ row: { id: 102 } }));
  assert.equal(resolveRowActionToken({ row: { key: 'row-a' } }), 'row-a');
  const rowA = { name: 'a' };
  const rowB = { name: 'b' };
  assert.equal(resolveRowActionToken({ row: rowA }), rowA);
  assert.notEqual(resolveRowActionToken({ row: rowA }), resolveRowActionToken({ row: rowB }));
});

test('isRowActionBusy：在 shallowReactive 初始空对象上能正确建立 computed 依赖，切换检测连接 loading', () => {
  const busyRowByKey = shallowReactive<Record<string, unknown>>({});
  const row1Busy = computed(() => isRowActionBusy(busyRowByKey, 'test', 101));
  const row2Busy = computed(() => isRowActionBusy(busyRowByKey, 'test', 102));

  assert.equal(row1Busy.value, false);
  assert.equal(row2Busy.value, false);

  busyRowByKey.test = 101;
  assert.equal(row1Busy.value, true);
  assert.equal(row2Busy.value, false);

  delete busyRowByKey.test;
  assert.equal(row1Busy.value, false);
  assert.equal(row2Busy.value, false);

  busyRowByKey.test = 0;
  assert.equal(isRowActionBusy(busyRowByKey, 'test', 0), true);
  assert.equal(isRowActionBusy(busyRowByKey, 'test', undefined), false);
});
