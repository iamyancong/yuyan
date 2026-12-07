import { getCurrentInstance } from 'vue';
import type { App, Plugin } from 'vue';
import { VxeUI } from 'vxe-pc-ui';

const YSS_VXE_UI_INSTALLED_FLAG = '__yss_vxe_ui_installed__';

/**
 * 全站 VxeTable 滚动配置：
 * 1. mode: 'scroll' 关闭 vxe-table 默认的 { passive: false } wheel 事件劫持，
 *    避免 macOS WKWebView (Tauri App) 退化为同步主线程滚动并在同帧 cancelAnimationFrame 吞掉触控板位移；
 * 2. overscrollBehavior: 'contain' 作用于真实滚动层 .vxe-table--body-inner-wrapper，
 *    防止表格边缘滚动穿透或触发 macOS 横滑返回手势。
 */
export const YSS_VXE_TABLE_SCROLL_CONFIG = {
  virtualYConfig: {
    mode: 'scroll' as const,
  },
  scrollbarConfig: {
    overscrollBehavior: 'contain' as const,
  },
};

interface YssVxeApp extends App {
  [YSS_VXE_UI_INSTALLED_FLAG]?: boolean;
}

/**
 * 按需注册 YTable 依赖的 VxeUI 插件，并应用全站原生流畅滚动配置。
 * @returns 是否完成本次注册
 */
export const useYssVxeUI = () => {
  const instance = getCurrentInstance();
  const app = instance?.appContext.app as YssVxeApp | undefined;

  if (!app || app[YSS_VXE_UI_INSTALLED_FLAG]) {
    return false;
  }

  // 与 vxe-table 共享 @vxe-ui/core 单例并深度合并，确保全站所有 YTable 均生效
  VxeUI.setConfig({
    table: YSS_VXE_TABLE_SCROLL_CONFIG as any,
  });

  app.use(VxeUI as unknown as Plugin);
  app[YSS_VXE_UI_INSTALLED_FLAG] = true;
  return true;
};
