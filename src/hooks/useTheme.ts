import { computed, reactive, toRefs, watch } from 'vue';
import { theme as antdTheme } from 'ant-design-vue';
import { syncAppIcon } from './appIconSync';
import { ensureReadableOnDark } from '@/utils/themeContrast';

export type MenuTheme = 'light' | 'dark';

interface ThemeState {
  primaryColor: string;
  isDark: boolean;
  isCompact: boolean;
  borderRadius: number;
  spacing: number;
}

const STORAGE_KEY = 'yuyan-ops-theme';

function loadFromStorage(): ThemeState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { primaryColor: '#722ED1', isDark: false, isCompact: false, borderRadius: 6, spacing: 12 };
    const parsed = JSON.parse(raw) as Partial<ThemeState>;
    return {
      primaryColor: parsed.primaryColor || '#722ED1',
      isDark: typeof parsed.isDark === 'boolean' ? parsed.isDark : false,
      isCompact: typeof parsed.isCompact === 'boolean' ? parsed.isCompact : false,
      borderRadius: typeof parsed.borderRadius === 'number' ? parsed.borderRadius : 6,
      spacing: typeof parsed.spacing === 'number' ? parsed.spacing : 12,
    };
  } catch {
    return { primaryColor: '#722ED1', isDark: false, isCompact: false, borderRadius: 6, spacing: 12 };
  }
}

const themeState = reactive<ThemeState>(loadFromStorage());

/**
 * 将关键主题语义同步为全局 CSS 变量，供自定义样式使用
 * 这样可以避免暗色模式下出现白底/浅色边框的问题
 */
function syncCssVariables() {
  const root = document.documentElement;
  const isDark = themeState.isDark;
  const primaryColor = themeState.primaryColor;
  const spacing = themeState.spacing;

  // 设置当前主题属性，供样式通过 html[data-theme="dark"] 选择器消费
  root.setAttribute('data-theme', isDark ? 'dark' : 'light');
  root.setAttribute('data-prefers-color', isDark ? 'dark' : 'light');

  // Spacing 变量设置
  root.style.setProperty('--spacing-xs', `${Math.round(spacing * 0.5)}px`);
  root.style.setProperty('--spacing-sm', `${Math.round(spacing * 0.75)}px`);
  root.style.setProperty('--spacing-md', `${spacing}px`);
  root.style.setProperty('--spacing-lg', `${Math.round(spacing * 1.25)}px`);
  root.style.setProperty('--spacing-xl', `${Math.round(spacing * 1.5)}px`);

  // 玻璃拟态与暗色自适应变量设置
  root.style.setProperty('--glass-bg', isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(255, 255, 255, 0.4)');
  root.style.setProperty('--glass-bg-heavy', isDark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(255, 255, 255, 0.78)');
  root.style.setProperty('--glass-border', isDark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(255, 255, 255, 0.6)');
  root.style.setProperty('--glass-shadow', isDark ? '0 10px 30px rgba(0, 0, 0, 0.3)' : '0 10px 30px rgba(15, 23, 42, 0.06)');
  root.style.setProperty('--glass-inset-shadow', isDark ? 'inset 0 1px 0 rgba(255, 255, 255, 0.08)' : 'inset 0 1px 1px rgba(255, 255, 255, 0.8)');
  
  root.style.setProperty('--input-bg', isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(255, 255, 255, 0.8)');
  root.style.setProperty('--input-bg-hover', isDark ? 'rgba(255, 255, 255, 0.12)' : '#ffffff');
  root.style.setProperty('--loading-mask-bg', isDark ? 'rgba(20, 20, 20, 0.6)' : 'rgba(245, 247, 250, 0.56)');
  
  root.style.setProperty('--card-bg', isDark ? '#1f1f1f' : 'rgba(255, 255, 255, 0.96)');
  root.style.setProperty('--card-border', isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.07)');

  const heroGradientLight = 'radial-gradient(circle at 5% 5%, var(--primary-color-light), transparent 30%), radial-gradient(circle at 80% 10%, rgba(20, 184, 166, 0.1), transparent 30%), linear-gradient(135deg, #ffffff 0%, #f6f8ff 45%, #eff2ff 100%)';
  const heroGradientDark = 'radial-gradient(circle at 5% 5%, var(--primary-color-light), transparent 30%), radial-gradient(circle at 80% 10%, rgba(20, 184, 166, 0.05), transparent 30%), linear-gradient(135deg, #141414 0%, #1c1c1f 45%, #18181c 100%)';
  root.style.setProperty('--hero-gradient', isDark ? heroGradientDark : heroGradientLight);

  // 基础颜色
  const textColor = isDark ? '#e8e8e8' : 'rgba(0, 0, 0, 0.88)';
  // 次要/三级文字：亮色下旧值 .45 / .25 在白底仅 3.3:1 / 1.9:1，不满足 WCAG AA；
  // 调整为 .65 / .6（白底 ≈ 6.7:1 / 5.7:1，在 #f0f2f5 页面底上仍 ≥ 4.7:1）。占位符与 disabled 文字按规范可低于该值，仍走 antd 的 placeholder/disabled token。
  const textColorSecondary = isDark ? '#b0b0b0' : 'rgba(0, 0, 0, 0.65)';
  const textColorTertiary = isDark ? '#9a9a9a' : 'rgba(0, 0, 0, 0.6)';
  const bgColor = isDark ? '#141414' : '#f0f2f5';
  const bgColorContainer = isDark ? '#1f1f1f' : '#ffffff';
  const bgColorElevated = isDark ? '#262626' : '#fafafa';
  const borderColor = isDark ? '#424242' : '#d9d9d9';
  const borderColorSplit = isDark ? '#303030' : '#f0f0f0';
  const codeBg = isDark ? '#0b1220' : '#f6f8fa';

  // 主题色变体
  const primaryColorHover = isDark ? lightenColor(primaryColor, 10) : darkenColor(primaryColor, 5);
  const primaryColorActive = isDark ? lightenColor(primaryColor, 15) : darkenColor(primaryColor, 10);
  // 主题色文字/链接专用色：品牌紫（#722ED1）在暗色底上对比度仅 ~2.4:1，文字改用提亮后的同色相（≥5.6:1：留出余量，落在 10%~20% 品牌色着色底上仍 ≥4.5:1）；
  // 填充（按钮/徽标底色）仍使用 --primary-color，避免白字落在过亮底色上。
  const primaryTextColor = isDark ? ensureReadableOnDark(primaryColor, '#262626', 5.6) : primaryColor;
  const primaryTextColorHover = isDark ? lightenColor(primaryTextColor, 8) : primaryColorHover;
  const primaryColorLight = isDark ? addOpacity(primaryColor, 0.2) : addOpacity(primaryColor, 0.1);
  const primaryColorLighter = isDark ? addOpacity(primaryColor, 0.1) : addOpacity(primaryColor, 0.06);
  const vxePrimaryLighten = lightenColor(primaryColor, 15);
  const vxePrimaryDarken = darkenColor(primaryColor, 10);

  // 语义化颜色
  const successColor = isDark ? '#52c41a' : '#52c41a';
  const warningColor = isDark ? '#faad14' : '#faad14';
  const errorColor = isDark ? '#ff4d4f' : '#ff4d4f';
  const infoColor = primaryColor;

  // 设置CSS变量
  root.style.setProperty('--text-color', textColor);
  root.style.setProperty('--text-color-secondary', textColorSecondary);
  root.style.setProperty('--text-color-tertiary', textColorTertiary);
  // 项目里大量 `var(--ant-color-text-*, #8c8c8c)` 写法：antd-vue 未开 cssVar 时这些变量并不存在，实际一直走 #8c8c8c 等回退色（亮色 3.4:1）。
  // 这里显式提供，保证次要文字统一走同一套 token；quaternary 在项目里多用作文字/图标，同样对齐到三级文字色。
  root.style.setProperty('--ant-color-text-secondary', textColorSecondary);
  root.style.setProperty('--ant-color-text-tertiary', textColorTertiary);
  root.style.setProperty('--ant-color-text-quaternary', textColorTertiary);
  root.style.setProperty('--bg-color', bgColor);
  root.style.setProperty('--bg-color-container', bgColorContainer);
  root.style.setProperty('--bg-color-elevated', bgColorElevated);
  root.style.setProperty('--border-color', borderColor);
  root.style.setProperty('--border-color-split', borderColorSplit);
  root.style.setProperty('--code-bg', codeBg);

  // 主题色变体
  root.style.setProperty('--primary-color', primaryColor);
  root.style.setProperty('--primary-color-hover', primaryColorHover);
  root.style.setProperty('--primary-color-text', primaryTextColor);
  root.style.setProperty('--primary-color-text-hover', primaryTextColorHover);
  root.style.setProperty('--primary-color-active', primaryColorActive);
  root.style.setProperty('--primary-color-light', primaryColorLight);
  root.style.setProperty('--primary-color-lighter', primaryColorLighter);

  // 兼容 Ant Design 默认 CSS 变量，确保第三方组件和历史样式能读取到正确的主题色
  root.style.setProperty('--ant-primary-color', primaryColor);
  root.style.setProperty('--ant-primary-color-hover', primaryColorHover);
  root.style.setProperty('--ant-primary-color-active', primaryColorActive);

  // 兼容 YSS UI 组件库 (YButton) 所需的内置主色阶变量
  root.style.setProperty('--yss-color-primary-6', primaryColor);
  root.style.setProperty('--yss-color-primary-5', primaryColorHover);
  root.style.setProperty('--yss-color-primary-7', primaryColorActive);


  // vxe-table 会在 data-vxe-ui-theme 下声明默认蓝色变量，需要直接写入根节点内联变量覆盖。
  root.setAttribute('data-vxe-ui-theme', isDark ? 'dark' : 'light');
  root.style.setProperty('--vxe-primary-color', primaryColor);
  root.style.setProperty('--vxe-primary-lighten-color', vxePrimaryLighten);

  // vxe-table & vxe-ui-table 适配暗黑模式基础背景与文字色变量
  const vxeBg = isDark ? 'var(--bg-color-container)' : '#ffffff';
  const vxeHeaderBg = isDark ? 'var(--bg-color-elevated)' : '#f8f8f9';
  const vxeBorder = isDark ? 'var(--border-color-split)' : '#e8eaec';
  const vxeFont = isDark ? 'var(--text-color)' : '#2c3e50';
  const vxeMutedFont = isDark ? 'var(--text-color-secondary)' : '#606266';
  const vxeTingeColor = isDark ? 'var(--bg-color-container)' : '#f3f3f3';

  // vxe-ui layout & font variables (vxe-table 内部很多结构使用 --vxe-ui-layout-background-color 作为 body 的底色)
  root.style.setProperty('--vxe-ui-layout-background-color', vxeBg);
  root.style.setProperty('--vxe-ui-font-color', vxeFont);
  root.style.setProperty('--vxe-ui-font-tinge-color', vxeTingeColor);
  root.style.setProperty('--vxe-ui-font-lighten-color', vxeMutedFont);

  // vxe-table 旧版变量
  root.style.setProperty('--vxe-table-background-color', vxeBg);
  root.style.setProperty('--vxe-table-body-background-color', vxeBg);
  root.style.setProperty('--vxe-table-header-background-color', vxeHeaderBg);
  root.style.setProperty('--vxe-table-border-color', vxeBorder);
  root.style.setProperty('--vxe-table-font-color', vxeFont);
  root.style.setProperty('--vxe-table-header-font-color', vxeFont);
  root.style.setProperty('--vxe-table-row-hover-background-color', primaryColorLighter);

  // vxe-ui-table 新版变量
  root.style.setProperty('--vxe-ui-table-background-color', vxeBg);
  root.style.setProperty('--vxe-ui-table-body-background-color', vxeBg);
  root.style.setProperty('--vxe-ui-table-header-background-color', vxeHeaderBg);
  root.style.setProperty('--vxe-ui-table-border-color', vxeBorder);
  root.style.setProperty('--vxe-ui-table-font-color', vxeFont);
  root.style.setProperty('--vxe-ui-table-header-font-color', vxeFont);
  root.style.setProperty('--vxe-ui-table-row-hover-background-color', primaryColorLighter);
  root.style.setProperty('--vxe-ui-table-row-striped-background-color', isDark ? '#1D1D1D' : '#fafafa');

  root.style.setProperty('--vxe-ui-font-primary-color', primaryColor);
  root.style.setProperty('--vxe-ui-font-primary-hover-color', primaryColorLighter);
  root.style.setProperty('--vxe-ui-font-primary-tinge-color', primaryColorLighter);
  root.style.setProperty('--vxe-ui-font-primary-lighten-color', vxePrimaryLighten);
  root.style.setProperty('--vxe-ui-font-primary-darken-color', vxePrimaryDarken);
  root.style.setProperty('--vxe-ui-font-primary-disabled-color', addOpacity(primaryColor, 0.45));
  root.style.setProperty('--vxe-ui-loading-color', primaryColor);
  root.style.setProperty('--vxe-ui-loading-background-color', isDark ? 'rgba(20, 20, 20, 0.6)' : 'rgba(255, 255, 255, 0.5)');
  root.style.setProperty('--vxe-loading-background-color', isDark ? 'rgba(20, 20, 20, 0.6)' : 'rgba(255, 255, 255, 0.5)');
  root.style.setProperty('--vxe-ui-table-resizable-drag-line-color', primaryColor);
  root.style.setProperty('--vxe-ui-toolbar-custom-active-background-color', primaryColorLight);
  root.style.setProperty('--vxe-ui-table-column-hover-background-color', primaryColorLighter);
  root.style.setProperty('--vxe-ui-table-column-current-background-color', primaryColorLighter);
  root.style.setProperty('--vxe-ui-table-column-hover-current-background-color', primaryColorLight);
  root.style.setProperty('--vxe-ui-table-row-hover-background-color', primaryColorLighter);
  root.style.setProperty('--vxe-ui-table-row-current-background-color', primaryColorLighter);
  root.style.setProperty('--vxe-ui-table-row-hover-current-background-color', primaryColorLight);
  root.style.setProperty('--vxe-ui-table-drag-over-background-color', primaryColorLight);
  root.style.setProperty('--vxe-ui-table-cell-area-border-color', primaryColor);
  root.style.setProperty('--vxe-ui-table-cell-main-area-extension-background-color', primaryColor);
  root.style.setProperty('--vxe-ui-table-cell-area-background-color', primaryColorLight);
  root.style.setProperty('--vxe-ui-table-cell-area-status-background-color', primaryColorLighter);
  root.style.setProperty('--vxe-ui-table-checkbox-range-border-color', primaryColor);
  root.style.setProperty('--vxe-ui-table-checkbox-range-background-color', primaryColorLight);

  // 语义化颜色
  root.style.setProperty('--success-color', successColor);
  root.style.setProperty('--warning-color', warningColor);
  root.style.setProperty('--error-color', errorColor);
  root.style.setProperty('--info-color', infoColor);

  // 兼容 Ant Design 默认语义化颜色变量，确保第三方组件和历史样式能正常引用
  root.style.setProperty('--ant-success-color', successColor);
  root.style.setProperty('--ant-warning-color', warningColor);
  root.style.setProperty('--ant-error-color', errorColor);
  root.style.setProperty('--ant-info-color', infoColor);

  // 联动同步应用图标
  syncAppIcon(isDark);
}

// 颜色工具函数
const hexToRgb = (hex: string): { r: number; g: number; b: number } | null => {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return result
    ? {
        r: parseInt(result[1], 16),
        g: parseInt(result[2], 16),
        b: parseInt(result[3], 16),
      }
    : null;
};

const lightenColor = (hex: string, percent: number): string => {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;

  const { r, g, b } = rgb;
  const amount = Math.round(2.55 * percent);

  const newR = Math.min(255, r + amount);
  const newG = Math.min(255, g + amount);
  const newB = Math.min(255, b + amount);

  return `#${((1 << 24) + (newR << 16) + (newG << 8) + newB).toString(16).slice(1)}`;
};

const darkenColor = (hex: string, percent: number): string => {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;

  const { r, g, b } = rgb;
  const amount = Math.round(2.55 * percent);

  const newR = Math.max(0, r - amount);
  const newG = Math.max(0, g - amount);
  const newB = Math.max(0, b - amount);

  return `#${((1 << 24) + (newR << 16) + (newG << 8) + newB).toString(16).slice(1)}`;
};

const addOpacity = (hex: string, opacity: number): string => {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;

  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${opacity})`;
};

// 初始化一次 CSS 变量
syncCssVariables();

watch(
  () => ({ ...themeState }),
  (value) => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    } catch {}
    // 每次主题相关状态变更时，同步 CSS 变量
    syncCssVariables();
  },
  { deep: true }
);

const themeConfig = computed(() => {
  const algorithms: any[] = [];
  if (themeState.isDark && (antdTheme as any).darkAlgorithm) algorithms.push((antdTheme as any).darkAlgorithm);
  if (themeState.isCompact && (antdTheme as any).compactAlgorithm) algorithms.push((antdTheme as any).compactAlgorithm);
  const algorithm = algorithms.length > 0 ? algorithms : (antdTheme as any).defaultAlgorithm;
  return {
    token: {
      colorPrimary: themeState.primaryColor,
      borderRadius: themeState.borderRadius,
      // 亮色：antd 的三级/说明文字默认 .45（3.3:1），统一提到 .6；暗色文字沿用 darkAlgorithm 结果（已由全局规则校正），链接色 antd 默认是蓝（#1668dc，约 3.2:1），改为品牌紫的提亮色
      ...(themeState.isDark ? { colorLink: ensureReadableOnDark(themeState.primaryColor, '#262626', 5.6) } : { colorTextTertiary: 'rgba(0, 0, 0, 0.6)', colorTextDescription: 'rgba(0, 0, 0, 0.6)', colorLink: themeState.primaryColor }),
    },
    components: {
      Drawer: {
        paddingLG: 16,
      },
    },
    algorithm,
  };
});

function setPrimaryColor(color: string) {
  themeState.primaryColor = color;
}

function setDarkMode(next: boolean) {
  themeState.isDark = next;
}

function setCompact(next: boolean) {
  themeState.isCompact = next;
}

function setBorderRadius(next: number) {
  themeState.borderRadius = next;
}

function setSpacing(next: number) {
  themeState.spacing = next;
}

function resetTheme() {
  themeState.primaryColor = '#722ED1';
  themeState.isDark = false;
  themeState.isCompact = false;
  themeState.borderRadius = 6;
  themeState.spacing = 12;
}

export function useTheme() {
  const menuTheme = computed<MenuTheme>(() => themeState.isDark ? 'dark' : 'light');
  return {
    ...toRefs(themeState),
    menuTheme,
    themeConfig,
    setPrimaryColor,
    setDarkMode,
    setCompact,
    setBorderRadius,
    setSpacing,
    resetTheme,
  };
}
