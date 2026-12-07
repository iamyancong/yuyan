/**
 * 表格行操作列的「主操作 / 图标按钮 / 更多菜单」分区策略（纯函数，便于单测）。
 *
 * 目标：同一行只保留 1 个主操作（紫色小按钮）+ 至多 N 个图标按钮 + 1 个「更多」，
 * 危险操作（删除）永远沉到「更多」菜单末尾，并带二次确认；操作列因此可以收窄。
 */

/** 操作按钮在行内的展示形态 */
export type RowActionVariant = 'primary' | 'icon' | 'link' | 'menu';

/** 行操作按钮配置：与 YTable 的 ActionButtonConfig 字段保持一致，额外携带展示信息 */
export interface RowActionButton {
  key: string;
  text: string;
  /** 展示形态：primary 主操作 / icon 图标按钮（tooltip 展示文案）/ link 文字链接 / menu 收进更多 */
  variant?: RowActionVariant;
  /** 图标组件（icon 与 menu 形态使用） */
  icon?: unknown;
  /** 危险操作：红色并固定排在更多菜单末尾 */
  danger?: boolean;
  hideFn?: (scope: any) => boolean;
  disabledFn?: (scope: any) => boolean;
  /**
   * 禁用原因（返回非空串即禁用，并作为 tooltip 展示）。
   * 与 disabledFn 并存时任一成立都禁用；原因优先取这里的文案。
   */
  disabledReasonFn?: (scope: any) => string;
  isConfirm?: boolean;
  confirmProps?: {
    title?: string;
    content?: string;
    okText?: string;
    cancelText?: string;
    needLoading?: boolean;
  };
  clickFn?: (scope: any, btn: any, helpers: { close: () => void; hideLoading: () => void }) => void | Promise<void>;
}

export interface RowActionLayout<T extends RowActionButton = RowActionButton> {
  primary: T | null;
  icons: T[];
  /** 文字链接（发布编排矩阵行操作） */
  links: T[];
  menu: T[];
}

/**
 * 计算行内分区。
 * - 隐藏的按钮（hideFn）直接剔除；
 * - 第一个 primary 作为主操作，其余 primary 降级进更多菜单；
 * - icon 按钮最多展示 maxIcons 个、link 按钮最多展示 maxLinks 个，溢出的进更多菜单（保持原顺序）；
 * - 更多菜单里 danger 按钮排在最后。
 */
export function resolveRowActionLayout<T extends RowActionButton>(
  buttons: T[],
  scope: unknown,
  options: { maxIcons?: number; maxLinks?: number } = {}
): RowActionLayout<T> {
  const maxIcons = Math.max(0, options.maxIcons ?? 2);
  const maxLinks = Math.max(0, options.maxLinks ?? 2);
  const visible = buttons.filter((btn) => !btn.hideFn?.(scope));
  let primary: T | null = null;
  const icons: T[] = [];
  const links: T[] = [];
  const menu: T[] = [];
  for (const btn of visible) {
    const variant = btn.variant || 'menu';
    if (variant === 'primary' && !primary) {
      primary = btn;
    } else if (variant === 'icon' && icons.length < maxIcons && !btn.danger) {
      icons.push(btn);
    } else if (variant === 'link' && links.length < maxLinks && !btn.danger) {
      links.push(btn);
    } else {
      menu.push(btn);
    }
  }
  const ordered = [...menu.filter((btn) => !btn.danger), ...menu.filter((btn) => btn.danger)];
  return { primary, icons, links, menu: ordered };
}

/**
 * 提取当前行的稳定标识，用于将按钮 loading 状态严格绑定到触发它的那一行，
 * 避免表格虚拟滚动或复用节点时把某行的 loading 串到其它行。
 * @param scope 行上下文（与 YTable 一致：`{ row }`）
 * @returns 行唯一标识（优先 `id` / `key`，退化为行对象引用）
 */
export function resolveRowActionToken(scope: { row?: any } | null | undefined): unknown {
  const row = scope?.row;
  if (row && typeof row === 'object') {
    const record = row as { id?: string | number | null; key?: string | number | null };
    if (record.id !== undefined && record.id !== null && record.id !== '') return record.id;
    if (record.key !== undefined && record.key !== null && record.key !== '') return record.key;
    return row;
  }
  return row ?? '__row__';
}

/**
 * 判断指定操作在当前行是否处于执行中（busy）。
 * 必须先读取 `busyRowByKey[key]` 再用 `in` 判存在，避免 `Object.prototype.hasOwnProperty`
 * 绕过 Vue `shallowReactive` 的 `get`/`has` 代理追踪并在初始空对象时短路，导致 loading 不更新。
 * @param busyRowByKey 按按钮 key 记录执行中行标识的映射
 * @param key 按钮 key
 * @param rowToken 当前行标识
 * @returns 是否处于执行中
 */
export function isRowActionBusy(
  busyRowByKey: Record<string, unknown>,
  key: string,
  rowToken: unknown
): boolean {
  const busyToken = busyRowByKey[key];
  return key in busyRowByKey && busyToken === rowToken;
}
