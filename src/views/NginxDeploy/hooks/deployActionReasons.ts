/**
 * 部署中心列表（服务器 / 部署目标 / 发布记录）行操作与头部按钮的禁用原因（纯函数，供 node --test 直接单测）。
 *
 * 优先级：无权限 > 中心服务不可用 > 其它业务原因。
 * 只对「写操作」做角色限制；查看进度、日志、浏览目录、打开 Nginx 配置等只读入口不受角色影响，
 * 发布编排预检（preview / batch-preview）后端对全角色开放，所以「同步下游」入口对 viewer 也保持可用。
 */
import { canRoleDo, type DeployActionKey } from '../../../utils/rolePermission.ts';
import { DISABLED_REASONS, NO_PERMISSION_REASON, firstDisabledReason } from '../../../utils/disabledReason.ts';

export interface DeployActionContext {
  /** 当前中央角色（viewer / operator / admin；网页或本机会话为空串） */
  role?: string | null;
  /** 中心服务不可用或上次操作结果待确认 */
  centralUnavailable?: boolean;
  /** 目标正在执行任务 */
  targetRunning?: boolean;
  /** 当前目标没有可信的实时状态 */
  targetRuntimeUnconfirmed?: boolean;
  /** 另一个部署目标正在保存 */
  formBusy?: boolean;
}

/** 行操作 key → 对应的后端写接口；不在表内的操作视为只读，不受角色限制。 */
export const ROW_ACTION_ROLE_KEY: Record<string, DeployActionKey> = {
  // 部署目标
  deploy: 'deploy',
  edit: 'editTarget',
  syncSite: 'syncSite',
  startService: 'serviceAction',
  stopService: 'serviceAction',
  restartService: 'serviceAction',
  openapi: 'generateOpenApi',
  delete: 'deleteTarget',
  // 服务器
  test: 'manageServer',
  nginxInit: 'manageServer',
  serverEdit: 'manageServer',
  serverDelete: 'deleteServer',
  // 发布记录
  rollback: 'rollback',
  undoRollback: 'rollback',
};

/** 这些操作在中心服务不可用时同样不可用（会走中心 API 落库/执行）。 */
const CENTRAL_DEPENDENT = new Set(['deploy', 'startService', 'stopService', 'restartService', 'rollback', 'undoRollback', 'promote']);

/**
 * 返回行操作的禁用原因；空串表示可用。
 * @param key 行操作 key（与 useNginxDeployActions 的 button.key 一致；服务器表的编辑/删除用 serverEdit/serverDelete）
 */
export function resolveDeployActionReason(key: string, ctx: DeployActionContext = {}): string {
  const roleKey = key === 'promote' ? null : ROW_ACTION_ROLE_KEY[key];
  return firstDisabledReason([
    // 同步下游入口只打开预检（全角色开放）；真正同步在抽屉里按 canPromote 再次拦截
    { when: Boolean(roleKey) && !canRoleDo(ctx.role, roleKey as DeployActionKey), reason: NO_PERMISSION_REASON },
    { when: CENTRAL_DEPENDENT.has(key) && Boolean(ctx.centralUnavailable), reason: DISABLED_REASONS.centralUnavailable },
    { when: ['edit', 'syncSite', 'delete', 'nginx'].includes(key) && Boolean(ctx.targetRunning), reason: DISABLED_REASONS.targetRunning },
    { when: Boolean(ctx.targetRuntimeUnconfirmed), reason: '正在确认部署目标运行状态，请稍后重试' },
    { when: key === 'edit' && Boolean(ctx.formBusy), reason: DISABLED_REASONS.formBusy },
  ]);
}

/** 头部「新增」按钮：新增服务器（admin）/ 新增部署目标（operator 及以上）。 */
export function resolveCreateReason(kind: 'server' | 'target', role?: string | null): string {
  return canRoleDo(role, kind === 'server' ? 'createServer' : 'createTarget') ? '' : NO_PERMISSION_REASON;
}

export interface PipelineWriteContext {
  /** 只读账号（viewer） */
  readonly?: boolean;
  /** 中心服务不可用 / 数据加载失败 */
  centralUnavailable?: boolean;
}

/**
 * 发布编排矩阵「批量同步到 X」按钮的禁用原因：
 * 无权限（viewer）> 中心服务不可用 > 未勾选应用。空串表示可点。
 * 注意：单行「同步 X」只打开预检（全角色开放），不走这里。
 */
export function resolveBatchPromoteReason(ctx: PipelineWriteContext & { selectedCount: number }): string {
  return firstDisabledReason([
    { when: Boolean(ctx.readonly), reason: NO_PERMISSION_REASON },
    { when: Boolean(ctx.centralUnavailable), reason: DISABLED_REASONS.centralUnavailable },
    { when: ctx.selectedCount <= 0, reason: DISABLED_REASONS.noSelection },
  ]);
}

/**
 * 发布编排矩阵行内「改写规则」类操作（绑定/切换同步方式/排除/恢复/恢复默认）与「纳管应用」的禁用原因。
 * 这些操作都会写覆盖规则：viewer 置灰，中心不可用时同样置灰。
 */
export function resolveMatrixWriteReason(ctx: PipelineWriteContext): string {
  return firstDisabledReason([
    { when: Boolean(ctx.readonly), reason: NO_PERMISSION_REASON },
    { when: Boolean(ctx.centralUnavailable), reason: DISABLED_REASONS.centralUnavailable },
  ]);
}
