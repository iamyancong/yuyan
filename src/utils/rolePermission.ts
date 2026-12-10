/**
 * 前端角色权限矩阵（纯函数，无 Vue 依赖，供 node --test 直接单测）。
 *
 * 与后端 `server/services/central-deploy-guard.mjs` 的 `getRequiredRoles(method, pathname)` 逐条对齐，
 * 并由 `src/utils/tests/rolePermission.test.ts` 对两边做一致性（parity）测试，后端改矩阵时前端测试会报红。
 *
 * 约定：
 * - viewer 只读：可查看，可打开预检（preview / batch-preview / preview-draft 虽为 POST 但只读，后端对全角色开放）；
 * - operator：可发布、同步、编辑、启停服务、回滚；不能删除、不能管理服务器/环境/Nginx 实例；
 * - admin：全部；
 * - 角色为空（网页 GitLab / 本机会话没有中央团队角色）：前端不灰显，由后端自行校验。
 */

export type CentralRole = 'viewer' | 'operator' | 'admin';

/** 无权限时统一展示的 tooltip 文案。 */
export const NO_PERMISSION_REASON = '当前角色无权限';

const ALL_ROLES: CentralRole[] = ['viewer', 'operator', 'admin'];
const WRITE_ROLES: CentralRole[] = ['operator', 'admin'];
const ADMIN_ONLY: CentralRole[] = ['admin'];

/** 规范化角色字符串；无法识别返回空串。 */
export function normalizeRole(role: string | null | undefined): CentralRole | '' {
  const value = String(role || '').trim().toLowerCase();
  return value === 'viewer' || value === 'operator' || value === 'admin' ? value : '';
}

/**
 * 计算某个后端路由要求的最低角色（与后端 getRequiredRoles 一致）。
 * @param method HTTP 方法
 * @param pathname 相对 `/deploy-api/v2` 的路径，如 `/targets/1/deploy`
 */
export function getRequiredRoles(method: string, pathname: string): CentralRole[] {
  const verb = String(method || '').toUpperCase();
  if (['GET', 'HEAD'].includes(verb)) return [...ALL_ROLES];
  // 只读语义的 POST：下载票据、预计大小、无主静态资源预览
  if (
    verb === 'POST' &&
    (/^\/servers\/\d+\/fs\/(?:download-ticket|size)$/.test(pathname) ||
      /^\/targets\/\d+\/storage\/orphan-assets\/preview$/.test(pathname))
  ) {
    return [...ALL_ROLES];
  }
  // 发布编排预检（草稿预览 / 单应用预检 / 批量预检）：不落库不执行，全角色开放
  if (verb === 'POST' && /^\/pipelines\/(?:preview-draft|\d+\/(?:preview|batch-preview))$/.test(pathname)) {
    return [...ALL_ROLES];
  }
  // 删除单条覆盖规则与编辑覆盖同级
  if (verb === 'DELETE' && /^\/pipelines\/\d+\/overrides\/\d+$/.test(pathname)) return [...WRITE_ROLES];
  if (verb === 'DELETE') return [...ADMIN_ONLY];
  if (verb === 'PUT' && pathname === '/central-backup/settings') return [...ADMIN_ONLY];
  if (verb === 'POST' && /^\/central-backup\/(?:run|patrol)$/.test(pathname)) return [...WRITE_ROLES];
  if (/^\/(?:servers|environments|jdks|nginx-instances|java-runtimes)(?:\/|$)/.test(pathname)) return [...ADMIN_ONLY];
  return [...WRITE_ROLES];
}

/**
 * 当前角色能否调用该接口。角色为空（网页/本机会话）一律放行，交给后端校验。
 */
export function canRoleCall(role: string | null | undefined, method: string, pathname: string): boolean {
  const normalized = normalizeRole(role);
  if (!normalized) return true;
  return getRequiredRoles(method, pathname).includes(normalized);
}

/** 部署中心里受角色控制的操作 → 对应后端接口（用 0 占位 id，只用于匹配矩阵）。 */
export const DEPLOY_ACTION_ENDPOINTS = {
  /** 发布 */
  deploy: ['POST', '/targets/0/deploy'],
  /** 同步下游（发布编排单应用同步） */
  promote: ['POST', '/pipelines/0/promote'],
  /** 编辑部署目标 */
  editTarget: ['PUT', '/targets/0'],
  /** 新增部署目标 */
  createTarget: ['POST', '/targets'],
  /** 删除部署目标 */
  deleteTarget: ['DELETE', '/targets/0'],
  /** 更新托管 Nginx 站点配置 */
  syncSite: ['POST', '/targets/0/nginx-site/sync'],
  /** 后端服务启动/停止/重启 */
  serviceAction: ['POST', '/targets/0/service-actions/start'],
  /** 生成 OpenAPI */
  generateOpenApi: ['POST', '/targets/0/openapi/generate'],
  /** 回滚 / 撤销回滚 */
  rollback: ['POST', '/records/0/rollback'],
  /** 新增 / 编辑服务器 */
  createServer: ['POST', '/servers'],
  /** 编辑服务器 / 检测连接 / Nginx 初始化与发现（均落在 /servers/* 下，仅 admin） */
  manageServer: ['PUT', '/servers/0'],
  /** 删除服务器 */
  deleteServer: ['DELETE', '/servers/0'],
  /** 保存 Nginx 配置 */
  saveNginxConfig: ['PUT', '/targets/0/nginx-conf'],
  /** 发布编排：新建 / 编辑 */
  editPipeline: ['PUT', '/pipelines/0'],
  /** 发布编排：删除整条链路 */
  deletePipeline: ['DELETE', '/pipelines/0'],
  /** 发布编排：保存覆盖规则（绑定/路径/同步方式/排除） */
  saveOverride: ['PUT', '/pipelines/0/overrides'],
  /** 发布编排：批量设置应用自动同步覆盖 */
  batchSaveOverride: ['PUT', '/pipelines/0/overrides/auto-sync-batch'],
  /** 发布编排：删除覆盖规则 */
  deleteOverride: ['DELETE', '/pipelines/0/overrides/0'],
  /** 发布编排：批量同步 */
  batchPromote: ['POST', '/pipelines/0/batch-promote'],
  /** 发布编排：预检（只读，viewer 允许） */
  previewPromotion: ['POST', '/pipelines/0/preview'],
  /** 发布编排：批量预检（只读，viewer 允许） */
  previewBatch: ['POST', '/pipelines/0/batch-preview'],
} as const satisfies Record<string, readonly [string, string]>;

export type DeployActionKey = keyof typeof DEPLOY_ACTION_ENDPOINTS;

/** 某角色能否执行指定操作。 */
export function canRoleDo(role: string | null | undefined, action: DeployActionKey): boolean {
  const [method, pathname] = DEPLOY_ACTION_ENDPOINTS[action];
  return canRoleCall(role, method, pathname);
}

/** 无权限时返回统一提示，有权限返回空串（可直接作为 disabled 原因使用）。 */
export function roleDeniedReason(role: string | null | undefined, action: DeployActionKey): string {
  return canRoleDo(role, action) ? '' : NO_PERMISSION_REASON;
}
