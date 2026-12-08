import { AsyncLocalStorage } from 'node:async_hooks';

const leaseScope = new AsyncLocalStorage();

/** 进程退出后，两分钟内允许接管失去心跳的租约。 */
export const DEPLOY_LEASE_TTL_MS = 120_000;

/** 定期续期，并在租约失效时阻止旧持有者继续写入。 */
export function keepDeployLeaseAlive(renew, { expiresAt, onLost } = {}) {
  const controller = new AbortController();
  const assertCurrent = () => {
    if (!controller.signal.aborted && Date.now() >= expiresAt) loseLease();
    controller.signal.throwIfAborted();
  };
  const loseLease = () => {
    clearInterval(timer);
    const error = Object.assign(new Error('部署租约已失效，已停止当前任务'), { code: 'deploy_lease_lost', status: 409 });
    controller.abort(error);
    onLost?.(error);
  };
  const timer = setInterval(() => {
    const time = Date.now();
    if (time >= expiresAt) {
      loseLease();
      return;
    }
    try {
      if (!renew(time).changes) loseLease();
      else expiresAt = time + DEPLOY_LEASE_TTL_MS;
    } catch (error) {
      console.warn('[deploy-lease] 续期失败，将在下一轮重试:', error.message);
    }
  }, 20_000);
  timer.unref();
  return {
    assertCurrent,
    run(operation) {
      assertCurrent();
      const leases = [...(leaseScope.getStore() || []), { assertCurrent, signal: controller.signal }];
      return leaseScope.run(leases, operation);
    },
    stop: () => clearInterval(timer),
  };
}

/** 检查当前远程操作所依赖的全部租约，并返回失效信号。 */
export function getDeployLeaseSignal() {
  return getDeployLeaseGuard()?.signal;
}

/** 捕获当前操作的租约，供 SSH 回调在原异步上下文之外复检。 */
export function getDeployLeaseGuard() {
  const leases = leaseScope.getStore();
  if (!leases?.length) return undefined;
  if (leases.length === 1) {
    leases[0].assertCurrent();
    return leases[0];
  }
  const assertCurrent = () => { for (const lease of leases) lease.assertCurrent(); };
  assertCurrent();
  return { assertCurrent, signal: AbortSignal.any(leases.map((lease) => lease.signal)) };
}
