/**
 * 部署目标配置表单常量与类型定义
 */

import type { DeployTargetPayload } from '@/api/deploy';
import type { FormilyRef } from '../../../../types';

/** 部署目标表单属性接口 */
export interface DeployTargetFormProps {
  /** 所属弹窗是否处于打开状态（弹窗保活关闭期间暂停目录推荐与内部请求） */
  open: boolean;
  loading: boolean;
  form: DeployTargetPayload;
  schema: Record<string, unknown>;
  targetId?: number | null;
}

/** 部署目标表单事件定义 */
export interface DeployTargetFormEmits {
  (e: 'update:form', value: Partial<DeployTargetPayload>): void;
  (e: 'formRefChange', value: FormilyRef | null): void;
}
