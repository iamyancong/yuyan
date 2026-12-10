/**
 * 发布生效事件钩子注册表。
 * @description 解耦 deploy-service 与自动同步等下游监听方；所有监听器通过 setImmediate 异步触发，
 * 任何同步或异步异常仅记录 console.warn，绝不影响发布主流程返回值或异常传播。
 */

import { isTestHookAllowed } from './test-hooks.mjs';

const releaseEffectiveListeners = new Set();

/**
 * 注册发布生效监听器。
 * @param {(payload: { record: Object, requestContext: Object }) => (void | Promise<void>)} listener - 监听函数
 * @returns {() => void} 注销函数
 */
export function registerReleaseEffectiveListener(listener) {
  if (typeof listener !== 'function') {
    throw new TypeError('发布生效监听器必须为函数');
  }
  releaseEffectiveListeners.add(listener);
  return () => {
    releaseEffectiveListeners.delete(listener);
  };
}

/**
 * 异步派发发布生效事件（不阻塞调用方，吞掉所有监听器异常）。
 * @param {{ record: Object, requestContext?: Object }} payload - 事件负载
 */
export function emitReleaseEffective(payload) {
  if (!releaseEffectiveListeners.size) return;
  const snapshot = [...releaseEffectiveListeners];
  setImmediate(() => {
    for (const listener of snapshot) {
      try {
        const result = listener(payload);
        if (result && typeof result.then === 'function') {
          result.catch((error) => {
            console.warn('[deploy-release-hooks] 发布生效监听器异步异常:', error?.message || error);
          });
        }
      } catch (error) {
        console.warn('[deploy-release-hooks] 发布生效监听器同步异常:', error?.message || error);
      }
    }
  });
}

/**
 * 仅供测试环境清空所有发布生效监听器。
 */
export function __clearReleaseEffectiveListenersForTests() {
  if (!isTestHookAllowed()) {
    throw new Error('Test hooks are strictly prohibited outside test execution environments');
  }
  releaseEffectiveListeners.clear();
}
