/**
 * 发布编排画布「整理布局」分层布局算法（纯函数，无 Vue / xyflow 依赖，供 node --test 直接单测）。
 *
 * 设计要点：
 * 1. 分层：按连线做最长路径分层（Kahn 拓扑序），天然支持线性链、多阶段、分叉/汇合；遇到环时按原 X 坐标兜底，不会死循环。
 * 2. 水平间距：每一列间距 = max(最小连线长度, 进入该列的最宽连线标签 + 两侧留白)，
 *    留白已包含端口圆点与箭头长度，保证标签两侧都能看到连线与箭头，不再出现标签压住箭头。
 * 3. 垂直：同列多个节点按重心（父节点平均序号）排序后围绕同一中心线对称排布；
 *    节点高度不一时按中心线对齐，保证左右端口（位于节点垂直中点）连线水平。
 * 4. 未连线的草稿节点整齐排在主图下方一行。
 * 5. 所有坐标吸附到 12px 网格（与画布 snapToGrid 一致），避免整理后再拖动产生跳动。
 */

export interface AutoLayoutNode {
  id: string;
  position: { x: number; y: number };
}

export interface AutoLayoutEdge {
  id: string;
  source: string;
  target: string;
}

export interface AutoLayoutSize {
  width: number;
  height: number;
}

export interface AutoLayoutOptions {
  /** 实测节点尺寸（DOM 测量，未提供时用默认卡片尺寸） */
  nodeSizes?: Record<string, AutoLayoutSize | undefined>;
  /** 实测/估算的连线标签宽度（按 edge.id） */
  labelWidths?: Record<string, number | undefined>;
}

export const AUTO_LAYOUT = {
  /** 默认节点卡片宽度（与 .c4d-stage-node 一致） */
  NODE_WIDTH: 236,
  /** 默认节点卡片高度（运维态典型高度） */
  NODE_HEIGHT: 156,
  /** 首列 X 起点 */
  START_X: 60,
  /** 主链中心线 Y（节点按中心对齐到该线） */
  CENTER_Y: 192,
  /** 两节点间最短连线长度（无标签或标签很窄时） */
  MIN_EDGE_GAP: 168,
  /** 标签单侧留白：端口圆点 8 + 箭头 10 + 可见连线 ≥ 30 */
  LABEL_CLEARANCE: 48,
  /** 同列多节点之间的垂直间距 */
  ROW_GAP: 56,
  /** 草稿节点行与主图之间的垂直间距 */
  ORPHAN_ROW_GAP: 80,
  /** 草稿节点之间的水平间距 */
  ORPHAN_GAP: 48,
  /** 网格吸附步长（与画布 snapGrid 一致） */
  GRID: 12,
  /** 未测量到标签时的兜底标签宽度 */
  FALLBACK_LABEL_WIDTH: 120,
} as const;

/** 吸附到网格 */
export function snapToGrid(value: number, grid: number = AUTO_LAYOUT.GRID): number {
  return Math.round(value / grid) * grid;
}

/**
 * 粗略估算一段 10~11px 中文 UI 文本的渲染宽度（CJK 约 1 em，ASCII 约 0.58 em）。
 * @param text 文本
 * @param fontSize 字号
 */
export function estimateTextWidth(text: string, fontSize = 10.5): number {
  let width = 0;
  for (const ch of String(text || '')) {
    width += /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? fontSize : fontSize * 0.58;
  }
  return Math.ceil(width);
}

export interface EdgeLabelEstimateInput {
  syncMode?: string;
  autoSync?: boolean;
  hasAutoSyncLastRun?: boolean;
  pendingCount?: number;
  ambiguousCount?: number;
  isAligned?: boolean;
  editable?: boolean;
  canQuickSync?: boolean;
}

/**
 * 估算连线胶囊标签宽度（DOM 尚未渲染或无法测量时兜底，与 .c4d-edge-pill 的内边距/字号一致）。
 */
export function estimateEdgeLabelWidth(input: EdgeLabelEstimateInput): number {
  const PILL_PADDING_X = 9 * 2 + 2; // 左右内边距 + 边框
  const GAP = 5;
  const ICON = 11;
  let width = PILL_PADDING_X + ICON + GAP;
  width += estimateTextWidth(input.syncMode === 'rebuildCommit' ? '同 Commit 重建' : '复用产物直推');
  if (input.editable) {
    width += GAP + 2 * 18 + 42 + 8; // 切换模式 + 自动同步开关 + 断开连线
    return width;
  }
  const metricPadding = 12;
  if (input.autoSync) {
    width += GAP + metricPadding + 12 + estimateTextWidth('自动', 10);
  }
  if (input.hasAutoSyncLastRun) {
    width += GAP + metricPadding + 8 + estimateTextWidth('需人工确认', 10);
  }
  if ((input.pendingCount || 0) > 0) {
    width += GAP + metricPadding + estimateTextWidth(`${input.pendingCount} 待同步`, 10);
    if (input.canQuickSync) width += GAP + 16 + estimateTextWidth('同步', 10);
  } else if ((input.ambiguousCount || 0) > 0) {
    width += GAP + metricPadding + 13 + estimateTextWidth(`${input.ambiguousCount} 待绑定`, 10);
  } else if (input.isAligned) {
    width += GAP + metricPadding + 13 + estimateTextWidth('已对齐', 10);
  }
  return width;
}

/**
 * 最长路径分层。
 * @returns 每个已连线节点的层号（从 0 开始）
 */
export function assignLayers(
  nodes: AutoLayoutNode[],
  edges: AutoLayoutEdge[]
): Map<string, number> {
  const ids = new Set(nodes.map((n) => n.id));
  const validEdges = edges.filter((e) => ids.has(e.source) && ids.has(e.target) && e.source !== e.target);
  const connected = new Set<string>();
  const outs = new Map<string, string[]>();
  const indeg = new Map<string, number>();
  for (const e of validEdges) {
    connected.add(e.source);
    connected.add(e.target);
    if (!outs.has(e.source)) outs.set(e.source, []);
    outs.get(e.source)!.push(e.target);
    indeg.set(e.target, (indeg.get(e.target) || 0) + 1);
  }
  const posX = new Map(nodes.map((n) => [n.id, n.position.x]));
  const byX = (a: string, b: string) => (posX.get(a) || 0) - (posX.get(b) || 0);

  const layer = new Map<string, number>();
  const remaining = new Map<string, number>();
  connected.forEach((id) => remaining.set(id, indeg.get(id) || 0));
  let queue = [...connected].filter((id) => (remaining.get(id) || 0) === 0).sort(byX);
  queue.forEach((id) => layer.set(id, 0));

  const processed = new Set<string>();
  while (processed.size < connected.size) {
    if (!queue.length) {
      // 存在环：取剩余节点中 X 最小者强行作为下一层起点
      const leftovers = [...connected].filter((id) => !processed.has(id)).sort(byX);
      const head = leftovers[0];
      const predLayers = validEdges
        .filter((e) => e.target === head && layer.has(e.source))
        .map((e) => layer.get(e.source)! + 1);
      layer.set(head, Math.max(0, ...predLayers));
      queue = [head];
    }
    const next: string[] = [];
    for (const id of queue) {
      if (processed.has(id)) continue;
      processed.add(id);
      for (const to of outs.get(id) || []) {
        if (processed.has(to)) continue;
        layer.set(to, Math.max(layer.get(to) ?? 0, (layer.get(id) ?? 0) + 1));
        remaining.set(to, (remaining.get(to) || 0) - 1);
        if ((remaining.get(to) || 0) <= 0) next.push(to);
      }
    }
    queue = next.sort(byX);
  }
  return layer;
}

/**
 * 计算整理后的节点坐标（左上角）。
 * @param nodes 当前节点
 * @param edges 当前连线
 * @param options 实测尺寸与标签宽度
 * @returns nodeId → 新坐标
 */
export function computeLayeredLayout(
  nodes: AutoLayoutNode[],
  edges: AutoLayoutEdge[],
  options: AutoLayoutOptions = {}
): Map<string, { x: number; y: number }> {
  const sizeOf = (id: string): AutoLayoutSize => {
    const s = options.nodeSizes?.[id];
    return {
      width: s && s.width > 0 ? s.width : AUTO_LAYOUT.NODE_WIDTH,
      height: s && s.height > 0 ? s.height : AUTO_LAYOUT.NODE_HEIGHT,
    };
  };
  const layers = assignLayers(nodes, edges);
  const ids = new Set(nodes.map((n) => n.id));
  const validEdges = edges.filter((e) => ids.has(e.source) && ids.has(e.target) && e.source !== e.target);
  const result = new Map<string, { x: number; y: number }>();

  // 1. 按层分组，层内初始顺序按原 Y、X
  const layerCount = layers.size ? Math.max(...layers.values()) + 1 : 0;
  const columns: string[][] = Array.from({ length: layerCount }, () => []);
  const original = new Map(nodes.map((n) => [n.id, n.position]));
  layers.forEach((l, id) => columns[l].push(id));
  columns.forEach((col) =>
    col.sort((a, b) => (original.get(a)!.y - original.get(b)!.y) || (original.get(a)!.x - original.get(b)!.x))
  );

  // 2. 重心排序（自左向右两轮），减少交叉
  for (let pass = 0; pass < 2; pass += 1) {
    for (let l = 1; l < layerCount; l += 1) {
      const prevIndex = new Map(columns[l - 1].map((id, idx) => [id, idx]));
      const bary = new Map<string, number>();
      columns[l].forEach((id, idx) => {
        const parents = validEdges.filter((e) => e.target === id && prevIndex.has(e.source)).map((e) => prevIndex.get(e.source)!);
        bary.set(id, parents.length ? parents.reduce((s, v) => s + v, 0) / parents.length : idx);
      });
      columns[l].sort((a, b) => bary.get(a)! - bary.get(b)!);
    }
  }

  // 3. 列 X：上一列最宽节点 + 进入本列的最宽标签所需间距
  let cursorX = AUTO_LAYOUT.START_X;
  let maxBottom = Number.NEGATIVE_INFINITY;
  for (let l = 0; l < layerCount; l += 1) {
    if (l > 0) {
      const prevWidth = Math.max(...columns[l - 1].map((id) => sizeOf(id).width));
      const entering = validEdges.filter((e) => layers.get(e.target) === l && layers.get(e.source) === l - 1);
      const widestLabel = Math.max(
        0,
        ...entering.map((e) => options.labelWidths?.[e.id] ?? AUTO_LAYOUT.FALLBACK_LABEL_WIDTH)
      );
      const gap = Math.max(AUTO_LAYOUT.MIN_EDGE_GAP, widestLabel + AUTO_LAYOUT.LABEL_CLEARANCE * 2);
      cursorX += prevWidth + gap;
    }
    // 4. 列内围绕中心线对称排布
    const heights = columns[l].map((id) => sizeOf(id).height);
    const total = heights.reduce((s, h) => s + h, 0) + AUTO_LAYOUT.ROW_GAP * Math.max(0, heights.length - 1);
    let cursorY = AUTO_LAYOUT.CENTER_Y - total / 2;
    columns[l].forEach((id, idx) => {
      const h = heights[idx];
      const y = heights.length === 1 ? AUTO_LAYOUT.CENTER_Y - h / 2 : cursorY;
      result.set(id, { x: snapToGrid(cursorX), y: snapToGrid(y) });
      maxBottom = Math.max(maxBottom, y + h);
      cursorY += h + AUTO_LAYOUT.ROW_GAP;
    });
  }

  // 5. 草稿（未连线）节点排在主图下方一行
  const orphans = nodes.filter((n) => !layers.has(n.id)).sort((a, b) => a.position.x - b.position.x);
  const orphanY = layerCount > 0 ? maxBottom + AUTO_LAYOUT.ORPHAN_ROW_GAP : AUTO_LAYOUT.CENTER_Y - AUTO_LAYOUT.NODE_HEIGHT / 2;
  let orphanX = AUTO_LAYOUT.START_X;
  for (const n of orphans) {
    result.set(n.id, { x: snapToGrid(orphanX), y: snapToGrid(orphanY) });
    orphanX += sizeOf(n.id).width + AUTO_LAYOUT.ORPHAN_GAP;
  }
  return result;
}

/** 缓动：easeInOutCubic */
export function easeInOutCubic(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
}

/**
 * 两组坐标之间按进度插值（用于整理布局平滑过渡动画）。
 * @param from 起点坐标
 * @param to 终点坐标
 * @param t 线性进度 0~1（内部自动缓动）
 */
export function interpolatePositions(
  from: Map<string, { x: number; y: number }>,
  to: Map<string, { x: number; y: number }>,
  t: number
): Map<string, { x: number; y: number }> {
  const k = easeInOutCubic(t);
  const out = new Map<string, { x: number; y: number }>();
  to.forEach((target, id) => {
    const start = from.get(id) || target;
    out.set(id, { x: start.x + (target.x - start.x) * k, y: start.y + (target.y - start.y) * k });
  });
  return out;
}

/**
 * 画布居中（fitView）参数。
 * - 数值型 padding 在 @xyflow/system 1.x 里按「像素」解析并向下取整（0.22 → 0px），所以这里一律用像素。
 * - 可读性优先：缩放下限 0.85，节点少时最大放到 1，不为了留白缩小；只有节点总宽超出画布时才缩小，且不低于下限。
 * - 留白偏小：顶部预留右上角「属性」按钮，底部预留悬浮工具栏。
 */
export const PIPELINE_FIT_VIEW_OPTIONS = {
  padding: { top: 44, right: 32, bottom: 76, left: 32 },
  minZoom: 0.85,
  maxZoom: 1,
} as const;

export interface FitViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FitViewPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface FitViewport {
  x: number;
  y: number;
  zoom: number;
}

/**
 * 计算「可读优先」的画布视口。
 * 1. 缩放 = clamp(能完整容纳的缩放, minZoom, maxZoom)：节点少时放大到 maxZoom 并居中，不为留白缩小。
 * 2. 内容在某个方向超出可用区域时（已触底 minZoom）该方向左/上对齐，超出部分由用户平移；否则居中。
 * @param bounds 所有节点的外包围盒（画布坐标）
 * @param size 画布容器像素尺寸
 */
export function computeFitViewport(
  bounds: FitViewBounds,
  size: { width: number; height: number },
  options: { padding?: FitViewPadding; minZoom?: number; maxZoom?: number } = {}
): FitViewport {
  const padding = options.padding || PIPELINE_FIT_VIEW_OPTIONS.padding;
  const minZoom = options.minZoom ?? PIPELINE_FIT_VIEW_OPTIONS.minZoom;
  const maxZoom = options.maxZoom ?? PIPELINE_FIT_VIEW_OPTIONS.maxZoom;
  const availWidth = Math.max(1, size.width - padding.left - padding.right);
  const availHeight = Math.max(1, size.height - padding.top - padding.bottom);
  const boundsWidth = Math.max(1, bounds.width);
  const boundsHeight = Math.max(1, bounds.height);
  const fitZoom = Math.min(availWidth / boundsWidth, availHeight / boundsHeight);
  const zoom = Math.min(maxZoom, Math.max(minZoom, fitZoom));
  const contentWidth = boundsWidth * zoom;
  const contentHeight = boundsHeight * zoom;
  const offsetX = contentWidth <= availWidth ? (availWidth - contentWidth) / 2 : 0;
  const offsetY = contentHeight <= availHeight ? (availHeight - contentHeight) / 2 : 0;
  return {
    x: Math.round(padding.left + offsetX - bounds.x * zoom),
    y: Math.round(padding.top + offsetY - bounds.y * zoom),
    zoom,
  };
}
