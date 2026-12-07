/**
 * 发布编排前端权限策略（纯函数，无 Vue 依赖，供 node --test 直接单测）。
 * @description 与中央 v2 门禁 getRequiredRoles 对齐：
 * - viewer：只读，可查看画布/矩阵并打开预检，不能新建、编辑、删除或同步；
 * - operator：可新建/编辑编排、同步、调整与撤销覆盖规则，但不能删除整条编排；
 * - admin 与网页/本机会话（role 为空）：全部可用（本机服务无中央角色，由后端自行校验）。
 */

import { NO_PERMISSION_REASON } from '../../../utils/rolePermission.ts';

export interface PipelinePermissions {
  /** 是否只读账号 */
  readonly: boolean;
  /** 新建 / 一键生成 / 编辑画布 */
  canEdit: boolean;
  /** 单应用同步 / 批量同步 / 一键同步 / 重试失败项 */
  canPromote: boolean;
  /** 保存或撤销单条覆盖规则（路径/同步方式微调） */
  canEditOverride: boolean;
  /** 删除整条编排链路 */
  canDeletePipeline: boolean;
  /** 只读原因（按钮 tooltip / 抽屉提示统一文案） */
  readonlyReason: string;
  /** 删除整条编排被禁用的原因（统一为按钮 tooltip 文案「当前角色无权限」） */
  deleteReason: string;
}

export const PIPELINE_READONLY_REASON = '只读账号仅可查看编排与同步预检，不能新建、编辑、删除或同步';
/** 删除整条编排被禁用时的 tooltip 文案：与其它按钮统一，不再区分 viewer / operator */
export const PIPELINE_DELETE_ADMIN_REASON = NO_PERMISSION_REASON;

/**
 * 根据当前账号角色计算发布编排可用操作。
 * @param role 当前中央角色（viewer / operator / admin，网页或本机会话为空串）
 */
export function resolvePipelinePermissions(role: string | null | undefined): PipelinePermissions {
  const normalized = String(role || '').trim().toLowerCase();
  if (normalized === 'viewer') {
    return {
      readonly: true,
      canEdit: false,
      canPromote: false,
      canEditOverride: false,
      canDeletePipeline: false,
      readonlyReason: PIPELINE_READONLY_REASON,
      deleteReason: NO_PERMISSION_REASON,
    };
  }
  const isOperator = normalized === 'operator';
  return {
    readonly: false,
    canEdit: true,
    canPromote: true,
    canEditOverride: true,
    canDeletePipeline: !isOperator,
    readonlyReason: '',
    deleteReason: isOperator ? PIPELINE_DELETE_ADMIN_REASON : '',
  };
}
