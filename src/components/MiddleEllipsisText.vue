<script lang="ts">
/** 默认字符宽度，用于首次测量前及无 Canvas 环境兜底 */
const DEFAULT_CHAR_WIDTH = 7.2;

/** 测量样本字符串 */
const CHAR_MEASURE_SAMPLE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** 全局共享：字体平均字符宽度缓存（真正跨所有单元格实例共享，避免 0 命中） */
const charWidthCache = new Map<string, number>();

/** 离屏 Canvas 2D 上下文，零 DOM 插入/删除与零强制回流 */
let measureCanvasCtx: CanvasRenderingContext2D | null | undefined;

/** 全局共享单例 ResizeObserver 回调表与 rAF 合帧队列 */
const observerCallbacks = new WeakMap<Element, (width: number) => void>();
const pendingWidths = new Map<Element, number>();
let sharedResizeObserver: ResizeObserver | null = null;
let flushFrame = 0;

/** 合并同一帧内所有单元格宽度更新，避免多次分散写入响应式状态 */
const flushPendingWidths = () => {
  flushFrame = 0;
  const entries = Array.from(pendingWidths.entries());
  pendingWidths.clear();
  for (const [el, width] of entries) {
    observerCallbacks.get(el)?.(width);
  }
};

/** 获取全局共享单例 ResizeObserver */
const getSharedResizeObserver = (): ResizeObserver | null => {
  if (typeof ResizeObserver === 'undefined') return null;
  if (!sharedResizeObserver) {
    sharedResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentRect.width;
        if (width > 0) {
          pendingWidths.set(entry.target, width);
        }
      }
      if (!flushFrame && pendingWidths.size > 0) {
        flushFrame = requestAnimationFrame(flushPendingWidths);
      }
    });
  }
  return sharedResizeObserver;
};

/** 注册元素宽度监听 */
const observeElementWidth = (el: Element, cb: (width: number) => void) => {
  observerCallbacks.set(el, cb);
  getSharedResizeObserver()?.observe(el);
};

/** 取消元素宽度监听 */
const unobserveElementWidth = (el: Element) => {
  observerCallbacks.delete(el);
  pendingWidths.delete(el);
  sharedResizeObserver?.unobserve(el);
};

/**
 * 零回流测量平均字符宽度（使用离屏 Canvas measureText + 模块级缓存）。
 * @param element 文本元素
 * @returns 平均字符宽度（px）
 */
const measureCharWidth = (element: HTMLElement): number => {
  if (typeof window === 'undefined') return DEFAULT_CHAR_WIDTH;
  const style = window.getComputedStyle(element);
  const fontSpec = `${style.fontWeight || '400'} ${style.fontSize || '12px'} ${style.fontFamily || 'monospace'}`;
  const cached = charWidthCache.get(fontSpec);
  if (cached !== undefined) return cached;

  if (measureCanvasCtx === undefined && typeof document !== 'undefined') {
    measureCanvasCtx = document.createElement('canvas').getContext('2d');
  }
  let width = DEFAULT_CHAR_WIDTH;
  if (measureCanvasCtx) {
    measureCanvasCtx.font = fontSpec;
    const measured = measureCanvasCtx.measureText(CHAR_MEASURE_SAMPLE).width;
    if (measured > 0) {
      width = measured / CHAR_MEASURE_SAMPLE.length;
    }
  }
  charWidthCache.set(fontSpec, width);
  return width;
};
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { vFastTip } from '@/utils/fastTooltip';

defineOptions({ name: 'MiddleEllipsisText' });

/** 省略标记 */
const ELLIPSIS = '...';

/** 需要给单元格右侧预留的像素余量 */
const CELL_SAFE_GAP = 8;

/** 保留完整尾段时，左侧最少展示字符数 */
const MIN_PREFIX_LENGTH = 8;

const props = withDefaults(
  defineProps<{
    text?: string;
    startLength?: number;
    endLength?: number;
    separator?: string;
    tailSegments?: number;
    placeholder?: string;
  }>(),
  {
    text: '',
    startLength: 18,
    endLength: 32,
    separator: '/',
    tailSegments: 1,
    placeholder: '-',
  }
);

const textRef = ref<HTMLElement | null>(null);
const containerWidth = ref(0);
const charWidth = ref(DEFAULT_CHAR_WIDTH);
let fontMeasured = false;

/** 获取可展示的原始文本 */
const rawText = computed(() => props.text?.trim() || props.placeholder);

/** 获取尾段文本 */
const getTailSegment = (value: string) => {
  if (!props.separator || value === props.placeholder || !value.includes(props.separator)) return '';
  const segments = value.split(props.separator).filter(Boolean);
  const tailCount = Math.max(1, props.tailSegments);
  if (segments.length <= tailCount) return '';
  return segments.slice(-tailCount).join(props.separator);
};

/** 获取可展示字符数 */
const visibleCharCount = computed(() => {
  const width = containerWidth.value || (props.startLength + props.endLength + ELLIPSIS.length) * charWidth.value;
  return Math.max(0, Math.floor((width - CELL_SAFE_GAP) / charWidth.value));
});

/** 构建中间省略文本 */
const buildMiddleText = (value: string, visibleCount: number) => {
  if (value.length <= visibleCount || visibleCount <= ELLIPSIS.length + 2) return value;

  const usableCount = Math.max(2, visibleCount - ELLIPSIS.length);
  const tail = getTailSegment(value);
  if (tail && tail.length + MIN_PREFIX_LENGTH <= usableCount) {
    const prefixCount = Math.max(MIN_PREFIX_LENGTH, usableCount - tail.length);
    return `${value.slice(0, prefixCount)}${ELLIPSIS}${tail}`;
  }

  const startCount = Math.max(1, Math.floor(usableCount / 2));
  const endCount = Math.max(1, usableCount - startCount);
  return `${value.slice(0, startCount)}${ELLIPSIS}${value.slice(-endCount)}`;
};

/** 最终展示文本 */
const displayText = computed(() => buildMiddleText(rawText.value, visibleCharCount.value));

/** 是否处于省略状态 */
const isEllipsized = computed(() => displayText.value !== rawText.value);

/** 按共享 ResizeObserver 回调宽度更新省略结果 */
const applyWidth = (width: number) => {
  const element = textRef.value;
  if (!element || width <= 0) return;
  if (!fontMeasured) {
    fontMeasured = true;
    const nextCharWidth = measureCharWidth(element);
    if (Math.abs(nextCharWidth - charWidth.value) >= 0.01) {
      charWidth.value = nextCharWidth;
    }
  }
  if (Math.abs(width - containerWidth.value) < 1) return;
  containerWidth.value = width;
};

onMounted(() => {
  if (!textRef.value) return;
  observeElementWidth(textRef.value, applyWidth);
});

onBeforeUnmount(() => {
  if (!textRef.value) return;
  unobserveElementWidth(textRef.value);
});
</script>

<template>
  <span
    ref="textRef"
    v-fast-tip="isEllipsized ? rawText : undefined"
    class="middle-ellipsis-text"
  >{{ displayText }}</span>
</template>

<style scoped lang="less">
.middle-ellipsis-text {
  display: inline-block;
  width: 100%;
  max-width: 100%;
  overflow: hidden;
  color: var(--text-color);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace;
  font-size: 12px;
  white-space: nowrap;
}
</style>
