import type { Directive } from 'vue';

/** 轻量单例提示支持的方向 */
export type FastTipPlacement = 'top' | 'topLeft' | 'bottom' | 'left' | 'right';

/** 轻量单例提示完整配置 */
export interface FastTipPayload {
  /** 主标题文案 */
  title: string;
  /** 可选副标题文案（弱化展示，如仓库路径） */
  subtitle?: string;
  /** 弹出方向，默认 top */
  placement?: FastTipPlacement;
  /** 最大宽度（px），默认 360 */
  maxWidth?: number;
  /** 是否保留换行符（white-space: pre-line） */
  preLine?: boolean;
}

/** 指令绑定值：支持纯文本或对象配置；空值自动禁用 */
export type FastTipBindingValue = string | FastTipPayload | null | undefined | false;

/** 锚点矩形（纯数值接口，便于脱离 DOM 单测） */
export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/** 浮层计算结果 */
export interface ComputedTipPosition {
  x: number;
  y: number;
  placement: FastTipPlacement;
}

const TIP_ATTR = 'data-fast-tip';
const SHOW_DELAY_MS = 100;
const VIEWPORT_PADDING = 8;
const ANCHOR_GAP = 8;
const DEFAULT_MAX_WIDTH = 360;

/**
 * 归一化提示指令值；空标题或假值返回 null（不激活提示）。
 * @param value 原始指令值
 * @returns 归一化后的配置或 null
 */
export function normalizeFastTipPayload(value: FastTipBindingValue): FastTipPayload | null {
  if (!value) return null;
  if (typeof value === 'string') {
    const title = value.trim();
    return title ? { title, placement: 'top', maxWidth: DEFAULT_MAX_WIDTH, preLine: false } : null;
  }
  const title = String(value.title ?? '').trim();
  const subtitle = String(value.subtitle ?? '').trim();
  if (!title && !subtitle) return null;
  return {
    title,
    subtitle: subtitle || undefined,
    placement: value.placement || 'top',
    maxWidth: value.maxWidth ?? DEFAULT_MAX_WIDTH,
    preLine: Boolean(value.preLine),
  };
}

/**
 * 计算浮层在视口内的安全定位坐标，越界时自动翻转方向并夹紧边距。
 * @param anchor 锚点矩形
 * @param tipSize 浮层宽高
 * @param viewport 视口宽高
 * @param preferred 期望方向
 * @returns 计算后的坐标与最终方向
 */
export function computeFastTipPosition(
  anchor: RectLike,
  tipSize: { width: number; height: number },
  viewport: { width: number; height: number },
  preferred: FastTipPlacement = 'top'
): ComputedTipPosition {
  let placement: FastTipPlacement = preferred;

  // 垂直/水平越界自动翻转
  if ((placement === 'top' || placement === 'topLeft') && anchor.top - tipSize.height - ANCHOR_GAP < VIEWPORT_PADDING) {
    if (anchor.bottom + tipSize.height + ANCHOR_GAP <= viewport.height - VIEWPORT_PADDING) {
      placement = 'bottom';
    }
  } else if (placement === 'bottom' && anchor.bottom + tipSize.height + ANCHOR_GAP > viewport.height - VIEWPORT_PADDING) {
    if (anchor.top - tipSize.height - ANCHOR_GAP >= VIEWPORT_PADDING) {
      placement = 'top';
    }
  } else if (placement === 'left' && anchor.left - tipSize.width - ANCHOR_GAP < VIEWPORT_PADDING) {
    if (anchor.right + tipSize.width + ANCHOR_GAP <= viewport.width - VIEWPORT_PADDING) {
      placement = 'right';
    }
  } else if (placement === 'right' && anchor.right + tipSize.width + ANCHOR_GAP > viewport.width - VIEWPORT_PADDING) {
    if (anchor.left - tipSize.width - ANCHOR_GAP >= VIEWPORT_PADDING) {
      placement = 'left';
    }
  }

  let x = 0;
  let y = 0;

  if (placement === 'top') {
    x = anchor.left + (anchor.width - tipSize.width) / 2;
    y = anchor.top - tipSize.height - ANCHOR_GAP;
  } else if (placement === 'topLeft') {
    x = anchor.left;
    y = anchor.top - tipSize.height - ANCHOR_GAP;
  } else if (placement === 'bottom') {
    x = anchor.left + (anchor.width - tipSize.width) / 2;
    y = anchor.bottom + ANCHOR_GAP;
  } else if (placement === 'left') {
    x = anchor.left - tipSize.width - ANCHOR_GAP;
    y = anchor.top + (anchor.height - tipSize.height) / 2;
  } else {
    x = anchor.right + ANCHOR_GAP;
    y = anchor.top + (anchor.height - tipSize.height) / 2;
  }

  const maxX = Math.max(VIEWPORT_PADDING, viewport.width - tipSize.width - VIEWPORT_PADDING);
  const maxY = Math.max(VIEWPORT_PADDING, viewport.height - tipSize.height - VIEWPORT_PADDING);

  return {
    x: Math.round(Math.min(Math.max(VIEWPORT_PADDING, x), maxX)),
    y: Math.round(Math.min(Math.max(VIEWPORT_PADDING, y), maxY)),
    placement,
  };
}

/** 全局元素 -> 提示数据映射，随元素回收自动释放 */
const payloadMap = new WeakMap<HTMLElement, FastTipPayload>();

let listenersInstalled = false;
let tooltipEl: HTMLDivElement | null = null;
let titleEl: HTMLDivElement | null = null;
let subtitleEl: HTMLDivElement | null = null;
let activeAnchor: HTMLElement | null = null;
let showTimer: ReturnType<typeof setTimeout> | null = null;
let isVisible = false;

/** 清理延迟显示定时器 */
const clearShowTimer = () => {
  if (showTimer !== null) {
    clearTimeout(showTimer);
    showTimer = null;
  }
};

/** 立即隐藏全局单例浮层（平时未打开时零开销） */
export const hideFastTooltip = () => {
  clearShowTimer();
  activeAnchor = null;
  if (!isVisible || !tooltipEl) return;
  isVisible = false;
  tooltipEl.classList.remove('is-visible');
};

/** 惰性创建全局唯一浮层 DOM */
const ensureTooltipElement = (): HTMLDivElement | null => {
  if (typeof document === 'undefined' || !document.body) return null;
  if (tooltipEl && tooltipEl.isConnected) return tooltipEl;

  const root = document.createElement('div');
  root.className = 'yuyan-fast-tooltip';
  root.setAttribute('role', 'tooltip');

  const inner = document.createElement('div');
  inner.className = 'yuyan-fast-tooltip__inner';

  const titleNode = document.createElement('div');
  titleNode.className = 'yuyan-fast-tooltip__title';

  const subtitleNode = document.createElement('div');
  subtitleNode.className = 'yuyan-fast-tooltip__subtitle';

  inner.appendChild(titleNode);
  inner.appendChild(subtitleNode);
  root.appendChild(inner);
  document.body.appendChild(root);

  tooltipEl = root;
  titleEl = titleNode;
  subtitleEl = subtitleNode;
  return root;
};

/** 渲染并定位浮层到目标锚点 */
const renderTooltipForAnchor = (anchor: HTMLElement) => {
  if (!anchor.isConnected) {
    hideFastTooltip();
    return;
  }
  const payload = payloadMap.get(anchor);
  if (!payload) {
    hideFastTooltip();
    return;
  }
  const root = ensureTooltipElement();
  if (!root || !titleEl || !subtitleEl) return;

  titleEl.textContent = payload.title;
  if (payload.subtitle) {
    subtitleEl.textContent = payload.subtitle;
    subtitleEl.style.display = 'block';
  } else {
    subtitleEl.textContent = '';
    subtitleEl.style.display = 'none';
  }

  root.style.maxWidth = `${payload.maxWidth ?? DEFAULT_MAX_WIDTH}px`;
  root.classList.toggle('is-pre-line', Boolean(payload.preLine));

  const anchorRect = anchor.getBoundingClientRect();
  if (anchorRect.width === 0 && anchorRect.height === 0) {
    hideFastTooltip();
    return;
  }

  // 测量浮层真实尺寸后一次性应用 transform 定位
  const tipRect = root.getBoundingClientRect();
  const pos = computeFastTipPosition(
    anchorRect,
    { width: tipRect.width, height: tipRect.height },
    { width: window.innerWidth, height: window.innerHeight },
    payload.placement
  );

  root.dataset.placement = pos.placement;
  root.style.transform = `translate3d(${pos.x}px, ${pos.y}px, 0)`;
  root.classList.add('is-visible');
  isVisible = true;
};

/** 查找触发事件元素对应的最近提示锚点 */
const resolveAnchor = (target: EventTarget | null): HTMLElement | null => {
  if (!(target instanceof Element)) return null;
  const el = target.closest(`[${TIP_ATTR}="1"]`);
  return el instanceof HTMLElement ? el : null;
};

/** 安排展示目标锚点的提示 */
const scheduleShow = (anchor: HTMLElement) => {
  if (activeAnchor === anchor && (isVisible || showTimer !== null)) return;
  clearShowTimer();
  activeAnchor = anchor;
  // 已处于打开状态切换相邻单元格时立即跟随，避免二次延迟感
  if (isVisible) {
    renderTooltipForAnchor(anchor);
    return;
  }
  showTimer = setTimeout(() => {
    showTimer = null;
    if (activeAnchor === anchor) {
      renderTooltipForAnchor(anchor);
    }
  }, SHOW_DELAY_MS);
};

/** 文档级只安装一次全局事件委托 */
const ensureDelegatedListeners = () => {
  if (listenersInstalled || typeof document === 'undefined') return;
  listenersInstalled = true;

  document.addEventListener(
    'pointerover',
    (event) => {
      const anchor = resolveAnchor(event.target);
      if (!anchor) {
        if (activeAnchor || isVisible) hideFastTooltip();
        return;
      }
      scheduleShow(anchor);
    },
    true
  );

  document.addEventListener(
    'pointerout',
    (event) => {
      if (!activeAnchor) return;
      const related = event.relatedTarget;
      if (related instanceof Node && activeAnchor.contains(related)) return;
      const nextAnchor = resolveAnchor(related);
      if (nextAnchor && nextAnchor !== activeAnchor) {
        scheduleShow(nextAnchor);
        return;
      }
      hideFastTooltip();
    },
    true
  );

  document.addEventListener(
    'focusin',
    (event) => {
      const anchor = resolveAnchor(event.target);
      if (anchor) scheduleShow(anchor);
    },
    true
  );

  document.addEventListener(
    'focusout',
    (event) => {
      if (!activeAnchor) return;
      const related = event.relatedTarget;
      if (related instanceof Node && activeAnchor.contains(related)) return;
      hideFastTooltip();
    },
    true
  );

  // 滚动时立即隐藏浮层；未打开时直接早退，零性能开销
  document.addEventListener(
    'scroll',
    () => {
      if (activeAnchor || isVisible) hideFastTooltip();
    },
    { capture: true, passive: true }
  );

  document.addEventListener(
    'pointerdown',
    () => {
      if (activeAnchor || isVisible) hideFastTooltip();
    },
    { capture: true, passive: true }
  );

  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && (activeAnchor || isVisible)) {
        hideFastTooltip();
      }
    },
    true
  );
};

/** 更新单个元素的提示绑定 */
const syncElementBinding = (el: HTMLElement, value: FastTipBindingValue) => {
  const payload = normalizeFastTipPayload(value);
  if (!payload) {
    payloadMap.delete(el);
    if (el.hasAttribute(TIP_ATTR)) {
      el.removeAttribute(TIP_ATTR);
    }
    if (activeAnchor === el) {
      hideFastTooltip();
    }
    return;
  }

  ensureDelegatedListeners();
  payloadMap.set(el, payload);
  if (el.getAttribute(TIP_ATTR) !== '1') {
    el.setAttribute(TIP_ATTR, '1');
  }
  if (activeAnchor === el && isVisible) {
    renderTooltipForAnchor(el);
  }
};

/**
 * 零开销全局单例悬浮提示指令（替代表格高频单元格内的常驻 <a-tooltip>）。
 * @description 0 子组件实例、0 额外包装 DOM、全文档共享单组事件委托与单个浮层节点。
 */
export const vFastTip: Directive<HTMLElement, FastTipBindingValue> = {
  mounted(el, binding) {
    syncElementBinding(el, binding.value);
  },
  updated(el, binding) {
    if (binding.value === binding.oldValue) return;
    syncElementBinding(el, binding.value);
  },
  beforeUnmount(el) {
    payloadMap.delete(el);
    if (activeAnchor === el) {
      hideFastTooltip();
    }
  },
};
