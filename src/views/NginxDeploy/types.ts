import type { DeployProgressSnapshot, DeployProjectSource, DeployTarget } from '@/api/deploy';

/** 当前项目上下文 */
export interface DeployProjectContext {
  projectId: number;
  projectName: string;
  projectDescription: string;
  projectPath: string;
  repositoryUrl: string;
  defaultBranch: string;
}

/** 部署目标项目表单快照 */
export interface DeployTargetProjectDraft {
  projectSource: DeployProjectSource;
  projectId: number;
  projectName: string;
  projectDescription: string;
  projectPath: string;
  repositoryUrl: string;
  defaultBranch: string;
}

/** 部署目标筛选表单 */
export interface TargetFilterForm {
  projectKeyword: string;
  branch?: string;
  serverId?: number;
  /** Nginx 实例筛选（#47） */
  nginxInstanceId?: number;
}

/** 部署中心 Tab Key */
export type NginxDeployTabKey = 'targets' | 'servers' | 'records';

/** Formily 底层核心表单实例最小接口 */
export interface FormilyCoreInstance {
  batch?: (callback: () => void) => void;
  clearErrors?: (pattern?: string) => void;
  setValues?: (values: Record<string, any>, strategy?: 'overwrite' | 'merge' | 'deepMerge' | 'shallowMerge') => void;
}

/** Formily 实例最小接口 */
export interface FormilyRef {
  form?: FormilyCoreInstance | { value?: FormilyCoreInstance };
  getValues: () => Record<string, any>;
  submit?: () => Promise<Record<string, any>>;
  setValues?: (values: Record<string, any>) => void;
  setFieldState?: (path: string, callback: (state: any) => void) => void;
}

/** 发布历史项目筛选项 */
export interface RecordProjectOption {
  label: unknown;
  title: string;
  description: string;
  searchKey: string;
  value: string;
  targetId?: number;
  serverId?: number;
  serverName?: string;
  serverHost?: string;
  projectId: number;
  projectName: string;
  projectPath: string;
}

/** 发布历史服务器筛选项 */
export interface RecordServerOption {
  label: unknown;
  title?: string;
  searchKey?: string;
  value: number;
}

/** 当前激活 Tab 刷新选项 */
export interface RefreshActiveTabOptions {
  /** 列表刷新专属取消信号，不关联发布任务。 */
  signal?: AbortSignal;
  /** 全局刷新入口需要等待最终结果并展示统一反馈。 */
  propagateError?: boolean;
  resetRecordsPage?: boolean;
  /** 强制展示 loading 并刷新，忽略 Tab 缓存 */
  force?: boolean;
  /** 静默刷新：不展示遮罩 loading，仅后台静默拉取最新数据并更新 */
  silent?: boolean;
  /** 发布历史刷新时是否重新拉取部署目标列表 */
  reloadRecordTargets?: boolean;
}

/** 部署任务进度模式 */
export type DeployProgressMode = Extract<
  DeployProgressSnapshot['action'],
  'deploy' | 'promoteSync' | 'promoteRebuild' | 'rollback' | 'undoRollback' | 'start' | 'stop' | 'restart'
>;

/** 部署目标筛选项来源 */
export type DeployTargetProjectInfo = Pick<DeployTarget, 'projectId' | 'projectPath'> | DeployProjectContext;

/**
 * 携带运行态快照的部署目标行。
 * @deprecated 运行态快照现已从 context.targetRuntimeSnapshots 单独响应式读取，表格行数据使用稳定的 DeployTarget，避免轮询重渲染
 */
export interface RuntimeAwareDeployTarget extends DeployTarget {
  /** 关联的实时运行态进度快照（可选/兼容历史） */
  runtimeSnapshot?: DeployProgressSnapshot;
}
