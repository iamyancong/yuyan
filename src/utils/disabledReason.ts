/**
 * 禁用按钮的原因文案与优先级（纯函数）。
 *
 * 同一个按钮可能同时命中多个禁用条件，tooltip 只展示「最先需要解决」的那个：
 * 无权限 > 中心服务不可用 > 未选择对象 > 其它业务原因。
 * 这样 viewer 不会被提示「先勾选应用」（勾了也没用），中心不可用时也不会被误导成缺少勾选。
 */

export { NO_PERMISSION_REASON } from './rolePermission.ts';

export const DISABLED_REASONS = {
  noSelection: '请先勾选要同步的应用',
  centralUnavailable: '中心服务暂不可用或上次操作结果待确认，恢复后可继续',
  targetRunning: '该部署目标正在执行任务，请等待完成后再操作',
  formBusy: '另一个部署目标正在保存，请稍后再试',
} as const;

export interface DisabledCandidate {
  /** 该条件是否成立（成立即禁用） */
  when: boolean;
  /** 成立时展示的原因 */
  reason: string;
}

/**
 * 按传入顺序（即优先级）返回第一个成立条件的原因；都不成立返回空串（按钮可用）。
 */
export function firstDisabledReason(candidates: DisabledCandidate[]): string {
  for (const candidate of candidates) {
    if (candidate.when) return candidate.reason;
  }
  return '';
}
