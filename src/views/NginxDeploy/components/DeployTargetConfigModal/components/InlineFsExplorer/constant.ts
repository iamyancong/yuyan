/**
 * 行内文件选择器静态配置与类型定义
 */

import type { YTableColumn } from '@yss-ui/components/lite';
import type { DeployServer, RemoteFsEntry } from '@/api/deploy';

/** 目录条目扩展类型（注入占用信息） */
export interface SelectFsEntry extends RemoteFsEntry {
  occupiedBy?: string;
}

/** 路径片段 */
export interface SelectBreadcrumbSegment {
  name: string;
  path: string;
  isLast: boolean;
  disabled?: boolean;
  disabledReason?: string;
}

/**
 * 格式化文件最后修改时间戳。
 * @param mtime 毫秒时间戳
 * @returns 紧凑日期时间文本
 */
function formatMtime(mtime: number | null): string {
  if (!mtime) return '-';
  const date = new Date(mtime);
  if (Number.isNaN(date.getTime())) return '-';
  const pad = (n: number) => String(n).padStart(2, '0');
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  return `${month}-${day} ${hours}:${minutes}`;
}

/** 行内文件选择器组件属性 */
export interface InlineFsExplorerProps {
  server?: DeployServer | null;
  modelValue?: string;
  lockedRoot?: string;
  defaultPath?: string;
  scopeLabel?: string;
  occupiedMap?: Record<string, string>;
}

/** 行内目录表格列配置（撑满宽度展示） */
export const inlineFsColumns: YTableColumn[] = [
  {
    field: 'name',
    title: '目录名称',
    minWidth: 260,
    showOverflow: false,
    slots: { default: 'name' },
  },
  {
    field: 'status',
    title: '部署状态',
    width: 260,
    showOverflow: false,
    slots: { default: 'status' },
  },
  {
    field: 'mtime',
    title: '修改时间',
    width: 140,
    align: 'center',
    formatter: ({ cellValue }: { cellValue: unknown }) => formatMtime(cellValue as number | null),
  },
  {
    field: 'action',
    title: '操作',
    width: 80,
    align: 'center',
    fixed: 'right',
    slots: { default: 'action' },
  },
];
