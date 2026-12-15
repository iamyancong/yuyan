import type { YTableColumn } from '@yss-ui/components/lite';

/**
 * 构建版本对齐矩阵表格列配置。
 * @param fromEnvLabel 上游环境名（如 SIT）
 * @param toEnvLabel 下游环境名（如 UAT）
 * @returns YTable 列定义
 */
export function buildPipelineMatrixColumns(fromEnvLabel = 'SIT', toEnvLabel = 'UAT'): YTableColumn[] {
  return [
    {
      type: 'checkbox',
      width: 48,
      fixed: 'left',
    },
    {
      field: 'app',
      title: '应用 / 相对路径',
      minWidth: 200,
      slots: { default: 'app' },
    },
    {
      field: 'sourceVersion',
      title: `${fromEnvLabel} 当前线上版本`,
      minWidth: 168,
      slots: { default: 'sourceVersion' },
    },
    {
      field: 'downstreamVersion',
      title: `${toEnvLabel} 当前线上版本`,
      minWidth: 168,
      slots: { default: 'downstreamVersion' },
    },
    {
      field: 'syncMode',
      title: '同步方式',
      width: 236,
      showOverflow: false,
      slots: { default: 'syncMode' },
    },
    {
      field: 'diffStatus',
      title: '对齐状态',
      width: 135,
      slots: { default: 'diffStatus' },
    },
  ];
}
