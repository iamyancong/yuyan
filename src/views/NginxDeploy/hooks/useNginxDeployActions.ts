import { computed, type Ref } from 'vue';
import type { YTableActionConfig } from '@yss-ui/components/lite';
import type { DeployProgressSnapshot, DeployRecord, DeployServer, DeployTarget } from '@/api/deploy';
import type { TargetPipelineBadge } from './pipelineMatrixPolicy';
import { useNginxDeployContext } from './useNginxDeployContext';
import { isTauri } from '@/utils/env';
import message from 'ant-design-vue/es/message';
import { resolveDeployActionReason } from './deployActionReasons';

/** 部署中心表格操作 Hook 参数 */
interface UseNginxDeployActionsParams {
  centralUnavailable?: Ref<boolean>;
  /** 当前中央角色（viewer / operator / admin；网页或本机会话为空串）；缺省取注入上下文 */
  userRole?: Ref<string>;
  targetFormLoading?: Ref<boolean>;
  activeTargetId?: Ref<number | null>;
  testServer?: (server: DeployServer) => Promise<void>;
  openRemoteFsBrowse?: (server: DeployServer) => void;
  openNginxRuntime?: (server: DeployServer) => Promise<void>;
  openEditServer?: (server: DeployServer) => Promise<void>;
  deleteServer?: (server: DeployServer) => Promise<void>;
  openPublishConfirm?: (target: DeployTarget) => Promise<void>;
  openOpenApi?: (target: DeployTarget) => Promise<void>;
  runServiceAction?: (target: DeployTarget, action: 'start' | 'stop' | 'restart') => Promise<void>;
  openServiceLogs?: (target: DeployTarget) => Promise<void>;
  openTargetProgress?: (target: DeployTarget) => Promise<void>;
  openNginxConfig?: (target: DeployTarget) => void;
  openEditTarget?: (target: DeployTarget) => Promise<void>;
  syncTargetSite?: (target: DeployTarget) => Promise<void>;
  deleteTarget?: (target: DeployTarget) => Promise<void>;
  getTargetRuntimeSnapshot?: (target: Pick<DeployTarget, 'id'>) => DeployProgressSnapshot | undefined;
  confirmedRuntimeTargetIds?: Readonly<Ref<ReadonlySet<number>>>;
  openRecordLogs?: (record: DeployRecord) => Promise<void>;
  openRollbackConfirm?: (record: DeployRecord, action: 'rollback' | 'undoRollback') => void;
  runRollback?: (record: DeployRecord) => Promise<void>;
  runUndoRollback?: (record: DeployRecord) => Promise<void>;
  getTargetPrimaryPipelineBadge?: (targetId?: number | null) => TargetPipelineBadge | null;
  openPromotionFromBadge?: (sourceTargetId: number, badge: TargetPipelineBadge) => Promise<void> | void;
}

/**
 * 生成部署中心三张表的操作列配置。
 * @description 支持零传参的依赖注入，解耦原本扁平化的数据传递网络。
 * @param params 可选操作回调依赖
 * @returns 服务器、目标和发布历史表格操作配置
 */
export function useNginxDeployActions(params?: UseNginxDeployActionsParams) {
  const fallbackContext = useNginxDeployContext;
  const getContext = () => {
    try {
      return fallbackContext();
    } catch {
      return null;
    }
  };
  const context = getContext();

  const testServer = params?.testServer;
  const openRemoteFsBrowse = params?.openRemoteFsBrowse;
  const openNginxRuntime = params?.openNginxRuntime;
  const openEditServer = params?.openEditServer;
  const deleteServer = params?.deleteServer;

  const openPublishConfirm = params?.openPublishConfirm;
  const openOpenApi = params?.openOpenApi;
  const getTargetPrimaryPipelineBadge = params?.getTargetPrimaryPipelineBadge;
  const openPromotionFromBadge = params?.openPromotionFromBadge;
  const runServiceAction = params?.runServiceAction;
  const openServiceLogs = params?.openServiceLogs;
  const openTargetProgress = params?.openTargetProgress;
  const openNginxConfig = params?.openNginxConfig;
  const openEditTarget = params?.openEditTarget;
  const syncTargetSite = params?.syncTargetSite;
  const deleteTarget = params?.deleteTarget;
  const openRecordLogs = params?.openRecordLogs;
  const openRollbackConfirm = params?.openRollbackConfirm;
  const runRollback = params?.runRollback;
  const runUndoRollback = params?.runUndoRollback;

  const getTargetRuntimeSnapshot = (target: Pick<DeployTarget, 'id'>) => {
    if (params?.getTargetRuntimeSnapshot) return params.getTargetRuntimeSnapshot(target);
    if (context?.targetRuntimeSnapshots) return context.targetRuntimeSnapshots.value[target.id];
    return undefined;
  };

  /**
   * 判断部署目标是否存在运行中任务。
   * @param target 部署目标
   * @returns 是否运行中
   */
  const isTargetRunning = (target: DeployTarget) => Boolean(getTargetRuntimeSnapshot(target)?.running);

  const userRole = params?.userRole ?? context?.userRole;
  const confirmedRuntimeTargetIds = params?.confirmedRuntimeTargetIds ?? context?.confirmedRuntimeTargetIds;

  /**
   * 生成行操作的禁用原因函数（无权限 > 中心不可用 > 目标运行中），空串表示可用。
   * 注意：不再按全局 targetFormLoading 联动禁用其它行的编辑按钮，打开弹窗的并发防重入由 openEditTarget 自身与弹窗遮罩兜底，
   * 行内 loading 仅体现在当前被点击的那一行。
   * @param reasonKey deployActionReasons 里的操作 key（服务器表的编辑/删除用 serverEdit/serverDelete）
   */
  /** 仅依赖目标运行态的操作 key；发布历史与服务器操作不应读取 targetRuntimeSnapshots，避免订阅无关轮询刷新 */
  const TARGET_RUNTIME_DEPENDENT_KEYS = new Set(['edit', 'syncSite', 'delete', 'nginx']);
  const TARGET_RUNTIME_REQUIRED_KEYS = new Set(['deploy', 'edit', 'syncSite', 'delete', 'startService', 'stopService', 'restartService']);

  const reasonFn =
    (reasonKey: string) =>
    ({ row }: { row?: any } = {}) =>
      resolveDeployActionReason(reasonKey, {
        role: userRole?.value,
        centralUnavailable: Boolean(params?.centralUnavailable?.value),
        targetRunning: row && TARGET_RUNTIME_DEPENDENT_KEYS.has(reasonKey) ? isTargetRunning(row) : false,
        targetRuntimeUnconfirmed: Boolean(row && confirmedRuntimeTargetIds && TARGET_RUNTIME_REQUIRED_KEYS.has(reasonKey) &&
          !confirmedRuntimeTargetIds.value.has(row.id)),
      });

  const serverActionConfig = computed<YTableActionConfig>(() => ({
    width: 310,
    fixed: 'right',
    displayLimit: 3,
    buttons: [
      {
        key: 'test',
        disabledReasonFn: reasonFn('test'),
        text: '检测连接',
        type: 'link',
        confirmProps: { needLoading: true },
        clickFn: async ({ row }, _button, helpers) => {
          try {
            await testServer?.(row);
          } finally {
            helpers?.hideLoading?.();
          }
        },
      },
      {
        key: 'browseFs',
        text: '浏览目录',
        type: 'link',
        clickFn: ({ row }) => {
          openRemoteFsBrowse?.(row);
        },
      },
      {
        key: 'nginxManage',
        text: 'Nginx 管理',
        type: 'link',
        hideFn: ({ row }) => !Boolean(row.nginxInstances?.length || row.nginxRuntime?.initializedAt),
        clickFn: ({ row }) => {
          void openNginxRuntime?.(row);
        },
      },
      {
        key: 'nginxInit',
        disabledReasonFn: reasonFn('nginxInit'),
        text: '初始化/发现',
        type: 'link',
        hideFn: ({ row }) => Boolean(row.nginxInstances?.length || row.nginxRuntime?.initializedAt),
        clickFn: ({ row }) => {
          void openNginxRuntime?.(row);
        },
      },
      {
        key: 'edit',
        disabledReasonFn: reasonFn('serverEdit'),
        text: '编辑',
        type: 'link',
        clickFn: ({ row }) => openEditServer?.(row),
      },
      {
        key: 'delete',
        disabledReasonFn: reasonFn('serverDelete'),
        text: '删除',
        type: 'link',
        isConfirm: true,
        confirmProps: {
          title: '确认删除该服务器配置？',
          content: '将删除服务器登记信息、Nginx 实例和中央快照。仍被部署目标、编排或中央灾备引用的服务器会阻止删除。',
          okText: '删除',
          cancelText: '取消',
        },
        clickFn: async ({ row }) => {
          await deleteServer?.(row);
        },
      },
    ],
  }));

  const targetActionConfig = computed<YTableActionConfig>(() => ({
    width: 220,
    fixed: 'right',
    displayLimit: 2,
    buttons: [
      {
        key: 'progress',
        text: '查看进度',
        type: 'link',
        hideFn: ({ row }) => !isTargetRunning(row),
        clickFn: ({ row }) => {
          void openTargetProgress?.(row);
        },
      },
      {
        key: 'deploy',
        disabledReasonFn: reasonFn('deploy'),
        disabledFn: () => Boolean(params?.centralUnavailable?.value),
        text: '发布',
        type: 'link',
        hideFn: ({ row }) => isTargetRunning(row),
        clickFn: ({ row }) => {
          if (row.projectType === 'backend' && !isTauri()) {
            message.warning('后端项目需要本地打包环境，请使用雨燕客户端进行发布');
            return;
          }
          void openPublishConfirm?.(row);
        },
      },
      {
        key: 'nginx',
        disabledReasonFn: reasonFn('nginx'),
        text: 'Nginx 配置',
        type: 'link',
        hideFn: ({ row }) => row.projectType === 'backend',
        disabledFn: ({ row }) => isTargetRunning(row),
        clickFn: ({ row }) => {
          openNginxConfig?.(row);
        },
      },
      {
        key: 'edit',
        disabledReasonFn: reasonFn('edit'),
        text: '编辑',
        type: 'link',
        disabledFn: ({ row }) => isTargetRunning(row),
        clickFn: ({ row }) => openEditTarget?.(row),
      },
      {
        key: 'promote',
        disabledReasonFn: reasonFn('promote'),
        text: '同步下游',
        type: 'link',
        disabledFn: () => Boolean(params?.centralUnavailable?.value),
        hideFn: ({ row }) =>
          row.projectType === 'backend' ||
          isTargetRunning(row) ||
          !getTargetPrimaryPipelineBadge?.(row.id),
        clickFn: ({ row }) => {
          const badge = getTargetPrimaryPipelineBadge?.(row.id);
          if (badge) void openPromotionFromBadge?.(row.id, badge);
        },
      },
      {
        key: 'openapi',
        disabledReasonFn: reasonFn('openapi'),
        text: '生成 OpenAPI',
        type: 'link',
        hideFn: ({ row }) => row.projectType !== 'backend' || isTargetRunning(row),
        clickFn: ({ row }) => {
          if (!isTauri()) {
            message.warning('生成 OpenAPI 需要本地构建环境，请使用雨燕客户端进行操作');
            return;
          }
          void openOpenApi?.(row);
        },
      },
      {
        key: 'syncSite',
        disabledReasonFn: reasonFn('syncSite'),
        text: '更新站点配置',
        type: 'link',
        hideFn: ({ row }) => row.projectType === 'backend' || row.nginxInstanceType !== 'managed' || !row.nginxSiteManaged,
        disabledFn: ({ row }) => isTargetRunning(row),
        isConfirm: true,
        confirmProps: {
          title: '确认更新托管 Nginx 站点配置？',
          content: '平台将检查文件归属并执行配置更新，如检测到手工修改将提示确认接管，写入前自动创建时间戳备份。',
          okText: '更新',
          cancelText: '取消',
          needLoading: true,
        },
        clickFn: async ({ row }, _btn, helpers) => {
          if (isTargetRunning(row)) {
            message.warning('当前部署目标正在执行任务，请稍后重试');
            helpers?.hideLoading?.();
            return;
          }
          try {
            await syncTargetSite?.(row);
          } finally {
            helpers?.hideLoading?.();
          }
        },
      },

      {
        key: 'startService',
        disabledReasonFn: reasonFn('startService'),
        disabledFn: () => Boolean(params?.centralUnavailable?.value),
        text: '启动',
        type: 'link',
        hideFn: ({ row }) => row.projectType !== 'backend' || row.serviceStatus === 'online' || isTargetRunning(row),
        isConfirm: true,
        confirmProps: {
          title: '确认启动该后端服务？',
          okText: '启动',
          cancelText: '取消',
          needLoading: true,
        },
        clickFn: async ({ row }, _btn, helpers) => {
          try {
            await runServiceAction?.(row, 'start');
          } finally {
            helpers?.hideLoading?.();
          }
        },
      },
      {
        key: 'stopService',
        disabledReasonFn: reasonFn('stopService'),
        disabledFn: () => Boolean(params?.centralUnavailable?.value),
        text: '停止',
        type: 'link',
        hideFn: ({ row }) => row.projectType !== 'backend' || row.serviceStatus !== 'online' || isTargetRunning(row),
        isConfirm: true,
        confirmProps: { title: '确认优雅停止该后端服务？', okText: '停止', cancelText: '取消', needLoading: true },
        clickFn: async ({ row }, _btn, helpers) => {
          try {
            await runServiceAction?.(row, 'stop');
          } finally {
            helpers?.hideLoading?.();
          }
        },
      },
      {
        key: 'restartService',
        disabledReasonFn: reasonFn('restartService'),
        disabledFn: () => Boolean(params?.centralUnavailable?.value),
        text: '重启',
        type: 'link',
        hideFn: ({ row }) => row.projectType !== 'backend' || row.serviceStatus !== 'online' || isTargetRunning(row),
        isConfirm: true,
        confirmProps: { title: '确认重启该后端服务？', okText: '重启', cancelText: '取消', needLoading: true },
        clickFn: async ({ row }, _btn, helpers) => {
          try {
            await runServiceAction?.(row, 'restart');
          } finally {
            helpers?.hideLoading?.();
          }
        },
      },
      {
        key: 'serviceLogs',
        text: '日志',
        type: 'link',
        hideFn: ({ row }) => row.projectType !== 'backend',
        clickFn: ({ row }) => void openServiceLogs?.(row),
      },
      {
        key: 'delete',
        disabledReasonFn: reasonFn('delete'),
        text: '删除',
        type: 'link',
        disabledFn: ({ row }) => isTargetRunning(row),
        isConfirm: true,
        confirmProps: {
          title: '确认删除该部署目标？',
          content: '此操作会清除该目标的配置、发布历史、日志及已登记的版本，无法恢复。',
          okText: '删除',
          cancelText: '取消',
        },
        clickFn: async ({ row }) => {
          await deleteTarget?.(row);
        },
      },
    ],
  }));

  const recordActionConfig = computed<YTableActionConfig>(() => ({
    width: 120,
    fixed: 'right',
    buttons: [
      { key: 'logs', text: '日志', type: 'link', clickFn: ({ row }) => openRecordLogs?.(row) },
      {
        key: 'promote',
        disabledReasonFn: reasonFn('promote'),
        disabledFn: () => Boolean(params?.centralUnavailable?.value),
        text: '同步下游',
        type: 'link',
        hideFn: ({ row }) =>
          row.status !== 'success' ||
          !row.isCurrentVersion ||
          row.projectType === 'backend' ||
          !getTargetPrimaryPipelineBadge?.(row.targetId),
        clickFn: ({ row }) => {
          const badge = getTargetPrimaryPipelineBadge?.(row.targetId);
          if (badge) void openPromotionFromBadge?.(row.targetId, badge);
        },
      },
      {
        key: 'rollback',
        disabledReasonFn: reasonFn('rollback'),
        disabledFn: () => Boolean(params?.centralUnavailable?.value),
        text: '回滚',
        type: 'link',
        hideFn: ({ row }) => !row.canRollback,
        clickFn: ({ row }) => {
          if (openRollbackConfirm) {
            openRollbackConfirm(row, 'rollback');
            return;
          }
          runRollback?.(row);
        },
      },
      {
        key: 'undoRollback',
        disabledReasonFn: reasonFn('undoRollback'),
        disabledFn: () => Boolean(params?.centralUnavailable?.value),
        text: '撤销回滚',
        type: 'link',
        hideFn: ({ row }) => !row.canUndoRollback,
        clickFn: ({ row }) => {
          if (openRollbackConfirm) {
            openRollbackConfirm(row, 'undoRollback');
            return;
          }
          runUndoRollback?.(row);
        },
      },
    ],
  }));

  return {
    serverActionConfig,
    targetActionConfig,
    recordActionConfig,
  };
}
