/**
 * 发布编排工作台静态配置与列定义。
 */

import type { YTableColumn } from '@yss-ui/components/lite';
import type { PromotionSyncMode } from '@/api/deployPipeline';

/** 常用环境阶段快捷预设名称 */
export const PRESET_ENV_LABELS = ['SIT', 'UAT', 'PRE', 'PROD'];

/** 同步模式下拉选项 */
export const SYNC_MODE_OPTIONS: Array<{ label: string; value: PromotionSyncMode; desc: string }> = [
  {
    label: '复用同份产物直推（推荐）',
    value: 'artifactSync',
    desc: '直接打包上游线上纯净产物同步到下游，秒级完成且产物 100% 一致',
  },
  {
    label: '同 Commit 重新构建',
    value: 'rebuildCommit',
    desc: '锁定上游当前线上 Commit SHA，使用下游构建命令重新编译发布',
  },
];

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
      width: 136,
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
