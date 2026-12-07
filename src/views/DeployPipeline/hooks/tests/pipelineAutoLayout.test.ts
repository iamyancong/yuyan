import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_LAYOUT,
  PIPELINE_FIT_VIEW_OPTIONS,
  computeFitViewport,
  assignLayers,
  computeLayeredLayout,
  easeInOutCubic,
  estimateEdgeLabelWidth,
  interpolatePositions,
  snapToGrid,
} from '../pipelineAutoLayout.ts';

const node = (id: string, x = 0, y = 0) => ({ id, position: { x, y } });
const edge = (source: string, target: string) => ({ id: `${source}->${target}`, source, target });

test('两阶段：列间距 = 节点宽 + 标签宽 + 两侧留白，标签两侧都留出可见连线与箭头', () => {
  const nodes = [node('sit', 300, 40), node('uat', 380, 40)];
  const edges = [edge('sit', 'uat')];
  const labelWidth = 196;
  const pos = computeLayeredLayout(nodes, edges, {
    nodeSizes: { sit: { width: 236, height: 160 }, uat: { width: 236, height: 160 } },
    labelWidths: { 'sit->uat': labelWidth },
  });
  const sit = pos.get('sit')!;
  const uat = pos.get('uat')!;
  const visibleGap = uat.x - (sit.x + 236);
  assert.ok(visibleGap >= labelWidth + 2 * 40, `gap=${visibleGap}`);
  assert.equal(sit.y, uat.y, '同高节点中心对齐，连线水平');
  assert.equal(sit.x, snapToGrid(AUTO_LAYOUT.START_X));
});

test('标签很窄时仍保持最小连线长度；节点高度不一时按中心线对齐', () => {
  const pos = computeLayeredLayout([node('a'), node('b')], [edge('a', 'b')], {
    nodeSizes: { a: { width: 236, height: 120 }, b: { width: 236, height: 180 } },
    labelWidths: { 'a->b': 20 },
  });
  const a = pos.get('a')!;
  const b = pos.get('b')!;
  assert.ok(b.x - (a.x + 236) >= AUTO_LAYOUT.MIN_EDGE_GAP - AUTO_LAYOUT.GRID);
  assert.ok(Math.abs(a.y + 60 - (b.y + 90)) <= AUTO_LAYOUT.GRID, '中心线误差不超过一个网格');
});

test('多阶段：每列间距按各自进入的标签宽度独立计算，X 严格递增', () => {
  const nodes = ['dev', 'sit', 'pre', 'prod'].map((id, i) => node(id, i * 10, 0));
  const edges = [edge('dev', 'sit'), edge('sit', 'pre'), edge('pre', 'prod')];
  const pos = computeLayeredLayout(nodes, edges, {
    labelWidths: { 'dev->sit': 100, 'sit->pre': 260, 'pre->prod': 100 },
  });
  const xs = ['dev', 'sit', 'pre', 'prod'].map((id) => pos.get(id)!.x);
  assert.ok(xs[0] < xs[1] && xs[1] < xs[2] && xs[2] < xs[3]);
  assert.ok(xs[2] - xs[1] > xs[1] - xs[0], '宽标签所在的列间距更大');
  assert.equal(new Set(['dev', 'sit', 'pre', 'prod'].map((id) => pos.get(id)!.y)).size, 1);
});

test('分叉：同层两个下游围绕中心线对称、互不重叠；汇合节点位于更后一层', () => {
  const nodes = [node('sit'), node('uat', 0, 0), node('pre', 0, 300), node('prod')];
  const edges = [edge('sit', 'uat'), edge('sit', 'pre'), edge('uat', 'prod'), edge('pre', 'prod')];
  const layers = assignLayers(nodes, edges);
  assert.deepEqual([layers.get('sit'), layers.get('uat'), layers.get('pre'), layers.get('prod')], [0, 1, 1, 2]);
  const pos = computeLayeredLayout(nodes, edges);
  const uat = pos.get('uat')!;
  const pre = pos.get('pre')!;
  assert.equal(uat.x, pre.x);
  assert.ok(pre.y - uat.y >= AUTO_LAYOUT.NODE_HEIGHT + AUTO_LAYOUT.ROW_GAP - AUTO_LAYOUT.GRID, '不重叠');
  assert.ok(uat.y < pos.get('sit')!.y && pre.y > pos.get('sit')!.y, '围绕中心线对称');
  assert.ok(pos.get('prod')!.x > uat.x);
});

test('环与自环不会死循环；未连线草稿节点排在主图下方', () => {
  const nodes = [node('a', 0), node('b', 100), node('c', 200), node('draft', 50)];
  const edges = [edge('a', 'b'), edge('b', 'c'), edge('c', 'a'), edge('b', 'b'), edge('a', 'ghost')];
  const pos = computeLayeredLayout(nodes, edges);
  assert.equal(pos.size, 4);
  const mainBottom = Math.max(...['a', 'b', 'c'].map((id) => pos.get(id)!.y)) + AUTO_LAYOUT.NODE_HEIGHT;
  assert.ok(pos.get('draft')!.y >= mainBottom);
  const only = computeLayeredLayout([node('x'), node('y', 10)], []);
  assert.equal(only.get('x')!.y, only.get('y')!.y);
  assert.ok(only.get('y')!.x > only.get('x')!.x);
});

test('标签宽度估算：运维态待同步标签明显宽于编辑态 / 空闲态，与实际渲染量级一致', () => {
  const pending = estimateEdgeLabelWidth({ syncMode: 'artifactSync', pendingCount: 5, canQuickSync: true });
  const idle = estimateEdgeLabelWidth({ syncMode: 'artifactSync' });
  const rebuild = estimateEdgeLabelWidth({ syncMode: 'rebuildCommit' });
  assert.ok(pending > idle + 60, `pending=${pending} idle=${idle}`);
  assert.ok(pending >= 170 && pending <= 230, `pending=${pending}`);
  assert.ok(rebuild > 80 && rebuild < 140);
});

test('缓动插值：起止点精确、中间点单调', () => {
  assert.equal(easeInOutCubic(0), 0);
  assert.equal(easeInOutCubic(1), 1);
  assert.equal(easeInOutCubic(2), 1);
  const from = new Map([['a', { x: 0, y: 0 }]]);
  const to = new Map([['a', { x: 100, y: 50 }], ['b', { x: 10, y: 10 }]]);
  assert.deepEqual(interpolatePositions(from, to, 0).get('a'), { x: 0, y: 0 });
  assert.deepEqual(interpolatePositions(from, to, 1).get('a'), { x: 100, y: 50 });
  assert.deepEqual(interpolatePositions(from, to, 0.5).get('b'), { x: 10, y: 10 });
  const mid = interpolatePositions(from, to, 0.5).get('a')!;
  assert.ok(mid.x > 0 && mid.x < 100);
});

test('fitView 参数：留白是偏小的固定像素；缩放下限保证可读（≥0.85），上限 1', () => {
  const { padding, minZoom, maxZoom } = PIPELINE_FIT_VIEW_OPTIONS;
  for (const value of Object.values(padding)) assert.ok(Number.isInteger(value) && value >= 16 && value <= 80, `padding=${value}`);
  assert.ok(padding.bottom > padding.top, '底部预留悬浮工具栏');
  assert.ok(minZoom >= 0.85 && minZoom < maxZoom && maxZoom === 1);
});

test('computeFitViewport：2 个节点放得下时放大到 1 并居中，不为留白缩小', () => {
  // SIT + UAT：236 + 290 + 236 = 762 宽，画布 1000×420
  const bounds = { x: 60, y: 120, width: 762, height: 156 };
  const vp = computeFitViewport(bounds, { width: 1000, height: 420 });
  assert.equal(vp.zoom, 1);
  const left = vp.x + bounds.x * vp.zoom;
  const right = 1000 - (vp.x + (bounds.x + bounds.width) * vp.zoom);
  assert.ok(Math.abs(left - right) <= 1, `水平居中 left=${left} right=${right}`);
  const padding = PIPELINE_FIT_VIEW_OPTIONS.padding;
  const top = vp.y + bounds.y * vp.zoom;
  const bottom = 420 - (vp.y + (bounds.y + bounds.height) * vp.zoom);
  assert.ok(Math.abs(top - padding.top - (bottom - padding.bottom)) <= 1, '在扣除留白后的可用区域内垂直居中');
});

test('computeFitViewport：窄画布下 2 个节点也不低于 minZoom（Ryan 场景：此前被缩到 58%）', () => {
  const bounds = { x: 60, y: 120, width: 762, height: 156 };
  const vp = computeFitViewport(bounds, { width: 700, height: 420 });
  assert.ok(vp.zoom >= PIPELINE_FIT_VIEW_OPTIONS.minZoom, `zoom=${vp.zoom}`);
  assert.ok(vp.zoom > 0.58);
});

test('computeFitViewport：4 阶段超宽时缩放止于下限、内容左对齐可平移；刚好放得下时按比例缩小', () => {
  const wide = { x: 60, y: 100, width: 1800, height: 156 };
  const vp = computeFitViewport(wide, { width: 1100, height: 420 });
  assert.equal(vp.zoom, PIPELINE_FIT_VIEW_OPTIONS.minZoom);
  assert.equal(vp.x + wide.x * vp.zoom, PIPELINE_FIT_VIEW_OPTIONS.padding.left, '起点节点完整可见');
  const snug = computeFitViewport({ x: 0, y: 0, width: 1200, height: 150 }, { width: 1100, height: 420 });
  assert.ok(snug.zoom < 1 && snug.zoom >= PIPELINE_FIT_VIEW_OPTIONS.minZoom, `zoom=${snug.zoom}`);
});

test('computeFitViewport：高度受限时同样遵守缩放下限，且自定义范围生效', () => {
  const tall = { x: 0, y: 0, width: 300, height: 900 };
  assert.equal(computeFitViewport(tall, { width: 1000, height: 500 }).zoom, PIPELINE_FIT_VIEW_OPTIONS.minZoom);
  const custom = computeFitViewport(tall, { width: 1000, height: 500 }, { minZoom: 0.5, maxZoom: 1 });
  assert.ok(custom.zoom < 0.85 && custom.zoom >= 0.5);
});
