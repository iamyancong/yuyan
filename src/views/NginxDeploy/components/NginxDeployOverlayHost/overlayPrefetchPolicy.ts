/**
 * 部署中心弹层分阶段预加载与编辑弹窗静默预热策略（纯函数/轻量调度器，兼容 macOS WKWebView）。
 * @description
 * 背景：macOS Tauri WKWebView 不支持 window.requestIdleCallback，旧实现退化为 setTimeout(1200) 后
 * 8 路并发 import() 所有抽屉与弹窗，导致刷新后首次点击「编辑」时 chunk 尚未就绪且首次冷挂载
 * 45 字段 Formily（含 3 个 FormGrid 的 30 次全局 window.resize 强制回流）全部压在首次点击帧上。
 * 新策略：在首屏完成双帧绘制后分 3 个阶段错峰加载，并优先静默预热隐藏态编辑弹窗。
 */

/** 分阶段预加载延迟配置（毫秒） */
export const OVERLAY_PREFETCH_DELAYS = {
  /** 第一阶段（高频编辑弹窗）：首屏双帧绘制完成后 120ms 立即预加载并静默预热 */
  targetModalMs: 120,
  /** 弹窗壳与表单实例静默预热前的让帧间隔 */
  prewarmYieldMs: 80,
  /** 第二阶段（常用发布/进度/服务器弹层）：与编辑弹窗错峰 */
  commonOverlaysMs: 1400,
  /** 第三阶段（重型目录/Nginx 配置等抽屉）：最后低优先级加载，不抢占首开解析 */
  heavyDrawersMs: 2600,
} as const;

/** 调度器取消句柄 */
export interface CancelableSchedule {
  cancel: () => void;
}

/**
 * 在浏览器完成两次绘制帧后再延迟指定毫秒执行任务（Web 与 macOS WKWebView 行为完全一致，不依赖 requestIdleCallback）。
 * @param task 待执行回调
 * @param delayMs 双帧后的额外延迟（毫秒）
 * @returns 可取消句柄
 */
export function scheduleAfterFirstPaint(task: () => void, delayMs: number): CancelableSchedule {
  let cancelled = false;
  let raf1 = 0;
  let raf2 = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleTimeout = () => {
    if (cancelled) return;
    timer = setTimeout(() => {
      timer = null;
      if (!cancelled) task();
    }, Math.max(0, delayMs));
  };

  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    raf1 = window.requestAnimationFrame(() => {
      raf1 = 0;
      if (cancelled) return;
      raf2 = window.requestAnimationFrame(() => {
        raf2 = 0;
        scheduleTimeout();
      });
    });
  } else {
    scheduleTimeout();
  }

  return {
    cancel() {
      cancelled = true;
      if (raf1 && typeof window !== 'undefined') window.cancelAnimationFrame(raf1);
      if (raf2 && typeof window !== 'undefined') window.cancelAnimationFrame(raf2);
      if (timer !== null) clearTimeout(timer);
      raf1 = 0;
      raf2 = 0;
      timer = null;
    },
  };
}
