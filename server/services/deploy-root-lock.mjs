/**
 * 同服务器部署目录的进程内等待型互斥锁（#61 / #63）。
 * @description 远程写入（上传、清理、切换、失败恢复、回滚、存储治理）按「物理服务器 + 目录层级」互斥。
 * 同一物理机下，相同目录或父子包含关系（祖先/子孙）自动互斥并按 FIFO 排队等待，
 * 无包含关系的兄弟目录仍允许并发执行；等待可随任务停止信号取消，持有者在 finally 中释放。
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { evaluateDeployRootOverlap, getDeployRootConflictPriority } from './deploy-cleanup-policy.mjs';
import { DEPLOY_LEASE_TTL_MS, getDeployLeaseSignal, keepDeployLeaseAlive } from './deploy-lease-heartbeat.mjs';
import { execSsh, shellQuote, withSsh } from './ssh-service.mjs';

/** 在首次远程写入前比较前后端运行目录及其祖先的真实目录身份。 */
export async function assertPhysicalBackendRootIsolation(conn, target, useSudo, signal) {
  const candidates = await listRootCandidates(target);
  return assertPhysicalDeployRootIsolation(conn, target, candidates, useSudo, signal, target.teamId || '');
}

async function listRootCandidates(target, { includeAllFrontend = false } = {}) {
  const { listPhysicalServerTargets } = await import('./deploy-store.mjs');
  return (await listPhysicalServerTargets({ serverId: target.serverId })).filter((other) =>
    Number(other.id) !== Number(target.id) && String(other.deployRoot || '').startsWith('/') &&
    (includeAllFrontend || target.projectType === 'backend' || other.projectType === 'backend'));
}

/** 在同一服务器的保存流程中串行校验和写入目标配置（覆盖同物理机全部工作区目标）。 */
export async function withVerifiedDeployRoot(server, target, teamId, useSudo, save, sshRunner = withSsh) {
  return withHostWriteLease(server, 'target-config', async () => {
    const candidates = await listRootCandidates(target, { includeAllFrontend: true });
    if (candidates.length) {
      await sshRunner(server, (conn) => assertPhysicalDeployRootIsolation(conn, target, candidates, useSudo, undefined, teamId), { persist: false });
    }
    getDeployLeaseSignal();
    return save();
  });
}

async function assertPhysicalDeployRootIsolation(conn, target, candidates, useSudo, signal, requestTeamId = '') {
  if (!candidates.length) return;
  const script = [
    'physical() { pp="$1"; psuf=; while [ ! -d "$pp" ] && [ "$pp" != / ]; do',
    '  [ ! -e "$pp" ] && [ ! -L "$pp" ] || return 1; psuf="/${pp##*/}$psuf"; pp="${pp%/*}"; [ -n "$pp" ] || pp=/;',
    'done; preal=$(cd -P -- "$pp" 2>/dev/null && pwd -P) || return 1; printf "%s%s" "${preal%/}" "$psuf"; }',
    'fold() { printf "%s" "$1" | LC_ALL=C tr "[:upper:]" "[:lower:]"; }',
    'ignores_case() { p="$1"; while [ ! -d "$p" ] && [ "$p" != / ]; do p="${p%/*}"; [ -n "$p" ] || p=/; done;',
    '  [ "$p" != / ] || return 1; name=${p##*/}; alt=$(fold "$name");',
    '  [ "$alt" != "$name" ] || alt=$(printf "%s" "$name" | LC_ALL=C tr "[:lower:]" "[:upper:]");',
    '  [ "$alt" != "$name" ] && [ "$p" -ef "${p%/*}/$alt" ]; }',
    'same_dir() { sa="$1"; sb="$2";',
    '  if [ "$sa" = "$sb" ] || { [ -d "$sa" ] && [ -d "$sb" ] && [ "$sa" -ef "$sb" ]; }; then return 0; fi;',
    '  if [ "$(fold "$sa")" = "$(fold "$sb")" ] && { ignores_case "$sa" || ignores_case "$sb"; }; then return 0; fi;',
    '  return 1; }',
    'contains() { cb="$1"; ci="$2"; while :; do',
    '  if [ "$cb" = "$ci" ] || { [ -d "$cb" ] && [ -d "$ci" ] && [ "$cb" -ef "$ci" ]; }; then return 0; fi;',
    '  if [ "$(fold "$cb")" = "$(fold "$ci")" ] && ignores_case "$ci"; then return 0; fi;',
    '  [ "$ci" != / ] || return 1; ci="${ci%/*}"; [ -n "$ci" ] || ci=/;',
    'done; }',
    'cur=$(physical "$1") || exit 2; cur=${cur:-/}; shift; idx=0;',
    'for cand do',
    '  if oth=$(physical "$cand"); then',
    '    oth=${oth:-/};',
    '    if same_dir "$cur" "$oth"; then',
    '      printf "%s same\\n" "$idx";',
    '    else',
    '      c_anc=0; o_anc=0;',
    '      if contains "$cur" "$oth"; then c_anc=1; fi;',
    '      if contains "$oth" "$cur"; then o_anc=1; fi;',
    '      if [ "$c_anc" -eq 1 ] && [ "$o_anc" -eq 1 ]; then',
    '        printf "%s same\\n" "$idx";',
    '      elif [ "$c_anc" -eq 1 ]; then',
    '        printf "%s target_ancestor\\n" "$idx";',
    '      elif [ "$o_anc" -eq 1 ]; then',
    '        printf "%s other_ancestor\\n" "$idx";',
    '      fi;',
    '    fi;',
    '  fi;',
    '  idx=$((idx + 1));',
    'done; exit 0',
  ].join('\n');
  const args = [target.deployRoot, ...candidates.map((other) => other.deployRoot)]
    .map((root) => normalizeLockRootPath(root));
  let result;
  try {
    result = await execSsh(conn, `${useSudo ? 'sudo -n ' : ''}sh -c ${shellQuote(script)} sh ${args.map(shellQuote).join(' ')}`, {
      label: '检查实际部署目录', signal, timeoutMs: 15_000, allowFailure: true,
    });
  } catch (error) {
    // 停止 / 租约丢失 / 取消必须原样抛出，交给发布流程按停止语义收口；DeployStoppedError 的 code 是 DEPLOY_STOPPED
    if (error?.name === 'AbortError' || error?.code === 'deploy_lease_lost' || error?.name === 'DeployStoppedError' || error?.code === 'DEPLOY_STOPPED') {
      throw error;
    }
    throw Object.assign(new Error('检查服务器部署目录失败，请确认服务器连接与访问权限'), {
      status: 400, code: 'deploy_root_check_failed',
    });
  }
  if (result.code === 2) {
    throw Object.assign(new Error('无法访问当前部署目录或其父目录，请检查服务器路径及访问权限'), {
      status: 400, code: 'deploy_root_inaccessible',
    });
  }
  if (result.code !== 0) {
    throw Object.assign(new Error('检查服务器部署目录失败，请确认服务器环境与访问权限'), {
      status: 400, code: 'deploy_root_check_failed',
    });
  }
  const lines = String(result.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const conflicts = [];
  for (const line of lines) {
    const matched = line.match(/^(\d+)\s+(same|target_ancestor|other_ancestor)$/);
    if (!matched) continue;
    const index = Number(matched[1]);
    const relation = matched[2];
    const other = candidates[index];
    if (!other) continue;
    const verdict = evaluateDeployRootOverlap({
      target,
      other,
      relation,
      requireIndependentRoot: true,
    });
    if (verdict.conflict) {
      conflicts.push({ index, other, verdict });
    }
  }
  if (!conflicts.length) return;
  conflicts.sort((a, b) => getDeployRootConflictPriority(a.verdict) - getDeployRootConflictPriority(b.verdict) || a.index - b.index);
  const { other, verdict } = conflicts[0];
  const sameWorkspace = !requestTeamId || other.teamId === requestTeamId;
  throw Object.assign(new Error('实际部署目录与同服务器的其他目标重叠，请选择独立目录'), {
    status: 409,
    code: verdict.backendConflict ? 'backend_deploy_root_conflict' : 'deploy_root_occupied',
    details: sameWorkspace ? { occupiedTargetId: other.id } : { crossWorkspace: true },
  });
}

/** @type {Array<{key: string, serverKey: string, root: string, owner: Object, released: boolean}>} */
const activeHolders = [];

/** @type {Array<{key: string, serverKey: string, root: string, owner: Object, resolve: Function, reject: Function, onWait?: Function, signal?: AbortSignal, onAbort?: Function}>} */
const waitQueue = [];

/**
 * 规范化 POSIX 目录路径，消除 `.`、`..`、多余斜杠导致的进程内锁绕过。
 * @param {string} rawRoot - 原始目录路径
 * @returns {string} 规范化后的路径
 */
function normalizeLockRootPath(rawRoot) {
  const cleaned = String(rawRoot || '').trim().replace(/\\/g, '/');
  if (!cleaned) return '/';
  const normalized = path.posix.normalize(cleaned);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : (normalized || '/');
}

/**
 * 解析锁键为物理服务器标识与规范化目录路径。
 * @param {string} key 锁键
 * @returns {{serverKey: string, root: string}}
 */
function parseLockKey(key) {
  const raw = String(key || '');
  const sepIndex = raw.indexOf('|');
  if (sepIndex === -1) {
    return { serverKey: '', root: raw };
  }
  const serverKey = raw.slice(0, sepIndex).trim().toLowerCase();
  const root = normalizeLockRootPath(raw.slice(sepIndex + 1));
  return { serverKey, root };
}

/**
 * 判断两个锁键是否冲突（同物理服务器且目录相等或存在祖先/子孙包含关系）。
 * @param {{key: string, serverKey: string, root: string}} a 锁 A
 * @param {{key: string, serverKey: string, root: string}} b 锁 B
 * @returns {boolean}
 */
function isLockConflict(a, b) {
  if (a.key === b.key) return true;
  if (!a.serverKey || !b.serverKey || a.serverKey !== b.serverKey) return false;
  if (!a.root || !b.root) return false;
  if (a.root === b.root) return true;
  if (a.root === '/' || b.root === '/') return true;
  return a.root.startsWith(`${b.root}/`) || b.root.startsWith(`${a.root}/`);
}

/**
 * 查找当前活跃持有者中第一个与目标锁键冲突的持有者。
 * @param {{key: string, serverKey: string, root: string}} target 目标锁信息
 * @returns {Object|null}
 */
function findConflictingHolder(target) {
  return activeHolders.find((holder) => !holder.released && isLockConflict(holder, target)) || null;
}

/**
 * 生成目录锁键：物理服务器（host:port，缺失时回退 serverId）+ 规范化后的最外层目录。
 * @param {{host?: string, port?: number|string, id?: number|string, serverId?: number|string}} server 服务器信息
 * @param {string} lockRoot 最外层部署目录（真实路径）
 * @returns {string} 锁键
 */
export function buildDeployRootLockKey(server, lockRoot) {
  const host = String(server?.host || '').trim().toLowerCase();
  const serverKey = host
    ? `${host}:${Number(server?.port || 22)}`
    : `server#${Number(server?.serverId ?? server?.id ?? 0)}`;
  const root = normalizeLockRootPath(lockRoot);
  return `${serverKey}|${root}`;
}

/** 同一物理服务器上的 Nginx 校验、配置切换和故障恢复按顺序执行。 */
export async function withNginxConfigWriteLock(server, operation) {
  return withHostWriteLease(server, 'nginx', operation);
}

async function withHostWriteLease(server, scope, operation) {
  const key = `${scope}:${buildDeployRootLockKey(server, '/')}`;
  const release = await acquireDeployRootLock(key);
  let db;
  const owner = randomUUID();
  let heldLease = false;
  let heartbeat;
  try {
    const { getDeployDb } = await import('./deploy-store.mjs');
    db = await getDeployDb();
    db.exec(`CREATE TABLE IF NOT EXISTS nginx_write_locks (
      lock_key TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
    const now = Date.now();
    const result = db.prepare(`INSERT INTO nginx_write_locks (lock_key, owner, expires_at)
      VALUES (?, ?, ?)
      ON CONFLICT(lock_key) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
      WHERE nginx_write_locks.expires_at <= ?`)
      .run(key, owner, now + DEPLOY_LEASE_TTL_MS, now);
    if (!result.changes) {
      const nginx = scope === 'nginx';
      throw Object.assign(new Error(nginx ? '服务器上的 Nginx 正在应用另一项配置，请稍后重试' : '服务器上正在保存另一个部署目标，请稍后重试'),
        { status: 409, code: nginx ? 'NGINX_INSTANCE_BUSY' : 'target_config_busy' });
    }
    heldLease = true;
    const renew = db.prepare('UPDATE nginx_write_locks SET expires_at = ? WHERE lock_key = ? AND owner = ? AND expires_at > ?');
    heartbeat = keepDeployLeaseAlive((time) => renew.run(time + DEPLOY_LEASE_TTL_MS, key, owner, time),
      { expiresAt: now + DEPLOY_LEASE_TTL_MS });
    return await heartbeat.run(operation);
  } finally {
    heartbeat?.stop();
    if (heldLease) {
      try { db.prepare('DELETE FROM nginx_write_locks WHERE lock_key = ? AND owner = ?').run(key, owner); }
      catch (error) { console.warn('[nginx] 无法释放配置写入租约：', error.message); }
    }
    release();
  }
}

/**
 * 读取某个锁键当前持有者（只读快照，供诊断与测试；优先精确匹配，其次返回冲突祖先/子孙持有者）。
 * @param {string} key 锁键
 * @returns {Object|null} 持有者信息
 */
export function getDeployRootLockHolder(key) {
  const exact = activeHolders.find((h) => !h.released && h.key === key);
  if (exact) return exact.owner || null;
  const parsed = { key, ...parseLockKey(key) };
  return findConflictingHolder(parsed)?.owner || null;
}

/**
 * 读取某个锁键当前等待数量（与该锁键冲突的等待者数）。
 * @param {string} key 锁键
 * @returns {number} 等待数
 */
export function getDeployRootLockWaitingCount(key) {
  const parsed = { key, ...parseLockKey(key) };
  return waitQueue.filter((w) => isLockConflict(w, parsed)).length;
}

/**
 * 获取目录锁；被同目录或父子目录占用时按 FIFO 等待。
 * @param {string} key 锁键（buildDeployRootLockKey）
 * @param {Object} [options] 选项
 * @param {Object} [options.owner] 持有者信息（projectName、targetId、recordId、operator 等），用于等待提示
 * @param {AbortSignal} [options.signal] 停止信号，触发后放弃等待并抛出 signal.reason
 * @param {(info: {holder: Object|null, position: number}) => void} [options.onWait] 进入等待或前序持有者变化时回调
 * @returns {Promise<() => void>} 释放函数（幂等）
 */
export function acquireDeployRootLock(key, options = {}) {
  const { owner = {}, signal, onWait } = options;
  if (signal?.aborted) {
    return Promise.reject(signal.reason || createAbortError());
  }
  const parsed = { key, ...parseLockKey(key) };
  const conflictingHolder = findConflictingHolder(parsed);
  const conflictingWaiter = waitQueue.find((w) => isLockConflict(w, parsed));

  if (!conflictingHolder && !conflictingWaiter) {
    return Promise.resolve(grant(parsed, owner));
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      key: parsed.key,
      serverKey: parsed.serverKey,
      root: parsed.root,
      owner,
      resolve,
      reject,
      onWait,
      signal,
      onAbort: null,
    };
    waiter.onAbort = () => {
      const index = waitQueue.indexOf(waiter);
      if (index >= 0) waitQueue.splice(index, 1);
      drainWaitQueue();
      notifyWaiters();
      reject(signal.reason || createAbortError());
    };
    signal?.addEventListener?.('abort', waiter.onAbort, { once: true });
    waitQueue.push(waiter);
    const position = computeWaiterPosition(waiter);
    const blockerOwner = (findConflictingHolder(waiter) || conflictingWaiter)?.owner || null;
    safeNotify(waiter, blockerOwner, position);
  });
}

/**
 * 在目录锁内执行函数，结束后（含异常）自动释放。
 * @template T
 * @param {string} key 锁键
 * @param {() => Promise<T>} fn 执行函数
 * @param {Object} [options] 同 acquireDeployRootLock
 * @returns {Promise<T>}
 */
export async function withDeployRootLock(key, fn, options = {}) {
  const release = await acquireDeployRootLock(key, options);
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * 把锁交给指定持有者并返回幂等释放函数。
 * @param {{key: string, serverKey: string, root: string}} parsed 锁键信息
 * @param {Object} owner 持有者信息
 * @returns {() => void}
 */
function grant(parsed, owner) {
  const holder = {
    key: parsed.key,
    serverKey: parsed.serverKey,
    root: parsed.root,
    owner,
    released: false,
  };
  activeHolders.push(holder);
  return () => {
    if (holder.released) return;
    holder.released = true;
    const idx = activeHolders.indexOf(holder);
    if (idx >= 0) activeHolders.splice(idx, 1);
    drainWaitQueue();
    notifyWaiters();
  };
}

/**
 * 按 FIFO 顺序唤醒当前所有不再冲突的等待者（互不冲突的兄弟目录可同时唤醒，同时防止先到父锁被饥饿）。
 */
function drainWaitQueue() {
  let i = 0;
  while (i < waitQueue.length) {
    const candidate = waitQueue[i];
    const blockedByActive = Boolean(findConflictingHolder(candidate));
    let blockedByEarlierWaiter = false;
    if (!blockedByActive) {
      for (let j = 0; j < i; j += 1) {
        if (isLockConflict(waitQueue[j], candidate)) {
          blockedByEarlierWaiter = true;
          break;
        }
      }
    }
    if (!blockedByActive && !blockedByEarlierWaiter) {
      waitQueue.splice(i, 1);
      candidate.signal?.removeEventListener?.('abort', candidate.onAbort);
      candidate.resolve(grant(candidate, candidate.owner));
      continue;
    }
    i += 1;
  }
}

/**
 * 计算某个等待者在与自己冲突的队列中的名次（从 1 开始）。
 * @param {Object} waiter 等待者
 * @returns {number}
 */
function computeWaiterPosition(waiter) {
  let pos = 1;
  for (const other of waitQueue) {
    if (other === waiter) break;
    if (isLockConflict(other, waiter)) pos += 1;
  }
  return pos;
}

/**
 * 通知剩余等待者新的持有者与名次。
 */
function notifyWaiters() {
  for (const waiter of waitQueue) {
    const holder = findConflictingHolder(waiter)?.owner || null;
    const position = computeWaiterPosition(waiter);
    safeNotify(waiter, holder, position);
  }
}

/**
 * 调用等待回调并吞掉回调异常，避免影响锁状态。
 * @param {Object} waiter 等待者
 * @param {Object|null} holder 当前持有者
 * @param {number} position 等待名次
 */
function safeNotify(waiter, holder, position) {
  try {
    waiter.onWait?.({ holder, position });
  } catch {}
}

/**
 * 创建默认中止错误。
 * @returns {Error}
 */
function createAbortError() {
  const error = new Error('等待目录锁时任务已停止');
  error.name = 'AbortError';
  return error;
}

/**
 * 格式化等待目录锁的阶段说明。
 * @param {{holder: Object|null, position: number, lockRoot?: string, hint?: string}} info 等待信息
 * @returns {{message: string, detail: string}}
 */
export function formatDeployRootLockWait(info = {}) {
  const holderName = String(info.holder?.projectName || '').trim() || (info.holder?.targetId ? `目标 #${info.holder.targetId}` : '其他发布任务');
  const operator = String(info.holder?.operator || '').trim();
  const action = String(info.holder?.actionLabel || '').trim();
  const position = Math.max(1, Number(info.position || 1));
  const message = `等待同服务器目录锁…（被「${holderName}」占用）`;
  const parts = [`被「${holderName}」${operator ? `（${operator}${action ? ` ${action}` : ''}）` : ''}占用`];
  if (info.lockRoot) parts.push(`目录 ${info.lockRoot}`);
  if (position > 1) parts.push(`前面还有 ${position - 1} 个任务`);
  if (info.hint) parts.push(info.hint);
  return { message, detail: parts.join(' · ') };
}
