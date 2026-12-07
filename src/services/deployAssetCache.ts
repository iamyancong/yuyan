/**
 * 跨页面共享的部署服务器与部署目标轻量内存缓存（按账号+团队隔离）。
 * @description 让「部署中心」与独立「发布编排」工作台复用最近一次成功拉取的资产快照，
 * 实现零等待预填充并在单接口临时抖动时保留可用服务器/门户锚点列表。
 */

import type { DeployServer, DeployTarget } from '@/api/deploy';

interface DeployAssetSnapshot {
  scopeKey: string;
  servers: DeployServer[];
  targets: DeployTarget[];
}

const snapshot: DeployAssetSnapshot = {
  scopeKey: '',
  servers: [],
  targets: [],
};

const normalizeScopeKey = (scopeKey?: string) => String(scopeKey || 'default').trim() || 'default';

/** 写入最新成功拉取的服务器列表 */
export function setCachedDeployServers(servers: DeployServer[], scopeKey?: string): void {
  const key = normalizeScopeKey(scopeKey);
  if (snapshot.scopeKey !== key) {
    snapshot.scopeKey = key;
    snapshot.targets = [];
  }
  snapshot.servers = servers.slice();
}

/** 写入最新成功拉取的部署目标列表 */
export function setCachedDeployTargets(targets: DeployTarget[], scopeKey?: string): void {
  const key = normalizeScopeKey(scopeKey);
  if (snapshot.scopeKey !== key) {
    snapshot.scopeKey = key;
    snapshot.servers = [];
  }
  snapshot.targets = targets.slice();
}

/** 读取当前账号+团队下的已缓存服务器列表 */
export function getCachedDeployServers(scopeKey?: string): DeployServer[] {
  const key = normalizeScopeKey(scopeKey);
  return snapshot.scopeKey === key ? snapshot.servers.slice() : [];
}

/** 读取当前账号+团队下的已缓存部署目标列表 */
export function getCachedDeployTargets(scopeKey?: string): DeployTarget[] {
  const key = normalizeScopeKey(scopeKey);
  return snapshot.scopeKey === key ? snapshot.targets.slice() : [];
}

/** 清空共享部署资产缓存（登出或切换账号时调用） */
export function clearCachedDeployAssets(): void {
  snapshot.scopeKey = '';
  snapshot.servers = [];
  snapshot.targets = [];
}
